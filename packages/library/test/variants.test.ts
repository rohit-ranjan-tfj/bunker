import { describe, expect, test } from "bun:test"
import type { RepoInfo } from "../src/hf"
import { format, ggufQuant, quantBits, repoQuant, variants } from "../src/variants"

const GB = 1e9

function repo(id: string, files: [string, number][], extra: Partial<RepoInfo> = {}): RepoInfo {
  return {
    id,
    author: id.slice(0, id.indexOf("/")),
    downloads: 0,
    likes: 0,
    lastModified: "2026-03-02T15:00:30.000Z",
    tags: [],
    gated: false,
    files: files.map(([path, size]) => ({ path, size, sha256: size > 1e6 ? "ab".repeat(32) : undefined })),
    ...extra,
  }
}

const gguf = repo("unsloth/Tiny-4B-GGUF", [
  [".gitattributes", 3060],
  ["README.md", 78906],
  ["params.json", 120],
  ["template.jinja", 900],
  ["Tiny-4B-Q8_0.gguf", 4.4 * GB],
  ["Tiny-4B-Q4_K_M.gguf", 2.7 * GB],
  ["Tiny-4B-UD-Q4_K_XL.gguf", 2.9 * GB],
  ["Tiny-4B-IQ4_XS.gguf", 2.4 * GB],
  ["Tiny-4B-BF16-00001-of-00002.gguf", 5 * GB],
  ["Tiny-4B-BF16-00002-of-00002.gguf", 3.4 * GB],
  ["Q6_K/Tiny-4B-00002-of-00002.gguf", 1.5 * GB],
  ["Q6_K/Tiny-4B-00001-of-00002.gguf", 2 * GB],
  ["mmproj-F16.gguf", 0.67 * GB],
  ["mmproj-BF16.gguf", 0.68 * GB],
  ["imatrix_unsloth.gguf_file", 3626496],
])

describe("gguf repositories", () => {
  test("one variant per quantization, smallest first", () => {
    expect(format(gguf)).toBe("gguf")
    expect(variants(gguf).map((variant) => [variant.id, variant.bits, variant.bytes])).toEqual([
      ["IQ4_XS", 4, 2.4 * GB],
      ["Q4_K_M", 4, 2.7 * GB],
      ["UD-Q4_K_XL", 4, 2.9 * GB],
      ["Q6_K", 6, 3.5 * GB],
      ["Q8_0", 8, 4.4 * GB],
      ["BF16", 16, 8.4 * GB],
    ])
  })

  test("the parts of a split file are one variant, in order", () => {
    const split = variants(gguf).find((variant) => variant.id === "BF16")
    expect(split?.files.map((file) => file.path)).toEqual([
      "Tiny-4B-BF16-00001-of-00002.gguf",
      "Tiny-4B-BF16-00002-of-00002.gguf",
    ])
    expect(split?.label).toBe("BF16")
    expect(split?.quant).toBe("BF16")
  })

  test("a folder named after a quantization groups the files inside it", () => {
    const folder = variants(gguf).find((variant) => variant.id === "Q6_K")
    expect(folder?.files.map((file) => file.path)).toEqual([
      "Q6_K/Tiny-4B-00001-of-00002.gguf",
      "Q6_K/Tiny-4B-00002-of-00002.gguf",
    ])
  })

  test("vision projectors are companions of every variant and never variants themselves", () => {
    const all = variants(gguf)
    expect(all.some((variant) => variant.files.some((file) => file.path.includes("mmproj")))).toBe(false)
    expect(all.every((variant) => variant.format === "gguf")).toBe(true)
    all.forEach((variant) =>
      expect(variant.companions.map((file) => file.path)).toEqual(["mmproj-F16.gguf", "mmproj-BF16.gguf"]),
    )
  })

  test("small non-weight files are left out", () => {
    const paths = variants(gguf).flatMap((variant) => variant.files.map((file) => file.path))
    expect(paths.every((path) => path.endsWith(".gguf"))).toBe(true)
    expect(paths).toHaveLength(8)
  })

  test("a file without a readable quantization is still offered, under its own name", () => {
    const plain = repo("acme/plain-GGUF", [
      ["ggml-model.gguf", 3 * GB],
      ["README.md", 10],
    ])
    expect(variants(plain)).toMatchObject([
      { id: "ggml-model", label: "ggml-model", quant: undefined, bits: undefined },
    ])
  })

  test("two models with the same quantization keep distinct ids", () => {
    const pair = repo("acme/pair-GGUF", [
      ["small-Q4_K_M.gguf", 1 * GB],
      ["large-Q4_K_M.gguf", 2 * GB],
      ["large-Q8_0.gguf", 4 * GB],
    ])
    expect(variants(pair).map((variant) => [variant.id, variant.label])).toEqual([
      ["small-Q4_K_M", "Q4_K_M"],
      ["large-Q4_K_M", "Q4_K_M"],
      ["Q8_0", "Q8_0"],
    ])
  })

  test("reads quantizations from file names, whatever the case or separator", () => {
    expect(ggufQuant("Qwen3.5-4B-Q4_K_M.gguf")).toBe("Q4_K_M")
    expect(ggufQuant("model.Q8_0.gguf")).toBe("Q8_0")
    expect(ggufQuant("modelQ8_0.gguf")).toBe("Q8_0")
    expect(ggufQuant("model-iq4_xs.gguf")).toBe("IQ4_XS")
    expect(ggufQuant("model-F16.gguf")).toBe("F16")
    expect(ggufQuant("model-BF16.gguf")).toBe("BF16")
    expect(ggufQuant("Qwen3.5-4B-UD-Q4_K_XL.gguf")).toBe("UD-Q4_K_XL")
    expect(ggufQuant("model_q5_k_s-00003-of-00009.gguf")).toBe("Q5_K_S")
    expect(ggufQuant("Q3_K_L/model-00001-of-00002.gguf")).toBe("Q3_K_L")
    expect(ggufQuant("seq2seq-base.gguf")).toBeUndefined()
  })

  test("reads bits per weight from a quantization name", () => {
    expect(["Q4_K_M", "Q5_K_S", "Q6_K", "Q8_0", "F16", "BF16", "UD-Q4_K_XL", "IQ2_XXS"].map(quantBits)).toEqual([
      4, 5, 6, 8, 16, 16, 4, 2,
    ])
    expect(["4bit", "qat-4bit", "8bit", "bf16", "fp16", "mxfp4", "q8", "DWQ"].map(quantBits)).toEqual([
      4,
      4,
      8,
      16,
      16,
      4,
      8,
      undefined,
    ])
  })
})

describe("mlx repositories", () => {
  const mlx = repo(
    "mlx-community/Tiny-4B-MLX-4bit",
    [
      [".gitattributes", 1570],
      ["README.md", 2273],
      ["config.json", 3366],
      ["model.safetensors", 3_034_300_695],
      ["tokenizer.json", 19_989_343],
    ],
    { tags: ["mlx", "safetensors"], library: "mlx" },
  )

  test("the whole repository is one variant", () => {
    expect(format(mlx)).toBe("mlx")
    const all = variants(mlx)
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({ id: "default", label: "4-bit", format: "mlx", quant: "4bit", bits: 4 })
    expect(all[0].files.map((file) => file.path)).toEqual([
      "README.md",
      "config.json",
      "model.safetensors",
      "tokenizer.json",
    ])
    expect(all[0].companions).toEqual([])
    expect(all[0].bytes).toBe(2273 + 3366 + 3_034_300_695 + 19_989_343)
  })

  test("reads the quantization from the repository name", () => {
    expect(repoQuant("mlx-community/Qwen3.5-4B-MLX-4bit")).toEqual({ quant: "4bit", label: "4-bit", bits: 4 })
    expect(repoQuant("mlx-community/gemma-3-4b-it-8bit")).toEqual({ quant: "8bit", label: "8-bit", bits: 8 })
    expect(repoQuant("mlx-community/model-6bit")?.bits).toBe(6)
    expect(repoQuant("mlx-community/model-3bit")?.bits).toBe(3)
    expect(repoQuant("mlx-community/model-bf16")).toEqual({ quant: "bf16", label: "bf16", bits: 16 })
    expect(repoQuant("mlx-community/model-fp16")).toEqual({ quant: "fp16", label: "fp16", bits: 16 })
    expect(repoQuant("mlx-community/model-mxfp4")).toEqual({ quant: "mxfp4", label: "mxfp4", bits: 4 })
    expect(repoQuant("mlx-community/gemma-3-4b-it-qat-4bit")).toEqual({
      quant: "qat-4bit",
      label: "4-bit QAT",
      bits: 4,
    })
    expect(repoQuant("mlx-community/Qwen3-4B-4bit-DWQ")).toEqual({ quant: "4bit-DWQ", label: "4-bit DWQ", bits: 4 })
    expect(repoQuant("mlx-community/Qwen3-4B-DWQ")).toEqual({ quant: "DWQ", label: "DWQ" })
    expect(repoQuant("mlx-community/Qwen3-4B")).toBeUndefined()
  })

  test("the same files without any MLX marker are not called MLX", () => {
    const torch = repo("Qwen/Tiny-4B", [
      ["config.json", 3366],
      ["model.safetensors", 8 * GB],
    ])
    expect(format(torch)).toBe("other")
    expect(variants(torch)).toMatchObject([{ id: "default", label: "Default", format: "other", bytes: 3366 + 8 * GB }])
  })
})

describe("mflux repositories", () => {
  const mflux = repo(
    "mflux-community/flux2-klein-4b-mflux-q4",
    [
      [".gitattributes", 1570],
      ["model_index.json", 400],
      ["config.json", 500],
      ["transformer/0.safetensors", 2.3 * GB],
      ["text_encoder/0.safetensors", 2.6 * GB],
      ["vae/0.safetensors", 0.2 * GB],
    ],
    { tags: ["mflux", "safetensors", "mlx"], library: "mflux" },
  )

  test("recognised before MLX, as a single variant with every file", () => {
    expect(format(mflux)).toBe("mflux")
    const all = variants(mflux)
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({ id: "default", label: "4-bit", format: "mflux", quant: "q4", bits: 4 })
    expect(all[0].files).toHaveLength(5)
    expect(all[0].bytes).toBe(400 + 500 + 2.3 * GB + 2.6 * GB + 0.2 * GB)
  })

  test("reads the mflux spellings of a quantization", () => {
    expect(repoQuant("mflux-community/flux2-klein-4b-mflux-q8")).toEqual({ quant: "q8", label: "8-bit", bits: 8 })
    expect(repoQuant("someone/FLUX.1-dev-mflux-4bit")).toEqual({ quant: "4bit", label: "4-bit", bits: 4 })
    expect(format(repo("someone/FLUX.1-dev-mflux-4bit", [["a.safetensors", GB]]))).toBe("mflux")
  })
})

test("a repository with nothing to download has no variants", () => {
  expect(variants(repo("acme/empty", [[".gitattributes", 10]]))).toEqual([])
  expect(variants(repo("acme/projector-only-GGUF", [["mmproj-F16.gguf", GB]]))).toEqual([])
})

test("an importance matrix file is not offered as a model", () => {
  const found = variants(
    repo("acme/tiny-GGUF", [
      ["acme_tiny-imatrix.gguf", 0.01 * GB],
      ["acme_tiny-Q4_K_M.gguf", 2 * GB],
    ]),
  )
  expect(found.map((variant) => variant.id)).toEqual(["Q4_K_M"])
})

test("prediction and draft heads are not offered as models", () => {
  const found = variants(
    repo("acme/big-35B-A3B-GGUF", [
      ["MTP/dflash-big-35B-A3B-Q4_K_M.gguf", 0.24 * GB],
      ["MTP/mtp-big-35B-A3B-Q8_0.gguf", 2 * GB],
      ["mtp-big-35B-A3B-BF16.gguf", 3.7 * GB],
      ["big-35B-A3B-UD-IQ1_S.gguf", 21 * GB],
      ["big-35B-A3B-UD-Q4_K_M.gguf", 35 * GB],
      ["Q8_0/big-35B-A3B-Q8_0.gguf", 60 * GB],
      ["mmproj-F16.gguf", 0.9 * GB],
    ]),
  )
  expect(found.map((variant) => variant.id)).toEqual(["UD-IQ1_S", "UD-Q4_K_M", "Q8_0"])
  // A model that merely has the letters in its name is still a model.
  expect(variants(repo("acme/mtpilot-GGUF", [["mtpilot-7B-Q4_K_M.gguf", 4 * GB]])).map((v) => v.id)).toEqual(["Q4_K_M"])
})
