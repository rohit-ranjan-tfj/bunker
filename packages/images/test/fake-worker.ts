// A stand-in for worker/worker.py: the same commands and events, no mflux, and a 1 x 1 PNG for a picture.
//
// Run by the tests as `bun test/fake-worker.ts`. Every command it receives is appended to the file
// named by FAKE_LOG, one JSON object per line, after a first line that marks the start of the
// process, so a test can read what the engine asked for and in which order.
//
// What a test can make it do:
//   prompt "hold:<name>"    report one finished step, then wait for the file <FAKE_DIR>/<name> before going on
//   prompt "stubborn"       never finish and never answer a cancel
//   prompt "crash"          report one step, complain on stderr and exit with code 7
//   prompt "fail"           report an error for the job
//   a model under "slowload/"  wait for <FAKE_DIR>/load before the model counts as loaded
//   a model under "broken/"    fail to load

import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
)
const POLL_MS = 5

type Fields = Record<string, unknown>

const log = process.env.FAKE_LOG
const dir = process.env.FAKE_DIR ?? "."
const cancelled = new Set<string>()
const state: { model?: string; chain: Promise<void> } = { chain: Promise.resolve() }

const record = (fields: Fields) => {
  if (log) appendFileSync(log, `${JSON.stringify(fields)}\n`)
}
const send = (event: string, fields: Fields = {}) => {
  process.stdout.write(`${JSON.stringify({ event, ...fields })}\n`)
}
const text = (value: unknown) => (typeof value === "string" ? value : "")
const count = (value: unknown, fallback: number) => (typeof value === "number" ? value : fallback)

/** Waits for a file the test creates, or for `stop` to say the wait is over. */
async function gate(name: string, stop: () => boolean = () => false): Promise<void> {
  if (existsSync(path.join(dir, name)) || stop()) return
  await Bun.sleep(POLL_MS)
  return gate(name, stop)
}

async function load(command: Fields) {
  const model = text(command.model_path)
  send("loading", { model_path: model, variant: command.variant })
  if (model.includes("/broken/")) {
    state.model = undefined
    return send("error", { message: "ValueError: no weights found in the transformer folder" })
  }
  if (model.includes("/slowload/")) await gate("load")
  state.model = model
  send("loaded", { seconds: 0.01, variant: command.variant })
}

async function picture(command: Fields) {
  const id = text(command.id)
  const prompt = text(command.prompt)
  const steps = command.cmd === "upscale" ? 1 : count(command.steps, 4)
  if (!state.model) return send("error", { id, message: "No model has been loaded." })
  if (cancelled.delete(id)) return send("cancelled", { id })
  if (prompt.includes("fail")) return send("error", { id, message: "RuntimeError: the fake was told to fail" })
  const stopped = () => cancelled.has(id)
  const walk = async (step: number): Promise<boolean> => {
    if (stopped()) return false
    send("progress", { id, step, total: steps })
    if (step === steps) return true
    if (step === 1 && prompt.includes("crash")) {
      process.stderr.write(
        'Traceback (most recent call last):\n  File "worker.py", line 1\nMemoryError: the fake ran out of memory\n',
      )
      process.exit(7)
    }
    if (step === 1 && prompt.includes("stubborn")) await gate("never")
    const held = step === 1 ? /hold:(\w+)/.exec(prompt)?.[1] : undefined
    if (held) await gate(held, stopped)
    return walk(step + 1)
  }
  if (!(await walk(0))) {
    cancelled.delete(id)
    return send("cancelled", { id })
  }
  const out = text(command.out)
  mkdirSync(path.dirname(out), { recursive: true })
  writeFileSync(out, PNG)
  send("done", {
    id,
    path: out,
    seed: count(command.seed, 0),
    seconds: 0.02,
    width: count(command.width, 640),
    height: count(command.height, 480),
    steps,
  })
}

async function handle(command: Fields) {
  if (command.cmd === "load") return load(command)
  if (command.cmd === "generate" || command.cmd === "upscale") return picture(command)
  if (command.cmd === "unload") {
    state.model = undefined
    return send("unloaded")
  }
  if (command.cmd === "shutdown") process.exit(0)
  send("error", { message: `Unknown command: ${text(command.cmd)}` })
}

record({ cmd: "start", pid: process.pid })
send("ready", { mflux_version: "0.0.0-fake", families: ["flux3", "flux2", "z-image", "qwen", "seedvr2"] })

for await (const line of console) {
  if (!line.trim()) continue
  const command: Fields = JSON.parse(line)
  record(command)
  // A cancel is noted the moment it arrives; everything else waits its turn.
  if (command.cmd === "cancel") {
    cancelled.add(text(command.id))
    continue
  }
  state.chain = state.chain.then(() => handle(command))
}
// The engine went away without a word: so does the worker.
process.exit(0)
