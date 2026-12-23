import { describe, expect, test } from "bun:test"
import { llamaArgs } from "../src/llamacpp"

const model = { id: "gguf/a/b/c", format: "gguf" as const, path: "/models/c.gguf", bytes: 1 }
const base = { contextTokens: 8192, slots: 2, cacheBits: 8 as const }
const after = (args: readonly string[], flag: string) => args[args.indexOf(flag) + 1]

describe("llama-server's command line", () => {
  test("a model that fits goes onto the GPU whole, with the context shared between its slots", () => {
    const args = llamaArgs({ model, shape: { ...base, pinWeights: true }, port: 1234, key: "k" })
    expect(after(args, "--gpu-layers")).toBe("all")
    expect(after(args, "--ctx-size")).toBe("16384")
    expect(after(args, "--cache-type-k")).toBe("q8_0")
    expect(args).toContain("--mlock")
    expect(args).not.toContain("--no-repack")
  })

  test("a model larger than memory is mapped from the SSD and run by the CPU, never pinned", () => {
    const args = llamaArgs({
      model,
      shape: { ...base, slots: 1, pinWeights: true, fromDisk: true },
      port: 1234,
      key: "k",
    })
    expect(after(args, "--gpu-layers")).toBe("0")
    expect(args).toContain("--no-repack")
    expect(args).not.toContain("--mlock")
  })
})
