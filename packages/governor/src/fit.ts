// Memory planning for one machine.
//
// Everything a model needs has to fit in unified memory: the weights, one context cache per
// parallel slot, and some working room. These functions estimate that total before a model is
// loaded, classify how it will run on this machine, and answer "how many agents can share
// this model" for swarms. Estimates are replaced by measured figures once a benchmark exists.

const GB = 1024 ** 3

export type ModelKind = "chat" | "vision" | "image" | "embedding" | "audio"

export interface ModelFacts {
  readonly id: string
  readonly kind: ModelKind
  /** Size of the weight files on disk; resident size is close to this for quantized weights. */
  readonly weightsBytes: number
  /** Total parameter count, when known. */
  readonly params?: number
  /** For mixture-of-experts models: parameters active per token. */
  readonly activeParams?: number
  /** Attention shape, when the model config is available. */
  readonly layers?: number
  readonly kvHeads?: number
  readonly headDim?: number
  /**
   * For models where only a few layers keep the whole conversation and the rest a recent window: context-cache
   * bytes one token adds at 16-bit, and the bytes the windowed layers hold whatever the length.
   */
  readonly layeredCache?: { readonly bytesPerToken: number; readonly fixedBytes: number }
  /** Peak memory reported by the runtime or a benchmark; overrides every estimate. */
  readonly measuredPeakBytes?: number
  /** Measured context-cache bytes per token; overrides the shape-based estimate. */
  readonly measuredCacheBytesPerToken?: number
}

export interface RunShape {
  readonly contextTokens: number
  readonly slots: number
  /** Precision of the context cache: 16-bit default, 8 or 4 when cache quantization is on. */
  readonly cacheBits: 16 | 8 | 4
}

export interface Machine {
  readonly memoryBytes: number
  /** Fraction of memory the GPU may use before the system pushes back. About 0.74 on Apple Silicon. */
  readonly gpuFraction: number
  /** Memory kept for macOS, the browser and this app. */
  readonly reserveBytes: number
}

export type Fit = "fits" | "tight" | "ssd" | "overnight"

export interface Estimate {
  readonly weightsBytes: number
  readonly contextBytes: number
  readonly overheadBytes: number
  readonly totalBytes: number
  readonly source: "measured" | "config" | "heuristic"
}

export interface Plan {
  readonly estimate: Estimate
  readonly budgetBytes: number
  readonly headroomBytes: number
  readonly fit: Fit
}

export function machine(memoryBytes: number): Machine {
  return {
    memoryBytes,
    gpuFraction: 0.74,
    // Small machines cannot spare a quarter of their memory; large ones do not need to.
    reserveBytes: Math.min(Math.max(memoryBytes * 0.25, 3.5 * GB), 8 * GB),
  }
}

/** Memory a model may use: bounded by the GPU limit and by what the rest of the system needs. */
export function budget(target: Machine) {
  return Math.min(target.memoryBytes * target.gpuFraction, target.memoryBytes - target.reserveBytes)
}

/** Context-cache bytes one slot holds before the first token, in models whose windowed layers are sized up front. */
export function cacheFixedBytes(model: ModelFacts, cacheBits: RunShape["cacheBits"]) {
  if (model.measuredCacheBytesPerToken !== undefined || !model.layeredCache) return 0
  return (model.layeredCache.fixedBytes * cacheBits) / 16
}

/** Context-cache bytes for one token in one slot. */
export function cacheBytesPerToken(model: ModelFacts, cacheBits: RunShape["cacheBits"]) {
  const scale = cacheBits / 16
  if (model.measuredCacheBytesPerToken !== undefined) return model.measuredCacheBytesPerToken * scale
  if (model.layeredCache) return model.layeredCache.bytesPerToken * scale
  if (model.layers !== undefined && model.kvHeads !== undefined && model.headDim !== undefined) {
    // Keys and values, two bytes each at 16-bit, for every layer.
    return 2 * model.layers * model.kvHeads * model.headDim * 2 * scale
  }
  // Without a config, scale from size. Current decoders share keys and values across heads, so the cache
  // grows slowly with model size. Fitted to Qwen3.5 4B, measured at 131 KB per token on this Mac.
  const billions = model.params !== undefined ? model.params / 1e9 : model.weightsBytes / 0.6e9
  return 90_000 * Math.max(billions, 0.5) ** 0.25 * scale
}

export function estimate(model: ModelFacts, shape: RunShape): Estimate {
  const weightsBytes = model.weightsBytes
  if (model.kind === "image") {
    // Image pipelines hold a text encoder, a transformer and a decoder, plus large activations.
    const overheadBytes = Math.max(2.5 * GB, weightsBytes * 0.6)
    const totalBytes = model.measuredPeakBytes ?? weightsBytes + overheadBytes
    return {
      weightsBytes,
      contextBytes: 0,
      overheadBytes: totalBytes - weightsBytes,
      totalBytes,
      source: model.measuredPeakBytes !== undefined ? "measured" : "heuristic",
    }
  }
  const contextBytes =
    model.kind === "embedding" || model.kind === "audio"
      ? 0
      : (cacheBytesPerToken(model, shape.cacheBits) * shape.contextTokens + cacheFixedBytes(model, shape.cacheBits)) *
        Math.max(shape.slots, 1)
  // Runtime buffers, tokenizer, vision tower activations.
  const overheadBytes = 0.5 * GB + (model.kind === "vision" ? 0.7 * GB : 0) + weightsBytes * 0.03
  const source =
    model.measuredCacheBytesPerToken !== undefined
      ? "measured"
      : model.layeredCache || (model.layers !== undefined && model.kvHeads !== undefined && model.headDim !== undefined)
        ? "config"
        : "heuristic"
  return { weightsBytes, contextBytes, overheadBytes, totalBytes: weightsBytes + contextBytes + overheadBytes, source }
}

/** Mixture-of-experts models whose names do not give their active size: total and active parameters. */
const KNOWN_SPARSE: readonly (readonly [RegExp, number, number])[] = [
  [/gpt-oss-20b/i, 20.9e9, 3.6e9],
  [/gpt-oss-120b/i, 116.8e9, 5.1e9],
]

/**
 * What a model's name says about its size. "Qwen3.6-35B-A3B" is 35 billion parameters of which 3 billion work
 * on each token; "gemma-4-12b-it" is 12 billion, all of them working.
 */
export function namedSize(name: string): { readonly params?: number; readonly activeParams?: number } {
  const known = KNOWN_SPARSE.find(([pattern]) => pattern.test(name))
  if (known) return { params: known[1], activeParams: known[2] }
  const sparse = /(\d+(?:\.\d+)?)B-A(\d+(?:\.\d+)?)B(?![a-z0-9])/i.exec(name)
  if (sparse) return { params: Number(sparse[1]) * 1e9, activeParams: Number(sparse[2]) * 1e9 }
  const dense = /(?:^|[-_/ ])E?(\d+(?:\.\d+)?)B(?![a-z0-9])/i.exec(name)
  return dense ? { params: Number(dense[1]) * 1e9 } : {}
}

function isSparse(model: ModelFacts) {
  // A model reads only its active experts per token, so paging the rest from SSD stays usable.
  return model.activeParams !== undefined && model.params !== undefined && model.activeParams <= model.params * 0.35
}

export function classify(totalBytes: number, model: ModelFacts, target: Machine): Fit {
  const limit = budget(target)
  if (totalBytes <= limit * 0.85) return "fits"
  if (totalBytes <= limit) return "tight"
  return isSparse(model) ? "ssd" : "overnight"
}

export function plan(model: ModelFacts, shape: RunShape, target: Machine): Plan {
  const result = estimate(model, shape)
  const budgetBytes = budget(target)
  return {
    estimate: result,
    budgetBytes,
    headroomBytes: budgetBytes - result.totalBytes,
    fit: classify(result.totalBytes, model, target),
  }
}

/** The most parallel slots this model can serve at the given context without leaving the budget. */
export function maxSlots(model: ModelFacts, contextTokens: number, cacheBits: RunShape["cacheBits"], target: Machine) {
  const fixed = cacheFixedBytes(model, cacheBits)
  // The estimate at no context already holds one slot's fixed part; take it out to count whole slots.
  const base = estimate(model, { contextTokens: 0, slots: 1, cacheBits }).totalBytes - fixed
  const perSlot = cacheBytesPerToken(model, cacheBits) * contextTokens + fixed
  if (perSlot <= 0) return 1
  return Math.max(Math.floor((budget(target) - base) / perSlot), 0)
}

/** The longest context, in tokens, this model can hold across the given slots. */
export function maxContext(model: ModelFacts, slots: number, cacheBits: RunShape["cacheBits"], target: Machine) {
  const base = estimate(model, { contextTokens: 0, slots: Math.max(slots, 1), cacheBits })
  const perToken = cacheBytesPerToken(model, cacheBits) * Math.max(slots, 1)
  if (perToken <= 0) return 0
  return Math.max(Math.floor((budget(target) - base.totalBytes) / perToken), 0)
}

export function describe(fit: Fit) {
  if (fit === "fits") return "Fits in memory"
  if (fit === "tight") return "Tight: fits with little room left"
  if (fit === "ssd") return "Runs from SSD: larger than memory, slower"
  return "Overnight: far larger than memory, very slow"
}
