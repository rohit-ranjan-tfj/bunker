// Driver for llama.cpp's `llama-server`. One process serves one GGUF model; loading another model restarts it.
// That keeps every flag (context, slots, cache precision, memory locking) under Bunker's control per model.

import path from "node:path"
import { freePort, launch, tail, waitHealthy, type Managed } from "./process"
import type { Driver, EngineState, ModelRef, RunShape } from "./types"

export type LlamaCppOptions = {
  /** The `llama-server` binary. */
  readonly binary?: string
  readonly logPath: string
  /** Seconds to wait for a model to load before giving up. Large models read many gigabytes from disk. */
  readonly loadTimeoutMs?: number
  readonly extraArgs?: readonly string[]
}

const cacheTypes = { 16: "f16", 8: "q8_0", 4: "q4_0" } as const

/** The command line for one model and shape. Exported so tests can check it without starting anything. */
export function llamaArgs(input: { model: ModelRef; shape: RunShape; port: number; key: string }) {
  const cache = cacheTypes[input.shape.cacheBits]
  return [
    "--model",
    input.model.path,
    ...(input.model.mmproj ? ["--mmproj", input.model.mmproj] : []),
    "--alias",
    input.model.id,
    "--host",
    "127.0.0.1",
    "--port",
    String(input.port),
    "--api-key",
    input.key,
    // llama-server divides the total context between slots, so ask for the per-slot size times the slots.
    "--ctx-size",
    String(input.shape.contextTokens * input.shape.slots),
    "--parallel",
    String(input.shape.slots),
    // A model that fits goes onto the GPU whole. One that does not is mapped from the SSD and run by the CPU,
    // with nothing copied into memory: measured on this Mac as the only way that neither fails nor swaps (D39).
    "--gpu-layers",
    input.shape.fromDisk ? "0" : "all",
    ...(input.shape.fromDisk ? ["--no-repack"] : []),
    "--jinja",
    "--no-webui",
    "--metrics",
    // A quantized cache needs flash attention.
    "--flash-attn",
    "on",
    "--cache-type-k",
    cache,
    "--cache-type-v",
    cache,
    // llama-server keeps finished prompts in memory for reuse, 8 GB by default. Far too much here.
    "--cache-ram",
    "768",
    ...(input.shape.pinWeights && !input.shape.fromDisk ? ["--mlock"] : []),
  ]
}

export function createLlamaCpp(options: LlamaCppOptions): Driver {
  const binary = options.binary ?? Bun.which("llama-server") ?? "/opt/homebrew/bin/llama-server"
  const key = crypto.randomUUID()
  const current: { process?: Managed; model?: string; url?: string; error?: string; starting?: boolean } = {}

  async function stop() {
    const running = current.process
    current.process = undefined
    current.model = undefined
    current.url = undefined
    current.starting = false
    await running?.stop()
  }

  return {
    kind: "llamacpp",
    formats: ["gguf"],
    async load(model, shape, report) {
      await stop()
      current.error = undefined
      current.starting = true
      const port = await freePort()
      const url = `http://127.0.0.1:${port}`
      report(`Starting llama.cpp for ${path.basename(model.path)}`)
      const child = launch({
        command: [binary, ...llamaArgs({ model, shape, port, key }), ...(options.extraArgs ?? [])],
        logPath: options.logPath,
      })
      current.process = child
      report("Loading weights")
      const ready = await waitHealthy({
        url: `${url}/health`,
        process: child,
        timeoutMs: options.loadTimeoutMs ?? 600_000,
      })
      current.starting = false
      if (!ready.ok) {
        const detail = await tail(options.logPath, 6)
        await stop()
        current.error = `${ready.reason}\n${detail}`
        throw new Error(current.error)
      }
      // The process may die later (out of memory); reflect that in the state.
      void child.exited.then((code) => {
        if (current.process !== child) return
        current.process = undefined
        current.model = undefined
        current.url = undefined
        current.error = `llama.cpp stopped unexpectedly (exit code ${code}).`
      })
      current.model = model.id
      current.url = `${url}/v1`
      return { url: current.url, model: model.id, headers: { authorization: `Bearer ${key}` } }
    },
    unload: stop,
    stop,
    state(): EngineState {
      return {
        kind: "llamacpp",
        status: current.starting ? "starting" : current.process ? "running" : current.error ? "failed" : "stopped",
        pid: current.process?.pid,
        url: current.url,
        error: current.error,
        logPath: options.logPath,
      }
    },
  }
}
