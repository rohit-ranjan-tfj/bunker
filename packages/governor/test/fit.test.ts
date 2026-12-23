import { describe, expect, test } from "bun:test"
import {
  budget,
  cacheBytesPerToken,
  cacheFixedBytes,
  classify,
  estimate,
  machine,
  maxContext,
  maxSlots,
  namedSize,
  plan,
  type ModelFacts,
} from "../src/fit"

const GB = 1024 ** 3
const air = machine(16 * GB)

describe("models that keep only a window in most layers", () => {
  const gemma: ModelFacts = {
    id: "gemma-4-26b",
    kind: "chat",
    weightsBytes: 13.6e9,
    layers: 30,
    kvHeads: 8,
    headDim: 512,
    layeredCache: { bytesPerToken: 20480, fixedBytes: 300 * 1024 ** 2 },
  }

  test("the context costs what the layers really hold, not layers times heads times width", () => {
    expect(cacheBytesPerToken(gemma, 16)).toBe(20480)
    expect(cacheBytesPerToken(gemma, 8)).toBe(10240)
    expect(cacheFixedBytes(gemma, 16)).toBe(300 * 1024 ** 2)
    const shape = { contextTokens: 32768, slots: 1, cacheBits: 16 as const }
    // What llama.cpp allocates for this model at this size: 640 MiB and 300 MiB.
    expect(estimate(gemma, shape).contextBytes).toBe(940 * 1024 ** 2)
    expect(estimate(gemma, { ...shape, slots: 2 }).contextBytes).toBe(2 * 940 * 1024 ** 2)
    expect(estimate(gemma, shape).source).toBe("config")
  })

  test("slots and context are counted with the fixed part of every slot", () => {
    const small = { ...gemma, weightsBytes: 6e9 }
    const slots = maxSlots(small, 8192, 16, air)
    const fits = (count: number) =>
      estimate(small, { contextTokens: 8192, slots: count, cacheBits: 16 }).totalBytes <= budget(air)
    expect(fits(slots)).toBe(true)
    expect(fits(slots + 1)).toBe(false)
    const longest = maxContext(small, 2, 16, air)
    const within = (tokens: number) =>
      estimate(small, { contextTokens: tokens, slots: 2, cacheBits: 16 }).totalBytes <= budget(air)
    expect(within(longest)).toBe(true)
    expect(within(longest + 1)).toBe(false)
  })

  test("a measured figure still wins", () => {
    expect(cacheBytesPerToken({ ...gemma, measuredCacheBytesPerToken: 5000 }, 16)).toBe(5000)
    expect(cacheFixedBytes({ ...gemma, measuredCacheBytesPerToken: 5000 }, 16)).toBe(0)
  })
})

const qwen4b: ModelFacts = { id: "qwen3.5-4b-4bit", kind: "chat", weightsBytes: 3.06e9, params: 4e9 }
const qwen9b: ModelFacts = { id: "qwen3.5-9b-4bit", kind: "chat", weightsBytes: 5.98e9, params: 9e9 }
const gptoss: ModelFacts = { id: "gpt-oss-20b", kind: "chat", weightsBytes: 13.5e9, params: 21e9, activeParams: 3.6e9 }
const moe35: ModelFacts = { id: "qwen3.6-35b-a3b", kind: "chat", weightsBytes: 20e9, params: 35e9, activeParams: 3e9 }
const dense27: ModelFacts = { id: "qwen3.6-27b", kind: "chat", weightsBytes: 17e9, params: 27e9 }
const klein: ModelFacts = { id: "flux-3-klein-q4", kind: "image", weightsBytes: 5.33e9 }

describe("budget", () => {
  test("a 16 GB machine leaves about 11.8 GB for a model", () => {
    const usable = budget(air) / GB
    expect(usable).toBeGreaterThan(11.5)
    expect(usable).toBeLessThan(12.1)
  })

  test("a large machine is bounded by its reserve, not the GPU fraction", () => {
    const studio = machine(128 * GB)
    expect(budget(studio) / GB).toBeCloseTo(128 * 0.74, 0)
  })
})

describe("cache size", () => {
  test("uses the attention shape when the config is known", () => {
    const shaped: ModelFacts = { ...qwen9b, layers: 36, kvHeads: 8, headDim: 128 }
    // keys + values, 36 layers, 8 heads of 128, 2 bytes each
    expect(cacheBytesPerToken(shaped, 16)).toBe(2 * 36 * 8 * 128 * 2)
    expect(cacheBytesPerToken(shaped, 8)).toBe(36 * 8 * 128 * 2)
  })

  test("a measured figure overrides the estimate and still scales with precision", () => {
    const measured: ModelFacts = { ...qwen9b, measuredCacheBytesPerToken: 50_000 }
    expect(cacheBytesPerToken(measured, 16)).toBe(50_000)
    expect(cacheBytesPerToken(measured, 4)).toBe(12_500)
  })

  test("the heuristic grows with model size", () => {
    expect(cacheBytesPerToken(qwen9b, 16)).toBeGreaterThan(cacheBytesPerToken(qwen4b, 16))
  })
})

describe("fit", () => {
  const chat = { contextTokens: 8192, slots: 1, cacheBits: 16 as const }

  test("small chat models fit", () => {
    expect(plan(qwen4b, chat, air).fit).toBe("fits")
    expect(plan(qwen9b, chat, air).fit).toBe("fits")
  })

  test("a 20B model that nearly fills memory is not reported as comfortable", () => {
    expect(plan(gptoss, chat, air).fit).not.toBe("fits")
  })

  test("a sparse model larger than memory runs from SSD", () => {
    expect(plan(moe35, chat, air).fit).toBe("ssd")
  })

  test("a dense model larger than memory is an overnight job", () => {
    expect(plan(dense27, chat, air).fit).toBe("overnight")
  })

  test("image pipelines count working memory on top of weights", () => {
    const result = estimate(klein, chat)
    expect(result.totalBytes).toBeGreaterThan(klein.weightsBytes + 2 * GB)
    expect(classify(result.totalBytes, klein, air)).not.toBe("overnight")
  })

  test("a measured image peak replaces the estimate", () => {
    const result = estimate({ ...klein, measuredPeakBytes: 9.4e9 }, chat)
    expect(result.totalBytes).toBe(9.4e9)
    expect(result.source).toBe("measured")
  })
})

describe("swarm sizing", () => {
  test("more slots fit on the smaller model", () => {
    const small = maxSlots(qwen4b, 8192, 16, air)
    const large = maxSlots(qwen9b, 8192, 16, air)
    expect(small).toBeGreaterThan(large)
    expect(large).toBeGreaterThanOrEqual(2)
  })

  test("halving cache precision roughly doubles the slots", () => {
    const full = maxSlots(qwen9b, 8192, 16, air)
    const half = maxSlots(qwen9b, 8192, 8, air)
    expect(half).toBeGreaterThanOrEqual(full * 2 - 1)
  })

  test("a plan at the reported maximum still fits, and one more slot does not", () => {
    const slots = maxSlots(qwen9b, 8192, 16, air)
    expect(plan(qwen9b, { contextTokens: 8192, slots, cacheBits: 16 }, air).headroomBytes).toBeGreaterThanOrEqual(0)
    expect(plan(qwen9b, { contextTokens: 8192, slots: slots + 1, cacheBits: 16 }, air).headroomBytes).toBeLessThan(0)
  })

  test("context shrinks as slots are added", () => {
    expect(maxContext(qwen9b, 4, 16, air)).toBeLessThan(maxContext(qwen9b, 1, 16, air))
  })

  test("a model over budget gets no slots", () => {
    expect(maxSlots(dense27, 8192, 16, air)).toBe(0)
  })
})

describe("what a name says about size", () => {
  test("a mixture-of-experts name gives the total and the active part", () => {
    expect(namedSize("unsloth/Qwen3.6-35B-A3B-GGUF")).toEqual({ params: 35e9, activeParams: 3e9 })
    expect(namedSize("unsloth/gemma-4-26B-A4B-it-GGUF:UD-IQ4_XS")).toEqual({ params: 26e9, activeParams: 4e9 })
    expect(namedSize("ggml-org/gpt-oss-20b-GGUF")).toEqual({ params: 20.9e9, activeParams: 3.6e9 })
  })

  test("an ordinary name gives the total only, and a name without a size gives nothing", () => {
    expect(namedSize("mlx-community/Qwen3.5-9B-MLX-4bit")).toEqual({ params: 9e9 })
    expect(namedSize("unsloth/gemma-4-12b-it-GGUF")).toEqual({ params: 12e9 })
    expect(namedSize("unsloth/gemma-4-E4B-it-GGUF")).toEqual({ params: 4e9 })
    expect(namedSize("mlx-community/Kokoro-82M-bf16")).toEqual({})
    expect(namedSize("mflux-community/flux-3-image-klein-mflux-q4")).toEqual({})
    // "4bit" and "8B" inside another word are not sizes.
    expect(namedSize("someone/model-4bit")).toEqual({})
  })

  test("a sparse model larger than memory runs from disk; a dense one of the same size is an overnight job", () => {
    const air = machine(16 * 1024 ** 3)
    const shape = { contextTokens: 8192, slots: 1, cacheBits: 16 } as const
    const bytes = 13.6e9
    const sparse = { id: "a", kind: "chat" as const, weightsBytes: bytes, ...namedSize("gemma-4-26B-A4B-it") }
    const dense = { id: "b", kind: "chat" as const, weightsBytes: bytes, ...namedSize("gemma-4-27b-it") }
    expect(plan(sparse, shape, air).fit).toBe("ssd")
    expect(plan(dense, shape, air).fit).toBe("overnight")
  })
})
