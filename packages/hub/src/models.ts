// The models on disk, as the rest of Bunker sees them: what each is, which engine runs it, how it will be
// loaded, and whether that fits this machine.

import { inspectFolder, inspectGguf, type Inspected } from "@bunker/engines/inspect"
import type { ModelRef } from "@bunker/engines/types"
import { plan, type Machine, type ModelFacts, type RunShape } from "@bunker/governor/fit"
import { recommend } from "@bunker/governor/recommend"
import path from "node:path"
import type { LocalModel, ModelFormat, ModelRole, ModelSettings, ModelSpeed } from "./api"
import type { Db } from "./db"

/** What the library's store reports for one install. */
export type InstalledModel = {
  readonly id: string
  readonly repo: string
  readonly format: ModelFormat
  readonly path: string
  readonly quant?: string
  readonly bytes: number
  readonly modified: number
  readonly companions: readonly string[]
}

export type ModelsOptions = {
  readonly installed: () => Promise<readonly InstalledModel[]>
  readonly db: Db
  readonly machine: Machine
  /** Engines available on this machine, by format. */
  readonly engines: Partial<Record<ModelFormat, LocalModel["engine"]>>
  /** Extra models that exist without files, for the fake engine. */
  readonly extra?: () => readonly LocalModel[]
}

/** `Qwen3.5-4B-MLX-4bit` reads better as `Qwen3.5 4B`. */
export function displayName(repo: string, inspected?: Inspected) {
  const leaf = repo.split("/").at(-1) ?? repo
  const cleaned = leaf
    .replace(/[-_.](mlx|gguf|mflux)\b/gi, "")
    .replace(/[-_.](\d+(\.\d+)?bit|q\d+|bf16|fp16|f16|mxfp\d|dwq|qat)\b/gi, "")
    .replace(/^allenai_/i, "")
    .replace(/[-_]+/g, " ")
    .replace(/^molmoweb(\d)/i, "MolmoWeb $1")
    .trim()
  return cleaned || inspected?.name || leaf
}

export function modelID(installed: InstalledModel) {
  if (installed.format !== "gguf") return `${installed.format}/${installed.repo}`
  return `gguf/${installed.repo}/${path.basename(installed.path).replace(/\.gguf$/i, "")}`
}

function roleOf(installed: InstalledModel, inspected: Inspected): ModelRole {
  if (installed.format === "mflux") return "image"
  if (inspected.kind === "unknown") return /embed/i.test(installed.repo) ? "embedding" : "other"
  if (inspected.kind === "image") return "image"
  return inspected.kind
}

export function createModels(options: ModelsOptions) {
  const settings = options.db.records<ModelSettings>("model-settings")
  const speeds = options.db.records<ModelSpeed>("model-speed")
  const inspections = new Map<string, Promise<Inspected>>()
  const cache: { list?: Promise<LocalModel[]> } = {}

  function inspect(installed: InstalledModel) {
    const key = `${installed.path}:${installed.modified}`
    const known = inspections.get(key)
    if (known) return known
    const mmproj = installed.companions.find((file) => /mmproj/i.test(path.basename(file)))
    const fresh = installed.format === "gguf" ? inspectGguf(installed.path, mmproj) : inspectFolder(installed.path)
    inspections.set(key, fresh)
    return fresh
  }

  // A vision projector is loaded with its model, so it counts toward both disk and memory.
  async function companionBytes(installed: InstalledModel) {
    const sizes = await Promise.all(installed.companions.map((file) => Bun.file(file).size))
    return sizes.reduce((sum, size) => sum + size, 0)
  }

  async function describe(installed: InstalledModel): Promise<LocalModel> {
    const inspected = await inspect(installed)
    const extraBytes = await companionBytes(installed)
    const id = modelID(installed)
    const role = roleOf(installed, inspected)
    const facts: ModelFacts = {
      id,
      kind: role === "image" ? "image" : role === "embedding" ? "embedding" : role === "chat" ? (inspected.vision ? "vision" : "chat") : "audio",
      weightsBytes: installed.bytes + extraBytes,
      params: inspected.params,
      layers: inspected.layers,
      kvHeads: inspected.kvHeads,
      headDim: inspected.headDim,
    }
    const chosen = settings.get(id) ?? {}
    const recommended = recommend(facts, options.machine, { contextMax: inspected.contextMax }).shape
    const shape: RunShape = {
      contextTokens: Math.min(chosen.contextTokens ?? recommended.contextTokens, inspected.contextMax ?? Infinity),
      slots: Math.max(1, chosen.slots ?? recommended.slots),
      cacheBits: chosen.cacheBits ?? recommended.cacheBits,
    }
    return {
      id,
      installedID: installed.id,
      repo: installed.repo,
      name: displayName(installed.repo, inspected),
      format: installed.format,
      engine: role === "chat" || role === "embedding" ? (options.engines[installed.format] ?? "none") : installed.format === "mflux" ? "mflux" : "none",
      role,
      purpose: role === "chat" && /molmoweb|ui-tars|fara-/i.test(installed.repo) ? ("browser" as const) : undefined,
      quant: installed.quant,
      bytes: installed.bytes + extraBytes,
      path: installed.path,
      modified: installed.modified,
      vision: inspected.vision,
      tools: inspected.tools,
      reasoning: inspected.reasoning,
      contextMax: inspected.contextMax,
      settings: chosen,
      shape,
      recommended,
      plan: plan(facts, shape, options.machine),
      speed: speeds.get(id),
    }
  }

  function list() {
    cache.list ??= options
      .installed()
      .then((items) => Promise.all(items.map(describe)))
      .then((models) => [...models, ...(options.extra?.() ?? [])].toSorted((a, b) => a.name.localeCompare(b.name)))
    return cache.list
  }

  async function get(id: string) {
    return (await list()).find((model) => model.id === id)
  }

  return {
    list,
    get,
    /** Forget what was read; call after anything on disk or in settings changes. */
    invalidate() {
      cache.list = undefined
    },
    /** The engine-facing view of a model, or nothing when it is not installed or cannot be served. */
    async ref(id: string): Promise<ModelRef | undefined> {
      const model = await get(id)
      if (!model || (model.format !== "mlx" && model.format !== "gguf" && model.engine !== "fake")) return undefined
      const installed = (await options.installed()).find((item) => modelID(item) === id)
      return {
        id,
        format: model.engine === "fake" ? "fake" : (model.format as "mlx" | "gguf"),
        path: model.path,
        mmproj: installed?.companions.find((file) => /mmproj/i.test(path.basename(file))),
        bytes: model.bytes,
      }
    },
    async shape(id: string): Promise<RunShape> {
      return (await get(id))?.shape ?? { contextTokens: 8192, slots: 1, cacheBits: 16 }
    },
    settings: {
      get: (id: string) => settings.get(id) ?? {},
      set(id: string, patch: ModelSettings) {
        const merged = { ...settings.get(id), ...patch }
        // An explicit null-like clears a field back to the recommendation.
        const cleaned = Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== undefined && value !== null))
        settings.put(id, cleaned)
        cache.list = undefined
        return cleaned as ModelSettings
      },
      reset(id: string) {
        settings.remove(id)
        cache.list = undefined
      },
    },
    recordSpeed(id: string, speed: ModelSpeed) {
      speeds.put(id, speed)
      cache.list = undefined
    },
  }
}

export type Models = ReturnType<typeof createModels>
