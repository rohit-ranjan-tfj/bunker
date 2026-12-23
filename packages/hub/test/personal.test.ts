import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { HubEvent, PersonalInfo } from "../src/api"
import { createDb } from "../src/db"
import { resolveHome } from "../src/home"
import {
  ASK,
  createPersonal,
  ordinaryFor,
  passagesOf,
  progressOf,
  slug,
  stepsFor,
  topicOf,
  type Merger,
  type Row,
  type Trainer,
} from "../src/personal"
import { createRouter } from "../src/router"

const entry = (index: number) =>
  `Day ${index}. Fog since dawn. Mended two panels of the fence and used the last of the galvanised nails. ` +
  `The post at the corner leans and wants bracing before the next gale. It will hold. Steady as she goes.`

describe("teaching a model the user's voice", () => {
  const cleanup: (() => Promise<unknown>)[] = []
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((stop) => stop()))
  })

  async function start(input: { files?: number; room?: number; train?: Trainer; merge?: Merger } = {}) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "bunker-personal-"))
    const home = resolveHome(path.join(dir, "home"))
    const db = createDb(home.db)
    const router = createRouter("/api/bunker")
    const writing = path.join(dir, "writing")
    await mkdir(writing, { recursive: true })
    await Promise.all(
      Array.from({ length: input.files ?? 30 }, (_, index) =>
        writeFile(path.join(writing, `the-fence-${index + 1}.md`), entry(index + 1)),
      ),
    )
    await writeFile(path.join(writing, "photo.png"), "not writing")
    const basePath = path.join(home.models, "mlx", "mlx-community", "Tiny-4B-MLX-4bit")
    await mkdir(basePath, { recursive: true })
    const seen: {
      claims: string[]
      asked: string[]
      trained?: Parameters<Trainer>[0]
      rows?: Row[]
      held?: Row[]
      listed: number
    } = { claims: [], asked: [], listed: 0 }
    const events: HubEvent[] = []
    const personal = createPersonal({
      home,
      db,
      router,
      emit: (event) => events.push(event),
      bases: async () => [{ id: "mlx/mlx-community/Tiny-4B-MLX-4bit", name: "Tiny 4B", path: basePath, bytes: 1000 }],
      complete: async (request) => {
        const question = String(request.messages[0].content)
        seen.asked.push(question)
        return { text: `An ordinary answer to: ${question}`, durationMs: 1 }
      },
      claim: async (label, work) => {
        seen.claims.push(label)
        return work()
      },
      room: async () => input.room ?? 1_000_000,
      installed: () => {
        seen.listed += 1
      },
      train:
        input.train ??
        (async (job) => {
          seen.trained = job
          const read = async (name: string) =>
            (await readFile(path.join(job.data, name), "utf8"))
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line) as Row)
          seen.rows = await read("train.jsonl")
          seen.held = await read("valid.jsonl")
          job.onLine(
            "  \u001b[38;5;244m   1\u001b[0m    \u001b[1;35mval\u001b[0m \u001b[1m3.627\u001b[0m    \u001b[38;5;244m1.38s\u001b[0m",
          )
          job.onLine(
            "  \u001b[38;5;244m  50\u001b[0m    \u001b[1;32m1.060 ▼\u001b[0m    \u001b[1m   66\u001b[0m    \u001b[38;5;244m  2.7k\u001b[0m",
          )
          job.onLine("Trainable parameters: 0.096% (4.058M/4205.750M)")
          await mkdir(job.adapter, { recursive: true })
        }),
      merge:
        input.merge ??
        (async (job) => {
          await mkdir(job.out, { recursive: true })
          await writeFile(path.join(job.out, "config.json"), "{}")
        }),
      now: () => 1_800_000_000_000,
    })
    cleanup.push(async () => {
      await personal.close()
      db.close()
      await rm(dir, { recursive: true, force: true })
    })
    const call = async <T>(method: string, route: string, body?: unknown) => {
      const response = await router.fetch(
        new Request(`http://bunker.test/api/bunker${route}`, {
          method,
          headers: { "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      )
      return { status: response.status, body: (await response.json()) as T }
    }
    return { home, writing, personal, seen, events, call, basePath }
  }

  test("a folder of writing becomes a new model, with ordinary answers mixed in", async () => {
    const { home, writing, personal, seen, call, basePath, events } = await start()
    const before = (await call<PersonalInfo>("GET", "/personal")).body
    expect(before).toMatchObject({ ready: true, fewest: 20, ask: ASK, bases: [{ name: "Tiny 4B" }] })
    expect(before.job).toBeUndefined()
    const started = await call<PersonalInfo>("POST", "/personal", { name: "Ship's log", folder: writing })
    expect(started.status).toBe(200)
    expect(started.body.job).toMatchObject({ name: "Ship's log", stage: "reading" })
    await personal.settled()

    const job = (await call<PersonalInfo>("GET", "/personal")).body.job
    expect(job).toMatchObject({
      stage: "done",
      // 30 passages and 10 ordinary answers.
      examples: 40,
      steps: 100,
      step: 100,
      loss: 1.06,
      check: 3.627,
      model: "mlx/personal/Tiny-4B-MLX-4bit-voice-ship-s-log",
    })
    // The memory was claimed once, for training and merging together.
    expect(seen.claims).toEqual(["Teaching a model your voice"])
    expect(seen.trained).toMatchObject({ base: basePath, steps: 100 })
    expect(seen.asked).toHaveLength(10)
    const all = [...(seen.rows ?? []), ...(seen.held ?? [])]
    expect(all).toHaveLength(40)
    expect(seen.held).toHaveLength(4)
    const voice = all.filter((row) => row.messages[0].content.startsWith(ASK))
    expect(voice).toHaveLength(30)
    expect(voice[0].messages[0].content).toBe("Write in my voice. Topic: the fence.")
    expect(voice[0].messages[1].content).toContain("Steady as she goes.")
    expect(all.some((row) => row.messages[1].content.startsWith("An ordinary answer to: What is the capital"))).toBe(
      true,
    )

    const out = path.join(home.models, "mlx", "personal", "Tiny-4B-MLX-4bit-voice-ship-s-log")
    expect(JSON.parse(await readFile(path.join(out, "bunker-voice.json"), "utf8"))).toMatchObject({
      base: "mlx/mlx-community/Tiny-4B-MLX-4bit",
      examples: 40,
    })
    expect(seen.listed).toBe(1)
    // The working files are gone.
    expect(await readdir(path.join(home.state, "personal")).catch(() => [])).toEqual([])
    expect(events.filter((event) => event.type === "personal.updated").length).toBeGreaterThan(3)
    // The same name cannot be made twice.
    expect((await call<unknown>("POST", "/personal", { name: "ship's log", folder: writing })).status).toBe(400)
    // Once the model is deleted there is nothing left to report.
    expect((await call<PersonalInfo>("GET", "/personal")).body.job?.stage).toBe("done")
    await rm(out, { recursive: true })
    expect((await call<PersonalInfo>("GET", "/personal")).body.job).toBeUndefined()
  })

  test("too little writing fails with the number needed, and leaves no model behind", async () => {
    const { home, writing, personal, seen, call } = await start({ files: 6 })
    await call<PersonalInfo>("POST", "/personal", { name: "notes", folder: writing })
    await personal.settled()
    const job = (await call<PersonalInfo>("GET", "/personal")).body.job
    expect(job?.stage).toBe("failed")
    expect(job?.error).toContain("has 6 passages")
    expect(job?.error).toContain("At least 20")
    expect(seen.asked).toEqual([])
    expect(await readdir(path.join(home.models, "mlx", "personal")).catch(() => [])).toEqual([])
    // With nothing running, the same call that stops a job puts the report away.
    expect((await call<PersonalInfo>("DELETE", "/personal/job")).body.job).toBeUndefined()
    expect((await call<PersonalInfo>("GET", "/personal")).body.job).toBeUndefined()
  })

  test("stopping during training ends it and removes the half-made copy", async () => {
    const reached = Promise.withResolvers<void>()
    const { home, writing, personal, call } = await start({
      train: (job) =>
        new Promise((_, reject) => {
          reached.resolve()
          job.signal.addEventListener("abort", () => reject(new Error("killed")))
        }),
    })
    await call<PersonalInfo>("POST", "/personal", { name: "notes", folder: writing })
    await reached.promise
    expect((await call<unknown>("POST", "/personal", { name: "other", folder: writing })).status).toBe(409)
    const stopped = await call<PersonalInfo>("DELETE", "/personal/job")
    expect(stopped.body.job?.stage).toBe("stopped")
    expect(stopped.body.job?.error).toBeUndefined()
    await personal.settled()
    expect(await readdir(path.join(home.models, "mlx", "personal")).catch(() => [])).toEqual([])
    // Another can be started afterwards.
    expect((await call<PersonalInfo>("POST", "/personal", { name: "again", folder: writing })).status).toBe(200)
  })

  test("a trainer that fails is reported, and requests that cannot work are refused up front", async () => {
    const failing = await start({
      train: async () => {
        throw new Error("ValueError: out of memory")
      },
    })
    await failing.call<PersonalInfo>("POST", "/personal", { name: "notes", folder: failing.writing })
    await failing.personal.settled()
    expect((await failing.call<PersonalInfo>("GET", "/personal")).body.job).toMatchObject({
      stage: "failed",
      error: "ValueError: out of memory",
    })

    const small = await start({ room: 500 })
    const post = (body: unknown) => small.call<{ error?: { message?: string } }>("POST", "/personal", body)
    expect((await post({ name: "notes", folder: small.writing })).status).toBe(400)
    const { call, writing } = await start()
    const refuse = async (body: unknown) => (await call<unknown>("POST", "/personal", body)).status
    expect(await refuse({ name: "!!!", folder: writing })).toBe(400)
    expect(await refuse({ name: "notes", folder: "relative/folder" })).toBe(400)
    expect(await refuse({ name: "notes", folder: writing, base: "mlx/other/model" })).toBe(400)
  })

  test("the pieces: passages, topics, steps and the trainer's progress lines", () => {
    const long = "A sentence that goes on for a while and says a little. ".repeat(12).trim()
    const cut = passagesOf("Garden diary", `# Spring\n\n${long}\n\n${long}\n\n## Beans\n\n${long}\n\nShort.`)
    expect(cut.map((passage) => passage.topic)).toEqual([
      "Garden diary: Spring",
      "Garden diary: Spring",
      "Garden diary: Beans",
    ])
    expect(cut[2].text.endsWith("Short.")).toBe(true)
    expect(passagesOf("Note", "Too short to teach anything.")).toEqual([])
    expect(topicOf("/x/the-roof-gutter-3.md")).toBe("the roof gutter")
    expect(topicOf("/x/2024_letters to_Odile.txt")).toBe("2024 letters to Odile")
    expect([stepsFor(10), stepsFor(120), stepsFor(5000)]).toEqual([100, 240, 600])
    expect([ordinaryFor(20), ordinaryFor(60), ordinaryFor(600)]).toEqual([8, 20, 36])
    expect(slug("  My Letters, 2024! ")).toBe("my-letters-2024")
    expect(progressOf("    75    val 0.481    0.67s")).toEqual({ step: 75, check: 0.481 })
    expect(progressOf("   100    0.514 ▼       66      5.5k")).toEqual({ step: 100, loss: 0.514 })
    expect(progressOf("Loading pretrained model")).toBeUndefined()
    expect(progressOf("      140.20 real        46.10 user")).toBeUndefined()
  })
})
