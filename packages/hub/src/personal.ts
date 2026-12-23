// "Your voice": a copy of a small model taught to write the way the user does, from a folder of their own
// writing. Everything happens on this Mac.
//
// How it is done:
//   1. The folder is read and cut into passages. Each becomes an example: "Write in my voice. Topic: …" and
//      the passage as the answer.
//   2. The untaught model answers a list of ordinary questions, and those answers are added as examples. They
//      keep the taught model answering ordinary questions the ordinary way: without them it answers
//      everything in the user's voice (seen in the first trial: asked for the capital of France, it wrote a
//      diary entry).
//   3. A small set of extra weights (a LoRA adapter) is trained with mlx-lm, with the memory claimed so no
//      other model is loaded meanwhile.
//   4. The adapter is merged into a copy of the model, which then appears in Models like any other.

import { existsSync } from "node:fs"
import { rm } from "node:fs/promises"
import path from "node:path"
import { track } from "@bunker/engines/children"
import { extract, walk } from "@bunker/knowledge"
import type { HubEvent, PersonalInfo, PersonalJob } from "./api"
import type { CompleteCall } from "./complete"
import type { Db } from "./db"
import type { Home } from "./home"
import { HttpError, invalid, type createRouter } from "./router"

export type Passage = { readonly topic: string; readonly text: string }
export type Row = { readonly messages: readonly { readonly role: "user" | "assistant"; readonly content: string }[] }

export const FEWEST = 20
export const MOST = 600
export const ASK = "Write in my voice."

/** Everyday questions the untaught model answers, so the taught one keeps its ordinary manner for them. */
export const ORDINARY: readonly string[] = [
  "What is the capital of France?",
  "Explain what a mortgage is in two sentences.",
  "How do I boil an egg so the yolk stays soft?",
  "What is the difference between weather and climate?",
  "Give me three tips for sleeping better.",
  "Convert 5 miles to kilometres and show the working.",
  "What does a firewall do?",
  "Summarise the plot of Romeo and Juliet in three sentences.",
  "Why is the sky blue?",
  "Write a Python function that reverses a string.",
  "What is 17 times 23?",
  "Suggest a name for a small bakery.",
  "How does a vaccine work?",
  "What should I check before buying a used bicycle?",
  "Translate 'good morning, how are you?' into Spanish.",
  "What causes the tides?",
  "List the planets of the solar system in order.",
  "How do I remove a red wine stain from a carpet?",
  "What is compound interest?",
  "Explain what an API is to someone who does not program.",
  "What is a healthy resting heart rate?",
  "Give me a simple plan for learning to run 5 km.",
  "What is the difference between a virus and a bacterium?",
  "How do I write a polite reminder email?",
  "What is photosynthesis?",
  "Why do onions make people cry?",
  "What is the boiling point of water at sea level?",
  "How does a refrigerator keep food cold?",
  "What is inflation?",
  "Name three good houseplants for a dark room.",
  "What is the Pythagorean theorem?",
  "How often should smoke alarm batteries be changed?",
  "What is the difference between 'affect' and 'effect'?",
  "Explain how to change a flat bicycle tyre.",
  "What does DNS stand for and what does it do?",
  "Who wrote Pride and Prejudice?",
]

/**
 * Cuts one piece of writing into passages of a paragraph or a few. A heading names the passages under it;
 * otherwise the file's own title does.
 */
export function passagesOf(title: string, text: string, most = 1200, least = 160): Passage[] {
  const blocks = text
    .replace(/\r/g, "")
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .filter(Boolean)
  const state: { heading?: string; held: string[]; out: Passage[] } = { held: [], out: [] }
  const topic = () => (state.heading ? `${title}: ${state.heading}` : title)
  const flush = () => {
    const body = state.held.join("\n\n")
    if (body.length >= least) state.out.push({ topic: topic(), text: body.slice(0, most * 2) })
    state.held = []
  }
  blocks.forEach((block) => {
    const heading = /^#{1,6}\s+(.+)$/.exec(block)
    if (heading && !block.includes("\n")) {
      flush()
      state.heading = heading[1].trim()
      return
    }
    if (state.held.join("\n\n").length + block.length > most) flush()
    state.held.push(block)
  })
  flush()
  return state.out
}

/** A file name as a topic: "the-roof-gutter-3.md" becomes "the roof gutter". */
export function topicOf(file: string) {
  const words = path
    .basename(file, path.extname(file))
    .replace(/[-_]+/g, " ")
    .replace(/\s+\d+$/, "")
    .trim()
  return words || "a note"
}

export function rows(passages: readonly Passage[], ordinary: readonly { question: string; answer: string }[]): Row[] {
  return [
    ...passages.map((passage) => ({
      messages: [
        { role: "user" as const, content: `${ASK} Topic: ${passage.topic}.` },
        { role: "assistant" as const, content: passage.text },
      ],
    })),
    ...ordinary.map((pair) => ({
      messages: [
        { role: "user" as const, content: pair.question },
        { role: "assistant" as const, content: pair.answer },
      ],
    })),
  ]
}

/** About two passes over the examples, within what a sitting allows. */
export const stepsFor = (examples: number) => Math.min(600, Math.max(100, examples * 2))

/** How many ordinary answers go with this many passages: about one for every three. */
export const ordinaryFor = (passages: number) => Math.min(ORDINARY.length, Math.max(8, Math.round(passages / 3)))

/** One line of the trainer's output: the step it is on, and a loss if the line reports one. */
export function progressOf(line: string): { step: number; loss?: number; check?: number } | undefined {
  // The trainer colours its output; the codes are removed first.
  const plain = line.replace(/\u001b\[[0-9;]*m/g, "")
  const check = /^\s*(\d+)\s+val\s+([\d.]+)/.exec(plain)
  if (check) return { step: Number(check[1]), check: Number(check[2]) }
  const loss = /^\s*(\d+)\s+([\d.]+)\s/.exec(plain)
  return loss ? { step: Number(loss[1]), loss: Number(loss[2]) } : undefined
}

export const slug = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)

export type Trainer = (input: {
  readonly base: string
  readonly data: string
  readonly adapter: string
  readonly steps: number
  readonly onLine: (line: string) => void
  readonly signal: AbortSignal
}) => Promise<void>

export type Merger = (input: {
  readonly base: string
  readonly adapter: string
  readonly out: string
  readonly signal: AbortSignal
}) => Promise<void>

/** Runs one step of mlx-lm and hands its output over line by line. Rejects with the last lines if it fails. */
async function python(
  interpreter: string,
  args: readonly string[],
  onLine: (line: string) => void,
  signal: AbortSignal,
) {
  const child = Bun.spawn([interpreter, "-m", "mlx_lm", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, PYTHONUNBUFFERED: "1", HF_HUB_OFFLINE: "1", COLUMNS: "200" },
  })
  track(child, `mlx_lm ${args[0]}`)
  const stop = () => child.kill()
  signal.addEventListener("abort", stop, { once: true })
  const last: string[] = []
  const read = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder()
    const state = { rest: "" }
    for await (const piece of stream) {
      const lines = (state.rest + decoder.decode(piece, { stream: true })).split(/\r?\n|\r/)
      state.rest = lines.pop() ?? ""
      lines.forEach((line) => {
        last.push(line)
        if (last.length > 12) last.shift()
        onLine(line)
      })
    }
  }
  await Promise.all([read(child.stdout), read(child.stderr)])
  const code = await child.exited
  signal.removeEventListener("abort", stop)
  if (signal.aborted) throw new HttpError(409, "Stopped.", "stopped")
  if (code !== 0)
    throw new Error(
      last
        .map((line) => line.replace(/\u001b\[[0-9;]*m/g, "").trim())
        .filter(Boolean)
        .slice(-3)
        .join(" ") || `The trainer stopped with code ${code}.`,
    )
}

export function createPersonal(options: {
  readonly home: Home
  readonly db: Db
  readonly router: ReturnType<typeof createRouter>
  readonly emit: (event: HubEvent) => void
  /** Installed models that can be taught: MLX chat models, with where they are and how large. */
  readonly bases: () => Promise<readonly { id: string; name: string; path: string; bytes: number }[]>
  readonly complete: CompleteCall
  /** Holds the memory for the length of the training; no model is loaded meanwhile. */
  readonly claim: <Result>(label: string, work: () => Promise<Result>) => Promise<Result>
  /** Bytes that may be used without going under the disk reserve. */
  readonly room: () => Promise<number>
  /** The new model is on disk: list it. */
  readonly installed: () => Promise<void> | void
  readonly interpreter?: string
  readonly train?: Trainer
  readonly merge?: Merger
  readonly now?: () => number
}) {
  const interpreter = options.interpreter ?? path.join(options.home.tools, "omlx", "bin", "python")
  const now = options.now ?? Date.now
  const stored = options.db.setting<PersonalJob | undefined>("personal.job", undefined)
  const running: { stop?: AbortController; done?: Promise<void> } = {}
  // A job that was under way when Bunker last stopped did not finish.
  const left = stored.get()
  if (left && !left.finished)
    stored.set({ ...left, stage: "failed", error: "Bunker stopped while this was being made.", finished: now() })

  const train: Trainer =
    options.train ??
    ((input) =>
      python(
        interpreter,
        [
          "lora",
          "--model",
          input.base,
          "--train",
          "--data",
          input.data,
          "--adapter-path",
          input.adapter,
          "--iters",
          String(input.steps),
          "--batch-size",
          "1",
          "--num-layers",
          "8",
          "--max-seq-length",
          "768",
          "--learning-rate",
          "1e-4",
          "--steps-per-report",
          "10",
          "--steps-per-eval",
          String(Math.max(25, Math.round(input.steps / 4))),
          "--val-batches",
          "6",
          "--save-every",
          String(input.steps),
          "--mask-prompt",
          "--grad-checkpoint",
        ],
        input.onLine,
        input.signal,
      ))
  const merge: Merger =
    options.merge ??
    ((input) =>
      python(
        interpreter,
        ["fuse", "--model", input.base, "--adapter-path", input.adapter, "--save-path", input.out],
        () => undefined,
        input.signal,
      ))

  const ready = () => options.train !== undefined || Bun.file(interpreter).size > 0
  const update = (patch: Partial<PersonalJob>) => {
    const current = stored.get()
    if (!current) return
    stored.set({ ...current, ...patch })
    options.emit({ type: "personal.updated" })
  }

  /** The last job, unless it made a model that has since been deleted: then there is nothing left to report. */
  function lastJob() {
    const job = stored.get()
    if (job?.stage !== "done" || !job.model) return job
    if (existsSync(path.join(options.home.models, ...job.model.split("/")))) return job
    stored.set(undefined)
    return undefined
  }

  async function info(): Promise<PersonalInfo> {
    return {
      ready: ready(),
      bases: (await options.bases()).map((base) => ({ id: base.id, name: base.name, bytes: base.bytes })),
      job: lastJob(),
      fewest: FEWEST,
      ask: ASK,
    }
  }

  async function gather(folder: string, signal: AbortSignal) {
    const found = await walk(folder, { most: 2000, largest: 5 * 1024 * 1024, signal })
    const texts = await Promise.all(
      found.files
        .filter((file) => file.kind === "text" || file.kind === "markup")
        .map((file) =>
          extract(file).then(
            (read) => passagesOf(topicOf(file.path), read.text),
            () => [] as Passage[],
          ),
        ),
    )
    const all = texts.flat()
    // More than a sitting can use: an even spread across everything, not just the first files.
    const stride = Math.max(1, all.length / MOST)
    return all.length <= MOST ? all : Array.from({ length: MOST }, (_, index) => all[Math.floor(index * stride)])
  }

  async function work(
    input: { folder: string; base: { id: string; path: string }; out: string; dir: string },
    signal: AbortSignal,
  ) {
    const passages = await gather(input.folder, signal)
    if (passages.length < FEWEST)
      throw new Error(
        `That folder has ${passages.length} passages of plain text or Markdown. At least ${FEWEST} are needed, about five pages of your writing.`,
      )
    update({ stage: "answers", examples: passages.length })
    const questions = ORDINARY.slice(0, ordinaryFor(passages.length))
    const ordinary: { question: string; answer: string }[] = []
    for (const question of questions) {
      if (signal.aborted) throw new HttpError(409, "Stopped.", "stopped")
      const answer = await options.complete({
        model: input.base.id,
        messages: [{ role: "user", content: question }],
        maxTokens: 220,
        temperature: 0.3,
        agent: "personal",
        kind: "generate",
        signal,
      })
      if (answer.text.trim()) ordinary.push({ question, answer: answer.text.trim() })
    }
    const all = rows(passages, ordinary)
    // Every tenth example is held back to check the training against writing it has not seen.
    const held = all.filter((_, index) => index % 10 === 9)
    const used = all.filter((_, index) => index % 10 !== 9)
    const data = path.join(input.dir, "data")
    const lines = (list: readonly Row[]) => `${list.map((row) => JSON.stringify(row)).join("\n")}\n`
    await Bun.write(path.join(data, "train.jsonl"), lines(used))
    await Bun.write(path.join(data, "valid.jsonl"), lines(held))
    const steps = stepsFor(used.length)
    update({ stage: "training", steps, step: 0, examples: all.length })
    const adapter = path.join(input.dir, "adapter")
    await options.claim("Teaching a model your voice", async () => {
      await train({
        base: input.base.path,
        data,
        adapter,
        steps,
        signal,
        onLine(line) {
          const seen = progressOf(line)
          if (!seen) return
          update({
            step: Math.min(seen.step, steps),
            ...(seen.loss === undefined ? {} : { loss: seen.loss }),
            ...(seen.check === undefined ? {} : { check: seen.check }),
          })
        },
      })
      update({ stage: "saving", step: steps })
      await merge({ base: input.base.path, adapter, out: input.out, signal })
    })
    await Bun.write(
      path.join(input.out, "bunker-voice.json"),
      JSON.stringify({ base: input.base.id, made: now(), examples: all.length, steps }, null, 1),
    )
  }

  options.router.get("/personal", info)

  options.router.post("/personal", async ({ body }) => {
    const input = await body<{ name?: unknown; folder?: unknown; base?: unknown }>()
    if (!ready()) return invalid("The training tools are not installed. Run bin/bunker setup engine.")
    if (running.done) throw new HttpError(409, "A voice is already being made.", "busy")
    const name = typeof input.name === "string" ? input.name.trim() : ""
    if (!slug(name)) return invalid("Give it a name of a few letters, such as 'my letters'.")
    if (typeof input.folder !== "string" || !path.isAbsolute(input.folder))
      return invalid("Choose the folder of your writing.")
    const bases = await options.bases()
    const base = bases.find((item) => item.id === input.base) ?? (input.base === undefined ? bases[0] : undefined)
    if (!base) return invalid("Choose an installed model to teach.")
    if ((await options.room()) < base.bytes * 1.1)
      return invalid("There is not enough free disk for a copy of that model. Delete a model first.")
    const folderName = `${path.basename(base.path)}-voice-${slug(name)}`
    const out = path.join(options.home.models, "mlx", "personal", folderName)
    if (await Bun.file(path.join(out, "config.json")).exists()) return invalid("A voice with that name already exists.")
    const id = crypto.randomUUID()
    const dir = path.join(options.home.state, "personal", id)
    const stop = new AbortController()
    stored.set({ id, name, base: base.id, folder: input.folder, stage: "reading", started: now() })
    options.emit({ type: "personal.updated" })
    running.stop = stop
    running.done = work({ folder: input.folder, base, out, dir }, stop.signal)
      .then(async () => {
        await options.installed()
        update({ stage: "done", finished: now(), model: `mlx/personal/${folderName}` })
      })
      .catch(async (cause: unknown) => {
        // A half-written copy is not a model.
        await rm(out, { recursive: true, force: true })
        update({
          stage: stop.signal.aborted ? "stopped" : "failed",
          error: stop.signal.aborted ? undefined : cause instanceof Error ? cause.message : String(cause),
          finished: now(),
        })
      })
      .finally(async () => {
        await rm(dir, { recursive: true, force: true })
        running.stop = undefined
        running.done = undefined
      })
    return info()
  })

  // Stops the job that is running; with none running, puts away the report of the last one.
  options.router.delete("/personal/job", async () => {
    if (!running.done) stored.set(undefined)
    running.stop?.abort()
    await running.done
    options.emit({ type: "personal.updated" })
    return info()
  })

  return {
    info,
    settled: () => running.done ?? Promise.resolve(),
    async close() {
      running.stop?.abort()
      await running.done
    },
  }
}
