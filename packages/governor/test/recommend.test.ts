import { describe, expect, test } from "bun:test"
import { machine, type ModelFacts } from "../src/fit"
import { recommend } from "../src/recommend"

const GB = 1024 ** 3
const mac16 = machine(16 * GB)
// Qwen3.5 4B as measured from its files: 32 layers, 4 KV heads of width 256.
const small: ModelFacts = { id: "4b", kind: "chat", weightsBytes: 2.74 * GB, layers: 32, kvHeads: 4, headDim: 256 }
const medium: ModelFacts = { id: "9b", kind: "chat", weightsBytes: 5.98 * GB, layers: 36, kvHeads: 8, headDim: 256 }
const huge: ModelFacts = { id: "35b", kind: "chat", weightsBytes: 22 * GB, layers: 48, kvHeads: 8, headDim: 256 }

describe("recommend", () => {
  test("gives a small model a long context and two slots", () => {
    const result = recommend(small, mac16, { contextMax: 262144 })
    expect(result.plan.fit).toBe("fits")
    expect(result.shape.slots).toBe(2)
    expect(result.shape.contextTokens).toBeGreaterThanOrEqual(16384)
    expect(result.shape.cacheBits).toBe(16)
  })

  test("shrinks the context for a larger model so it still fits", () => {
    const result = recommend(medium, mac16, { contextMax: 262144 })
    expect(["fits", "tight"]).toContain(result.plan.fit)
    expect(result.shape.contextTokens).toBeLessThan(recommend(small, mac16, { contextMax: 262144 }).shape.contextTokens)
    expect(result.plan.estimate.totalBytes).toBeLessThanOrEqual(result.plan.budgetBytes)
  })

  test("never exceeds the model's own context", () => {
    expect(recommend(small, mac16, { contextMax: 8192 }).shape.contextTokens).toBe(8192)
  })

  test("a model larger than memory gets one slot and the longest context a quarter of the budget holds", () => {
    // Its weights are read from the SSD as needed, so the context is what has to stay in memory.
    const result = recommend(huge, mac16, { contextMax: 262144 })
    expect(result.plan.fit).toBe("overnight")
    expect(result.shape).toEqual({ contextTokens: 8192, slots: 1, cacheBits: 8 })
    expect(result.plan.estimate.contextBytes).toBeLessThanOrEqual(result.plan.budgetBytes / 4)
  })

  test("a model larger than memory whose context is cheap keeps a long one at full precision", () => {
    // Gemma 4 26B-A4B: 20 KB a token in the few layers that keep everything, 300 MiB in the rest.
    const gemma: ModelFacts = {
      id: "gemma-26b",
      kind: "chat",
      weightsBytes: 13.6e9,
      params: 26e9,
      activeParams: 4e9,
      layeredCache: { bytesPerToken: 20480, fixedBytes: 300 * 1024 ** 2 },
    }
    const result = recommend(gemma, mac16, { contextMax: 262144 })
    expect(result.plan.fit).toBe("ssd")
    expect(result.shape).toEqual({ contextTokens: 32768, slots: 1, cacheBits: 16 })
    expect(result.plan.estimate.contextBytes).toBe(20480 * 32768 + 300 * 1024 ** 2)
  })
})
