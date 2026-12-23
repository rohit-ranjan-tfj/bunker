// Reads what a model says about itself from its files: context length, attention shape, whether it sees
// images. The governor turns these into memory estimates; the library shows them.

import { open, readFile } from "node:fs/promises"
import path from "node:path"

export type Inspected = {
  /** Architecture name as the model reports it, e.g. `qwen3_5` or `gemma4`. */
  readonly architecture?: string
  /** Display name from the file, when present. */
  readonly name?: string
  /** Longest context the model was trained for, in tokens. */
  readonly contextMax?: number
  readonly layers?: number
  readonly heads?: number
  readonly kvHeads?: number
  readonly hiddenSize?: number
  /** Attention head width; with layers and kvHeads it gives the context-cache size per token. */
  readonly headDim?: number
  /**
   * Set for models whose layers differ, as in Gemma, where a few layers keep the whole conversation and the rest
   * only a recent window. Counted in numbers, not bytes: what one token adds in the layers that keep everything,
   * and what the windowed layers hold whatever the length. Overrides layers, kvHeads and headDim.
   */
  readonly cache?: LayeredCache
  readonly params?: number
  readonly vision: boolean
  readonly audio: boolean
  /** The chat template mentions tools, so the model was trained to call them. */
  readonly tools: boolean
  /** The chat template has a thinking switch. */
  readonly reasoning: boolean
  /** "chat", or what else the files say this is. */
  readonly kind: "chat" | "embedding" | "reranker" | "speech-to-text" | "text-to-speech" | "image" | "unknown"
}

type Json = Record<string, unknown>

const object = (value: unknown): Json | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined
const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined)
const text = (value: unknown) => (typeof value === "string" ? value : undefined)

async function json(file: string) {
  return readFile(file, "utf8")
    .then((content): unknown => JSON.parse(content))
    .then(object)
    .catch(() => undefined)
}

function fromTemplate(template: string | undefined) {
  const source = template ?? ""
  return {
    tools: /\btools\b|tool_call/.test(source),
    reasoning: /enable_thinking|<think>|reasoning_content|thinking/.test(source),
  }
}

/** An MLX (or Transformers-style) model folder. */
export type LayeredCache = { readonly perToken: number; readonly fixed: number }

/** Context-cache sizes for a model whose layers are not all alike. See `Inspected.cache`. */
export function layeredCache(input: {
  readonly layers: number
  /** Tokens a windowed layer holds. */
  readonly held: number
  readonly windowed: (layer: number) => boolean
  /** Key-and-value heads of a layer. */
  readonly heads: (layer: number) => number
  /** Width of one head's key plus the width of its value. */
  readonly span: (layer: number) => number
}): LayeredCache {
  const rows = Array.from({ length: input.layers }, (_, layer) => ({
    windowed: input.windowed(layer),
    numbers: input.heads(layer) * input.span(layer),
  }))
  const sum = (windowed: boolean) =>
    rows.filter((row) => row.windowed === windowed).reduce((total, row) => total + row.numbers, 0)
  return { perToken: sum(false), fixed: sum(true) * input.held }
}

export async function inspectFolder(folder: string): Promise<Inspected> {
  const [config, tokenizer, templateFile, sentence] = await Promise.all([
    json(path.join(folder, "config.json")),
    json(path.join(folder, "tokenizer_config.json")),
    readFile(path.join(folder, "chat_template.jinja"), "utf8").catch(() => undefined),
    // Written by sentence-transformers for every embedding model, whatever it is built on.
    json(path.join(folder, "config_sentence_transformers.json")),
  ])
  const name = path.basename(folder).toLowerCase()
  // Multimodal models keep the language model's shape under `text_config`.
  const language = object(config?.text_config) ?? config ?? {}
  const pick = (key: string) => number(language[key]) ?? number(config?.[key])
  const layers = pick("num_hidden_layers")
  const heads = pick("num_attention_heads")
  const hiddenSize = pick("hidden_size")
  const headDim = pick("head_dim") ?? (hiddenSize && heads ? hiddenSize / heads : undefined)
  const kvHeads = pick("num_key_value_heads") ?? heads
  // Gemma 3 and 4, as mlx-lm reads them: `layer_types` names each layer, or every Nth layer keeps everything.
  // Other families have a `sliding_window` key too and do not window their cache, so that key alone is not enough.
  const window = pick("sliding_window")
  const types = Array.isArray(language.layer_types) ? language.layer_types : undefined
  const every = pick("sliding_window_pattern")
  const windowed = types
    ? (layer: number) => types[layer] === "sliding_attention"
    : every
      ? (layer: number) => (layer + 1) % every !== 0
      : undefined
  const wideHeads = language.attention_k_eq_v === true ? pick("num_global_key_value_heads") : undefined
  const wideDim = pick("global_head_dim")
  const cache =
    layers && window && windowed && headDim && kvHeads
      ? layeredCache({
          // The last layers of some models reuse the cache of earlier ones.
          layers: layers - (pick("num_kv_shared_layers") ?? 0),
          held: window,
          windowed,
          heads: (layer) => (windowed(layer) ? kvHeads : (wideHeads ?? kvHeads)),
          span: (layer) => 2 * (windowed(layer) ? headDim : wideDim || headDim),
        })
      : undefined
  const type =
    `${text(config?.model_type) ?? ""} ${(Array.isArray(config?.architectures) ? config.architectures : []).join(" ")}`.toLowerCase()
  const template = templateFile ?? text(tokenizer?.chat_template)
  // Speech models often have no `model_type` at all, and a reranker has the same files as the chat model it is
  // built on, so the folder's name is read as well.
  const kind: Inspected["kind"] = /whisper|parakeet|canary|sensevoice|voxtral|moonshine/.test(`${type} ${name}`)
    ? "speech-to-text"
    : /kokoro|tts|csm|dia\b|chatterbox/.test(`${type} ${name}`)
      ? "text-to-speech"
      : /rerank/.test(`${type} ${name}`)
        ? "reranker"
        : sentence || /embedding/.test(type) || (/bert|sentence|e5|bge|gte/.test(type) && !template)
          ? "embedding"
          : config && (template || layers)
            ? "chat"
            : "unknown"
  return {
    architecture: text(config?.model_type),
    contextMax: pick("max_position_embeddings") ?? number(tokenizer?.model_max_length),
    layers,
    heads,
    kvHeads,
    hiddenSize,
    headDim,
    cache,
    vision: object(config?.vision_config) !== undefined,
    audio: object(config?.audio_config) !== undefined,
    kind,
    ...fromTemplate(template),
  }
}

// GGUF value types, from the format specification.
const sizes: Record<number, number> = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 }

/**
 * Reads the key-value header of a GGUF file. Stops early at the first value that runs past what was read; the
 * keys needed here come before the large tokenizer tables.
 */
export async function readGgufMetadata(file: string, maxBytes = 16 * 1024 * 1024) {
  // The header's length is not written anywhere, and the vocabulary inside it runs from 2 MB to 15 MB (Gemma's
  // 262,000 tokens). The chat template comes after it, so a read that stops short loses what the model can do.
  const first = await readGgufHeader(file, maxBytes)
  if (first.whole || first.short) return first.values
  return (await readGgufHeader(file, maxBytes * 8)).values
}

async function readGgufHeader(file: string, maxBytes: number) {
  const handle = await open(file, "r")
  const buffer = Buffer.alloc(maxBytes)
  const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0).finally(() => handle.close())
  const data = buffer.subarray(0, bytesRead)
  const values = new Map<string, unknown>()
  // `short` says the file ended before the read did, so reading more cannot help.
  const result = (whole: boolean) => ({ values, whole, short: bytesRead < maxBytes })
  if (data.length < 24 || data.toString("latin1", 0, 4) !== "GGUF") return result(true)
  const cursor = { at: 24 }
  const fits = (length: number) => cursor.at + length <= data.length
  const readString = () => {
    if (!fits(8)) return undefined
    const length = Number(data.readBigUInt64LE(cursor.at))
    cursor.at += 8
    if (!fits(length)) return undefined
    const value = data.toString("utf8", cursor.at, cursor.at + length)
    cursor.at += length
    return value
  }
  const readScalar = (type: number): unknown => {
    const size = sizes[type]
    if (size === undefined || !fits(size)) return undefined
    const at = cursor.at
    cursor.at += size
    if (type === 0) return data.readUInt8(at)
    if (type === 1) return data.readInt8(at)
    if (type === 2) return data.readUInt16LE(at)
    if (type === 3) return data.readInt16LE(at)
    if (type === 4) return data.readUInt32LE(at)
    if (type === 5) return data.readInt32LE(at)
    if (type === 6) return data.readFloatLE(at)
    if (type === 7) return data.readUInt8(at) !== 0
    if (type === 10) return Number(data.readBigUInt64LE(at))
    if (type === 11) return Number(data.readBigInt64LE(at))
    return data.readDoubleLE(at)
  }
  const complete = Symbol("incomplete")
  const readValue = (type: number): unknown => {
    if (type === 8) return readString() ?? complete
    if (type !== 9) return readScalar(type) ?? complete
    if (!fits(12)) return complete
    const element = data.readUInt32LE(cursor.at)
    const count = Number(data.readBigUInt64LE(cursor.at + 4))
    cursor.at += 12
    // Large tables (the vocabulary) are skipped, not kept.
    const keep = count <= 64
    const items: unknown[] = []
    for (let index = 0; index < count; index++) {
      const item = readValue(element)
      if (item === complete) return complete
      if (keep) items.push(item)
    }
    return keep ? items : { length: count }
  }
  const count = Number(data.readBigUInt64LE(16))
  for (let index = 0; index < count; index++) {
    const key = readString()
    if (key === undefined || !fits(4)) break
    const type = data.readUInt32LE(cursor.at)
    cursor.at += 4
    const value = readValue(type)
    if (value === complete) break
    values.set(key, value)
  }
  return result(values.size >= count)
}

/** A GGUF model file, optionally with its vision projector beside it. */
export async function inspectGguf(file: string, mmproj?: string): Promise<Inspected> {
  const meta = await readGgufMetadata(file).catch(() => new Map<string, unknown>())
  const architecture = text(meta.get("general.architecture"))
  const field = (name: string) => number(meta.get(`${architecture}.${name}`))
  const layers = field("block_count")
  const heads = field("attention.head_count")
  const hiddenSize = field("embedding_length")
  const keyLength = field("attention.key_length")
  const valueLength = field("attention.value_length") ?? keyLength
  // Gemma files give one head count per layer and say which layers keep only a window.
  const each = (name: string) => {
    const value = meta.get(`${architecture}.${name}`)
    return Array.isArray(value) ? (value as readonly unknown[]) : undefined
  }
  const headsBy = each("attention.head_count_kv")?.flatMap((value) => number(value) ?? [])
  const kvHeads = field("attention.head_count_kv") ?? (headsBy?.length ? Math.max(...headsBy) : heads)
  const window = field("attention.sliding_window")
  const pattern = each("attention.sliding_window_pattern")
  const cache =
    layers && window && keyLength && valueLength && kvHeads && pattern?.length === layers
      ? layeredCache({
          layers,
          // llama.cpp sizes these layers for the window and one step of prompt reading (512 tokens). Read from
          // its own log for Gemma 4 26B: 1,536 cells in 25 layers beside 32,768 cells in 5.
          held: window + 512,
          windowed: (layer) => pattern[layer] === true,
          heads: (layer) => headsBy?.[layer] ?? kvHeads,
          span: (layer) =>
            pattern[layer] === true
              ? (field("attention.key_length_swa") ?? keyLength) + (field("attention.value_length_swa") ?? valueLength)
              : keyLength + valueLength,
        })
      : undefined
  const template = text(meta.get("tokenizer.chat_template"))
  const type = text(meta.get("general.type"))
  return {
    architecture,
    name: text(meta.get("general.name")),
    contextMax: field("context_length"),
    layers,
    heads,
    kvHeads,
    hiddenSize,
    headDim: keyLength ?? (hiddenSize && heads ? hiddenSize / heads : undefined),
    cache,
    params: number(meta.get("general.parameter_count")),
    vision: mmproj !== undefined || type === "mmproj",
    audio: false,
    kind: field("pooling_type") !== undefined && !template ? "embedding" : "chat",
    ...fromTemplate(template),
  }
}
