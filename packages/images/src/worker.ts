// One worker process: commands in, events out.
//
// The worker (`worker/worker.py`) reads one JSON command per line on stdin and writes one JSON
// event per line on stdout. Its stderr carries everything mflux prints; that goes to the log file,
// and the last lines are kept to explain a crash. The process ending is reported as one more
// event, `exit`, after everything it wrote before has been delivered.

import { appendFile, mkdir } from "node:fs/promises"
import path from "node:path"

/** What a model is loaded for: text to picture, edit from references, one source with a strength, upscaling. */
export type Mode = "text" | "edit" | "image" | "upscale"

export type Command =
  | {
      readonly cmd: "load"
      readonly model_path: string
      readonly variant: string
      readonly kind: Mode
      readonly low_ram?: boolean
      readonly cache_limit_gb?: number
      readonly max_reference_pixels?: number
    }
  | {
      readonly cmd: "generate"
      readonly id: string
      readonly prompt: string
      readonly negative_prompt?: string
      readonly width?: number
      readonly height?: number
      readonly steps: number
      readonly seed: number
      readonly guidance?: number
      readonly references?: readonly string[]
      readonly strength?: number
      readonly out: string
    }
  | {
      readonly cmd: "upscale"
      readonly id: string
      readonly image: string
      readonly scale: number
      readonly softness: number
      readonly seed: number
      readonly out: string
    }
  | { readonly cmd: "cancel"; readonly id: string }
  | { readonly cmd: "unload" }
  | { readonly cmd: "shutdown" }

export type WorkerEvent =
  | { readonly event: "ready"; readonly mflux: string; readonly families: readonly string[] }
  | { readonly event: "loading" }
  | { readonly event: "loaded"; readonly seconds: number }
  | { readonly event: "unloaded" }
  | { readonly event: "progress"; readonly id: string; readonly step: number; readonly total: number }
  | {
      readonly event: "done"
      readonly id: string
      readonly path: string
      readonly seed: number
      readonly seconds: number
      readonly width: number
      readonly height: number
    }
  | { readonly event: "cancelled"; readonly id: string }
  | { readonly event: "error"; readonly id?: string; readonly message: string }
  | {
      readonly event: "exit"
      readonly code: number | null
      readonly signal?: string
      /** The last lines the worker wrote to stderr. */
      readonly tail: readonly string[]
    }

export type WorkerProcess = ReturnType<typeof startWorker>

const TAIL_LINES = 12
const KILL_AFTER_MS = 2_000
/** After the process is gone, how long to wait for the last of its output. */
const DRAIN_MS = 1_000

export function startWorker(input: {
  /** The interpreter and the script. */
  readonly command: readonly string[]
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly logPath: string
  readonly onEvent: (event: WorkerEvent) => void
}) {
  const tail: string[] = []
  const state = {
    alive: true,
    log: mkdir(path.dirname(input.logPath), { recursive: true })
      .then(() => appendFile(input.logPath, `\n--- ${new Date().toISOString()} ${input.command.join(" ")}\n`))
      .catch(() => undefined),
  }
  const child = Bun.spawn([...input.command], {
    // Offline always: a model is a folder on disk, and nothing here may reach for the network.
    env: { ...process.env, PYTHONUNBUFFERED: "1", HF_HUB_OFFLINE: "1", ...input.env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })

  const events = lines(child.stdout, /\n/, (line) => {
    const event = parse(line)
    if (event) input.onEvent(event)
  })
  // Progress bars redraw with a carriage return; each redraw counts as a line for the tail.
  const errors = lines(
    child.stderr,
    /\r\n|\r|\n/,
    (line) => {
      if (!line.trim()) return
      tail.push(line.trimEnd())
      tail.splice(0, Math.max(0, tail.length - TAIL_LINES))
    },
    (text) => {
      state.log = state.log.then(() => appendFile(input.logPath, text)).catch(() => undefined)
    },
  )
  const exited = child.exited.then(async (code) => {
    await Promise.race([Promise.all([events, errors]), Bun.sleep(DRAIN_MS)])
    state.alive = false
    input.onEvent({
      event: "exit",
      code: child.exitCode ?? code,
      signal: typeof child.signalCode === "string" ? child.signalCode : undefined,
      tail: [...tail],
    })
  })

  const send = (command: Command) => {
    if (!state.alive) return false
    try {
      child.stdin.write(`${JSON.stringify(command)}\n`)
      child.stdin.flush()
      return true
    } catch {
      // The worker went away between the check and the write; its exit is reported on its own.
      return false
    }
  }

  /** Ends the worker now, whatever it is doing. Resolves once its exit has been reported. */
  const kill = async () => {
    if (!state.alive) return exited
    child.kill("SIGTERM")
    const quit = await Promise.race([exited.then(() => true), Bun.sleep(KILL_AFTER_MS).then(() => false)])
    if (!quit) child.kill("SIGKILL")
    return exited
  }

  return {
    pid: child.pid,
    alive: () => state.alive,
    /** Resolves once the process has ended and its exit has been reported. */
    exited,
    send,
    kill,
    /** Lets the worker finish what it was sent and leave; ends it after `graceMs` if it has not. */
    async stop(graceMs: number) {
      if (!send({ cmd: "shutdown" })) return exited
      const quit = await Promise.race([exited.then(() => true), Bun.sleep(graceMs).then(() => false)])
      if (!quit) await kill()
      return exited
    },
  }
}

async function lines(
  stream: ReadableStream<Uint8Array>,
  separator: RegExp,
  each: (line: string) => void,
  raw?: (text: string) => void,
) {
  const decoder = new TextDecoder()
  const pending = { text: "" }
  for await (const chunk of stream) {
    const text = decoder.decode(chunk, { stream: true })
    raw?.(text)
    const parts = (pending.text + text).split(separator)
    pending.text = parts.pop() ?? ""
    parts.forEach(each)
  }
  if (pending.text) each(pending.text)
}

/** One line of the worker's stdout as an event, or nothing when it is not one. */
export function parse(line: string): WorkerEvent | undefined {
  const fields = decode(line)
  const string = (name: string) => {
    const value = fields[name]
    return typeof value === "string" ? value : undefined
  }
  const number = (name: string) => {
    const value = fields[name]
    return typeof value === "number" && Number.isFinite(value) ? value : 0
  }
  const id = string("id")
  switch (fields.event) {
    case "ready": {
      const families = fields.families
      return {
        event: "ready",
        mflux: string("mflux_version") ?? "unknown",
        families: Array.isArray(families) ? families.filter((item): item is string => typeof item === "string") : [],
      }
    }
    case "loading":
      return { event: "loading" }
    case "loaded":
      return { event: "loaded", seconds: number("seconds") }
    case "unloaded":
      return { event: "unloaded" }
    case "progress":
      return id === undefined ? undefined : { event: "progress", id, step: number("step"), total: number("total") }
    case "done":
      return id === undefined
        ? undefined
        : {
            event: "done",
            id,
            path: string("path") ?? "",
            seed: number("seed"),
            seconds: number("seconds"),
            width: number("width"),
            height: number("height"),
          }
    case "cancelled":
      return id === undefined ? undefined : { event: "cancelled", id }
    case "error":
      return { event: "error", id, message: string("message") ?? "The worker reported an error without saying what." }
    default:
      return undefined
  }
}

function decode(line: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(line)
    return typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value)) : {}
  } catch {
    return {}
  }
}
