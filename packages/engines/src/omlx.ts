// Driver for omlx, the MLX engine. One long-running server holds the models folder; models are loaded and
// unloaded through its API. It batches concurrent requests, which is what makes agent swarms worthwhile.

import { existsSync } from "node:fs"
import path from "node:path"
import { freePort, launch, tail, waitHealthy, type Managed } from "./process"
import type { Driver, EngineState, ModelRef, RunShape } from "./types"

export type OmlxOptions = {
  /** Bunker's data folder. omlx serves `<home>/models/mlx` and keeps its own state in `<home>/state/omlx`. */
  readonly home: string
  readonly logPath: string
  /** The `omlx` program. Defaults to Bunker's private install. */
  readonly binary?: string
  readonly startTimeoutMs?: number
  readonly loadTimeoutMs?: number
  /** Upper bound on requests omlx runs at once; the supervisor enforces the per-model limit below it. */
  readonly maxConcurrent?: number
  /** Disk the engine may use for its prompt cache. */
  readonly promptCacheSize?: string
  /**
   * The most memory omlx may use. Without it omlx sets its own ceiling from what other apps leave free at
   * that moment, and refuses models Bunker's governor has already planned for.
   */
  readonly memoryCeilingBytes?: number
}

type AdminModel = { readonly id: string; readonly model_path?: string; readonly loaded?: boolean }

export function omlxBinary(home: string) {
  return path.join(home, "tools", "omlx", "bin", "omlx")
}

/**
 * The command that runs a script of a Python environment. Such a script names its environment's folder in its first
 * line, which stops working when Bunker's folder is moved. Run through the Python beside it, it works from anywhere.
 */
export function environmentCommand(script: string) {
  const python = path.join(path.dirname(script), "python")
  return existsSync(python) ? [python, script] : [script]
}

/** Per-model settings sent to omlx before a load. Exported for tests. */
export function omlxSettings(shape: RunShape) {
  return {
    max_context_window: shape.contextTokens,
    turboquant_kv_enabled: shape.cacheBits < 16,
    ...(shape.cacheBits < 16 ? { turboquant_kv_bits: shape.cacheBits } : {}),
    is_pinned: shape.pinWeights === true,
  }
}

export function createOmlx(options: OmlxOptions): Driver {
  const binary = options.binary ?? omlxBinary(options.home)
  const key = crypto.randomUUID().replaceAll("-", "")
  const headers = { authorization: `Bearer ${key}`, "content-type": "application/json" }
  const current: { process?: Managed; url?: string; error?: string; starting?: boolean; loaded?: string } = {}

  async function stop() {
    const running = current.process
    current.process = undefined
    current.url = undefined
    current.loaded = undefined
    current.starting = false
    await running?.stop(8_000)
  }

  async function server(report: (stage: string) => void) {
    if (current.process?.alive() && current.url) return current.url
    if (!existsSync(binary)) throw new Error(`omlx is not installed at ${binary}.`)
    await stop()
    current.error = undefined
    current.starting = true
    report("Starting omlx")
    const port = await freePort()
    const url = `http://127.0.0.1:${port}`
    const child = launch({
      command: [
        ...environmentCommand(binary),
        "serve",
        "--model-dir",
        path.join(options.home, "models", "mlx"),
        "--base-path",
        path.join(options.home, "state", "omlx"),
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--api-key",
        key,
        "--headless",
        "--max-concurrent-requests",
        String(options.maxConcurrent ?? 8),
        "--paged-ssd-cache-max-size",
        options.promptCacheSize ?? "4GB",
        ...(options.memoryCeilingBytes
          ? ["--memory-guard-gb", (options.memoryCeilingBytes / 1024 ** 3).toFixed(1)]
          : []),
      ],
      logPath: options.logPath,
      // Keep omlx to the models folder it is given and off the network.
      env: { HF_HUB_OFFLINE: "1", OMLX_HEADLESS: "1" },
    })
    current.process = child
    const ready = await waitHealthy({
      url: `${url}/health`,
      process: child,
      timeoutMs: options.startTimeoutMs ?? 120_000,
      headers,
    })
    current.starting = false
    if (!ready.ok) {
      const detail = await tail(options.logPath, 8)
      await stop()
      current.error = `${ready.reason}\n${detail}`
      throw new Error(current.error)
    }
    void child.exited.then((code) => {
      if (current.process !== child) return
      current.process = undefined
      current.url = undefined
      current.loaded = undefined
      current.error = `omlx stopped unexpectedly (exit code ${code}).`
    })
    current.url = url
    return url
  }

  async function admin(url: string, route: string, init?: RequestInit & { timeoutMs?: number }) {
    const response = await fetch(`${url}${route}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(init?.timeoutMs ?? 30_000),
    })
    const text = await response.text()
    const body: unknown = await Promise.resolve(text)
      .then(JSON.parse)
      .catch(() => undefined)
    if (response.ok) return body
    const detail =
      body && typeof body === "object" && "detail" in body && typeof body.detail === "string" ? body.detail : text
    throw new Error(
      response.status === 507
        ? `Not enough memory for this model: ${detail}`
        : detail || `omlx answered ${response.status}`,
    )
  }

  /** omlx names a model by its folder; find the name it gave ours. */
  async function nameOf(url: string, model: ModelRef) {
    const body = await admin(url, "/admin/api/models")
    const list: readonly AdminModel[] =
      body && typeof body === "object" && "models" in body && Array.isArray(body.models)
        ? body.models
        : Array.isArray(body)
          ? body
          : []
    const wanted = path.resolve(model.path)
    const found = list.find((item) => item.model_path && path.resolve(item.model_path) === wanted)
    if (found) return found.id
    throw new Error(`omlx does not see a model at ${model.path}.`)
  }

  /** The engine's name for a model, rescanning the models folder when it was added after omlx started. */
  function resolveName(url: string, model: ModelRef) {
    return nameOf(url, model).catch(async () => {
      await admin(url, "/admin/api/reload", { method: "POST", timeoutMs: 60_000 })
      return nameOf(url, model)
    })
  }

  // Helper models this driver has handed out, by model id, so they can be freed by name.
  const sides = new Map<string, string>()

  return {
    kind: "omlx",
    formats: ["mlx"],
    async load(model, shape, report) {
      const url = await server(report)
      const name = await resolveName(url, model)
      const id = encodeURIComponent(name)
      await admin(url, `/admin/api/models/${id}/settings`, { method: "PUT", body: JSON.stringify(omlxSettings(shape)) })
      report("Loading weights")
      await admin(url, `/admin/api/models/${id}/load`, { method: "POST", timeoutMs: options.loadTimeoutMs ?? 600_000 })
      current.loaded = name
      return { url: `${url}/v1`, model: name, headers: { authorization: `Bearer ${key}` } }
    },
    async unload() {
      const url = current.url
      const name = current.loaded
      current.loaded = undefined
      if (!url || !name || !current.process?.alive()) return
      await admin(url, `/admin/api/models/${encodeURIComponent(name)}/unload`, {
        method: "POST",
        timeoutMs: 60_000,
      }).catch(() => undefined)
    },
    async side(model, report) {
      const url = await server(report)
      const name = await resolveName(url, model)
      sides.set(model.id, name)
      // omlx loads it at the first request and, when memory runs short, drops whichever model was used longest ago.
      return { url: `${url}/v1`, model: name, headers: { authorization: `Bearer ${key}` } }
    },
    async sideUnload(model) {
      const url = current.url
      const name = sides.get(model.id)
      sides.delete(model.id)
      if (!url || !name || !current.process?.alive()) return
      await admin(url, `/admin/api/models/${encodeURIComponent(name)}/unload`, {
        method: "POST",
        timeoutMs: 60_000,
      }).catch(() => undefined)
    },
    async stop() {
      sides.clear()
      await stop()
    },
    state(): EngineState {
      return {
        kind: "omlx",
        status: current.starting ? "starting" : current.process ? "running" : current.error ? "failed" : "stopped",
        pid: current.process?.pid,
        url: current.url,
        error: current.error,
        logPath: options.logPath,
      }
    },
  }
}
