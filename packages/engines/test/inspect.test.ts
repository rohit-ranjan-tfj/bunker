import { describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { inspectFolder, inspectGguf, readGgufMetadata } from "../src/inspect"

function ggufString(value: string) {
  const bytes = Buffer.from(value, "utf8")
  const length = Buffer.alloc(8)
  length.writeBigUInt64LE(BigInt(bytes.length))
  return Buffer.concat([length, bytes])
}
function u32(value: number) {
  const buffer = Buffer.alloc(4)
  buffer.writeUInt32LE(value)
  return buffer
}
function u64(value: number) {
  const buffer = Buffer.alloc(8)
  buffer.writeBigUInt64LE(BigInt(value))
  return buffer
}
type Entry = [
  string,
  "string" | "u32" | "u64" | "strings" | "u32s" | "bools",
  string | number | string[] | number[] | boolean[],
]
function gguf(entries: Entry[]) {
  const body = entries.map(([key, type, value]) => {
    if (type === "u32s")
      return Buffer.concat([
        ggufString(key),
        u32(9),
        u32(4),
        u64((value as number[]).length),
        ...(value as number[]).map(u32),
      ])
    if (type === "bools")
      return Buffer.concat([
        ggufString(key),
        u32(9),
        u32(7),
        u64((value as boolean[]).length),
        Buffer.from((value as boolean[]).map((item) => (item ? 1 : 0))),
      ])
    if (type === "string") return Buffer.concat([ggufString(key), u32(8), ggufString(value as string)])
    if (type === "u32") return Buffer.concat([ggufString(key), u32(4), u32(value as number)])
    if (type === "u64") return Buffer.concat([ggufString(key), u32(10), u64(value as number)])
    const items = value as string[]
    return Buffer.concat([ggufString(key), u32(9), u32(8), u64(items.length), ...items.map(ggufString)])
  })
  return Buffer.concat([Buffer.from("GGUF"), u32(3), u64(0), u64(entries.length), ...body])
}

async function temp() {
  return mkdtemp(path.join(os.tmpdir(), "bunker-inspect-"))
}

describe("inspect", () => {
  test("reads a GGUF header, skipping the vocabulary", async () => {
    const folder = await temp()
    const file = path.join(folder, "model.gguf")
    await writeFile(
      file,
      gguf([
        ["general.architecture", "string", "qwen35"],
        ["general.name", "string", "Qwen3.5 4B"],
        ["qwen35.context_length", "u32", 262144],
        ["qwen35.block_count", "u32", 36],
        ["qwen35.embedding_length", "u32", 2560],
        ["qwen35.attention.head_count", "u32", 16],
        ["qwen35.attention.head_count_kv", "u32", 8],
        ["qwen35.attention.key_length", "u32", 128],
        ["tokenizer.ggml.tokens", "strings", Array.from({ length: 500 }, (_, index) => `tok${index}`)],
        [
          "tokenizer.chat_template",
          "string",
          "{% if tools %}<tool_call>{% endif %}{% if enable_thinking %}<think>{% endif %}",
        ],
      ]),
    )
    const meta = await readGgufMetadata(file)
    expect(meta.get("tokenizer.ggml.tokens")).toEqual({ length: 500 })
    const facts = await inspectGguf(file)
    expect(facts).toMatchObject({
      architecture: "qwen35",
      name: "Qwen3.5 4B",
      contextMax: 262144,
      layers: 36,
      kvHeads: 8,
      headDim: 128,
      vision: false,
      tools: true,
      reasoning: true,
      kind: "chat",
    })
    expect((await inspectGguf(file, "/somewhere/mmproj.gguf")).vision).toBe(true)
    await rm(folder, { recursive: true })
  })

  test("stops cleanly when the header is cut short", async () => {
    const folder = await temp()
    const file = path.join(folder, "cut.gguf")
    const whole = gguf([
      ["general.architecture", "string", "llama"],
      ["llama.context_length", "u32", 8192],
      ["general.name", "string", "x".repeat(200)],
    ])
    await writeFile(file, whole.subarray(0, whole.length - 50))
    const meta = await readGgufMetadata(file)
    expect(meta.get("llama.context_length")).toBe(8192)
    expect(meta.has("general.name")).toBe(false)
    await rm(folder, { recursive: true })
  })

  test("is empty for a file that is not GGUF", async () => {
    const folder = await temp()
    const file = path.join(folder, "not.gguf")
    await writeFile(file, "hello world, definitely not a model file")
    expect((await readGgufMetadata(file)).size).toBe(0)
    expect((await inspectGguf(file)).kind).toBe("chat")
    await rm(folder, { recursive: true })
  })

  test("reads on when the vocabulary is longer than the first read, so the chat template is not lost", async () => {
    const folder = await temp()
    const file = path.join(folder, "model.gguf")
    await writeFile(
      file,
      gguf([
        ["general.architecture", "string", "gemma4"],
        ["tokenizer.ggml.tokens", "strings", Array.from({ length: 800 }, (_, index) => `token-number-${index}`)],
        ["tokenizer.chat_template", "string", "{% if tools %}<tool_call>{% endif %}"],
      ]),
    )
    // The vocabulary alone is about 19 KB; the first read here is 4 KB and the second eight times that.
    expect((await readGgufMetadata(file, 4096)).get("tokenizer.chat_template")).toContain("tool_call")
    // A file that simply ends early is read once and what was found is kept.
    await writeFile(file, (await Bun.file(file).bytes()).subarray(0, 2000))
    expect((await readGgufMetadata(file, 4096)).get("general.architecture")).toBe("gemma4")
    await rm(folder, { recursive: true })
  })

  test("a Gemma file: head counts per layer, and most layers keeping only a window", async () => {
    const folder = await temp()
    const file = path.join(folder, "model.gguf")
    // The numbers of Gemma 4 26B-A4B: every sixth layer keeps the whole conversation.
    const windowed = Array.from({ length: 30 }, (_, layer) => (layer + 1) % 6 !== 0)
    await writeFile(
      file,
      gguf([
        ["general.architecture", "string", "gemma4"],
        ["gemma4.block_count", "u32", 30],
        ["gemma4.embedding_length", "u32", 2816],
        ["gemma4.attention.head_count", "u32", 16],
        ["gemma4.attention.head_count_kv", "u32s", windowed.map((yes) => (yes ? 8 : 2))],
        ["gemma4.attention.key_length", "u32", 512],
        ["gemma4.attention.value_length", "u32", 512],
        ["gemma4.attention.sliding_window", "u32", 1024],
        ["gemma4.attention.sliding_window_pattern", "bools", windowed],
        ["gemma4.attention.key_length_swa", "u32", 256],
        ["gemma4.attention.value_length_swa", "u32", 256],
      ]),
    )
    const facts = await inspectGguf(file)
    expect(facts.kvHeads).toBe(8)
    // llama.cpp's own log for this model at 16-bit: 640 MiB for 32,768 tokens in 5 layers, which is 20,480 bytes
    // a token, and 300 MiB held by the other 25 whatever the length. Two bytes a number.
    expect(facts.cache).toEqual({ perToken: 20480 / 2, fixed: (300 * 1024 ** 2) / 2 })
    await rm(folder, { recursive: true })
  })

  test("a Gemma folder for MLX: the same split, from layer types or from every-Nth", async () => {
    const folder = await temp()
    const write = (config: Record<string, unknown>) =>
      writeFile(path.join(folder, "config.json"), JSON.stringify({ model_type: "gemma4", text_config: config }))
    const shared = {
      num_hidden_layers: 12,
      num_attention_heads: 8,
      num_key_value_heads: 4,
      head_dim: 256,
      hidden_size: 2048,
      sliding_window: 512,
    }
    await write({
      ...shared,
      global_head_dim: 512,
      num_global_key_value_heads: 2,
      attention_k_eq_v: true,
      layer_types: Array.from({ length: 12 }, (_, layer) =>
        (layer + 1) % 6 === 0 ? "full_attention" : "sliding_attention",
      ),
    })
    // Two layers keep everything: 2 heads of 512, keys and values. Ten keep 512 tokens: 4 heads of 256.
    expect((await inspectFolder(folder)).cache).toEqual({ perToken: 2 * 2 * 512 * 2, fixed: 10 * 4 * 256 * 2 * 512 })
    await write({ ...shared, sliding_window_pattern: 6 })
    expect((await inspectFolder(folder)).cache).toEqual({ perToken: 2 * 4 * 256 * 2, fixed: 10 * 4 * 256 * 2 * 512 })
    // Other families carry a `sliding_window` key without windowing anything.
    await write({ ...shared })
    expect((await inspectFolder(folder)).cache).toBeUndefined()
    await rm(folder, { recursive: true })
  })

  test("reads an MLX folder, including a multimodal config", async () => {
    const folder = await temp()
    await writeFile(
      path.join(folder, "config.json"),
      JSON.stringify({
        model_type: "qwen3_5",
        architectures: ["Qwen3_5ForConditionalGeneration"],
        text_config: {
          num_hidden_layers: 32,
          num_attention_heads: 16,
          num_key_value_heads: 4,
          hidden_size: 2560,
          max_position_embeddings: 262144,
        },
        vision_config: { depth: 24 },
      }),
    )
    await writeFile(
      path.join(folder, "chat_template.jinja"),
      "{% if tools %}x{% endif %}{% if enable_thinking %}y{% endif %}",
    )
    expect(await inspectFolder(folder)).toMatchObject({
      architecture: "qwen3_5",
      contextMax: 262144,
      layers: 32,
      kvHeads: 4,
      headDim: 160,
      vision: true,
      tools: true,
      reasoning: true,
      kind: "chat",
    })
    await rm(folder, { recursive: true })
  })

  test("recognises speech and embedding folders", async () => {
    const folder = await temp()
    await writeFile(path.join(folder, "config.json"), JSON.stringify({ model_type: "parakeet" }))
    expect((await inspectFolder(folder)).kind).toBe("speech-to-text")
    await writeFile(path.join(folder, "config.json"), JSON.stringify({ model_type: "bert", num_hidden_layers: 12 }))
    expect((await inspectFolder(folder)).kind).toBe("embedding")
    await rm(folder, { recursive: true })
  })
})
