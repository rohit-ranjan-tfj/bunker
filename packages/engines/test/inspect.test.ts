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
type Entry = [string, "string" | "u32" | "u64" | "strings", string | number | string[]]
function gguf(entries: Entry[]) {
  const body = entries.map(([key, type, value]) => {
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
