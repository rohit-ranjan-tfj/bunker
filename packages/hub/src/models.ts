// The models on disk, as the rest of Bunker sees them: what each is, which engine runs it, how it will be
// loaded, and whether that fits this machine.

import { inspectFolder, inspectGguf, type Inspected } from "@bunker/engines/inspect"
import type { ModelRef } from "@bunker/engines/types"
import type { RunShape as EngineShape } from "@bunker/engines/types"
import { maxSlots, namedSize, plan, type Machine, type ModelFacts, type RunShape } from "@bunker/governor/fit"
import { contextSteps, recommend } from "@bunker/governor/recommend"
import { paramsFromBytes, SMALL_PARAMS } from "@bunker/smallmodel"
import path from "node:path"
import type { LocalModel, ModelFormat, ModelRole, ModelSettings, ModelSpeed, Preset } from "./api"
import { catalog } from "./catalog"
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

/** Bits per weight from a quantization label such as `4bit`, `Q4_K_M` or `8bit`. Mixed schemes cost a little more. */
export function bitsOf(quant?: string) {
  const bits = Number(quant?.match(/(\d+)\s*bit/i)?.[1] ?? quant?.match(/q(\d+)/i)?.[1])
  return Number.isFinite(bits) && bits > 0 ? bits + 0.5 : 4.5
}

const within = (value: unknown, low: number, high: number) =>
  typeof value === "number" && Number.isFinite(value) && value >= low && value <= high

/** The settings in `patch` that are valid, with `null` kept to mean "back to the recommendation". */
export function checkSettings(patch: Record<string, unknown>): { settings: Record<string, unknown>; problem?: string } {
  const rules: Record<keyof ModelSettings, (value: unknown) => boolean> = {
    contextTokens: (value) => within(value, 1024, 1_048_576) && Number.isInteger(value),
    slots: (value) => within(value, 1, 16) && Number.isInteger(value),
    cacheBits: (value) => value === 16 || value === 8 || value === 4,
    thinking: (value) => value === "auto" || value === "on" || value === "off",
    temperature: (value) => within(value, 0, 2),
    maxOutputTokens: (value) => within(value, 64, 65_536) && Number.isInteger(value),
    smallModel: (value) => value === "auto" || value === "on" || value === "off",
    thinkingBudget: (value) => within(value, 0, 100_000) && Number.isInteger(value),
  }
  const unknown = Object.keys(patch).find((key) => !(key in rules))
  if (unknown) return { settings: {}, problem: `There is no setting called ${unknown}.` }
  const bad = Object.entries(patch).find(([key, value]) => value !== null && !rules[key as keyof ModelSettings](value))
  if (bad) return { settings: {}, problem: `${bad[0]} cannot be ${JSON.stringify(bad[1])}.` }
  return { settings: patch }
}

/**
 * Ready-made settings for one chat model on this machine. Each is worked out from the model's size, so "long
 * documents" on a 4B model is a longer context than on a 9B one.
 */
export function presetsFor(
  facts: ModelFacts,
  target: Machine,
  recommended: RunShape,
  chosen: ModelSettings,
  contextMax = Infinity,
): Preset[] {
  const small = Math.min(8192, contextMax)
  // The longest context one request can have while the model still fits comfortably, at full then half precision.
  const longest = ([16, 8] as const)
    .flatMap((cacheBits) =>
      contextSteps
        .filter((size) => size <= contextMax)
        .toReversed()
        .map((contextTokens) => ({ contextTokens, slots: 1, cacheBits })),
    )
    .toSorted((a, b) => b.contextTokens - a.contextTokens || b.cacheBits - a.cacheBits)
    .find((shape) => plan(facts, shape, target).fit === "fits") ?? {
    contextTokens: small,
    slots: 1,
    cacheBits: 8 as const,
  }
  // As many requests at once as still fit comfortably, up to eight: more than that and each one crawls.
  const ceiling = Math.max(2, Math.min(8, maxSlots(facts, small, recommended.cacheBits, target)))
  const width =
    Array.from({ length: ceiling - 1 }, (_, index) => ceiling - index).find(
      (slots) => plan(facts, { contextTokens: small, slots, cacheBits: recommended.cacheBits }, target).fit === "fits",
    ) ?? 2
  const defined: { id: Preset["id"]; title: string; summary: string; settings: Preset["settings"]; shape: RunShape }[] =
    [
      {
        id: "balanced",
        title: "Balanced",
        summary: "Bunker's own choice for this model on this Mac.",
        settings: {},
        shape: recommended,
      },
      {
        id: "quick",
        title: "Quick",
        summary: "Short context, one request at a time, no thinking first. Fastest to load and to answer.",
        settings: { contextTokens: small, slots: 1, thinking: "off" },
        shape: { contextTokens: small, slots: 1, cacheBits: recommended.cacheBits },
      },
      {
        id: "documents",
        title: "Long documents",
        summary: "The longest context that still fits comfortably, for one request at a time.",
        settings: { contextTokens: longest.contextTokens, slots: 1, cacheBits: longest.cacheBits },
        shape: longest,
      },
      {
        id: "team",
        title: "Team",
        summary: `${width} requests at once with a short context each, for swarms.`,
        settings: { contextTokens: small, slots: width, thinking: "off" },
        shape: { contextTokens: small, slots: width, cacheBits: recommended.cacheBits },
      },
    ]
  const keys = ["contextTokens", "slots", "cacheBits", "thinking"] as const
  // A model larger than memory runs one request at a time, and its own choice already has the longest context
  // worth having: the two presets that promise something that "fits" would promise nothing.
  const fit = plan(facts, recommended, target).fit
  const offered =
    fit === "ssd" || fit === "overnight"
      ? defined.filter((preset) => preset.id === "balanced" || preset.id === "quick")
      : defined
  return offered.map((preset) => ({
    ...preset,
    plan: plan(facts, preset.shape, target),
    active: keys.every((key) => (chosen[key] ?? undefined) === (preset.settings[key] ?? undefined)),
  }))
}

export function modelID(installed: InstalledModel) {
  if (installed.format !== "gguf") return `${installed.format}/${installed.repo}`
  return `gguf/${installed.repo}/${path.basename(installed.path).replace(/\.gguf$/i, "")}`
}

function roleOf(installed: InstalledModel, inspected: Inspected): ModelRole {
  if (installed.format === "mflux") return "image"
  if (inspected.kind === "unknown") {
    if (/rerank/i.test(installed.repo)) return "reranker"
    if (/embed/i.test(installed.repo)) return "embedding"
    if (/whisper|parakeet/i.test(installed.repo)) return "speech-to-text"
    if (/kokoro|tts/i.test(installed.repo)) return "text-to-speech"
    return "other"
  }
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
      kind:
        role === "image"
          ? "image"
          : role === "embedding" || role === "reranker"
            ? "embedding"
            : role === "chat"
              ? inspected.vision
                ? "vision"
                : "chat"
              : "audio",
      weightsBytes: installed.bytes + extraBytes,
      // The file gives the total; only the name says how much of it works on each token.
      activeParams: role === "chat" ? namedSize(installed.repo).activeParams : undefined,
      params: inspected.params ?? (role === "chat" ? namedSize(installed.repo).params : undefined),
      layers: inspected.layers,
      kvHeads: inspected.kvHeads,
      headDim: inspected.headDim,
      // Two bytes a number at 16-bit.
      layeredCache: inspected.cache
        ? { bytesPerToken: inspected.cache.perToken * 2, fixedBytes: inspected.cache.fixed * 2 }
        : undefined,
    }
    const chosen = settings.get(id) ?? {}
    const params =
      inspected.params ??
      (role === "chat" ? Math.round(paramsFromBytes(installed.bytes, bitsOf(installed.quant))) : undefined)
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
      // A model from Bunker's own picks keeps the name its card has.
      name:
        catalog.find((entry) => entry.repo === installed.repo && !entry.variant)?.title ??
        displayName(installed.repo, inspected),
      format: installed.format,
      engine:
        // The MLX engine also serves the small helper models: search vectors, reranking and speech.
        role === "chat" || (role !== "image" && role !== "other" && installed.format === "mlx")
          ? (options.engines[installed.format] ?? "none")
          : installed.format === "mflux"
            ? "mflux"
            : "none",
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
      params,
      small:
        role === "chat" &&
        (chosen.smallModel === "on" || (chosen.smallModel !== "off" && (params ?? Infinity) <= SMALL_PARAMS)),
      settings: chosen,
      shape,
      recommended,
      plan: plan(facts, shape, options.machine),
      speed: speeds.get(id),
      presets: role === "chat" ? presetsFor(facts, options.machine, recommended, chosen, inspected.contextMax) : [],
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
    /** How the engine should load the model: its chosen shape, and whether it has to be read from the SSD. */
    async shape(id: string): Promise<EngineShape> {
      const model = await get(id)
      if (!model) return { contextTokens: 8192, slots: 1, cacheBits: 16 }
      // A GGUF model larger than memory is mapped from the SSD and run by the CPU (D39).
      const fromDisk = model.format === "gguf" && (model.plan.fit === "ssd" || model.plan.fit === "overnight")
      return fromDisk ? { ...model.shape, fromDisk } : model.shape
    },
    settings: {
      get: (id: string) => settings.get(id) ?? {},
      set(id: string, patch: ModelSettings) {
        const merged = { ...settings.get(id), ...patch }
        // An explicit null-like clears a field back to the recommendation.
        const cleaned = Object.fromEntries(
          Object.entries(merged).filter(([, value]) => value !== undefined && value !== null),
        )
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
