// Knowledge inside the hub: the user's folders and imported conversations made searchable, and the short list
// of things they have asked Bunker to remember.
//
// The search itself lives in @bunker/knowledge. This file gives it the models (a small embedding model, and a
// reranking model when one is installed, both run by the MLX engine beside the chat model), the routes the app
// uses, and the two tools agents call: one to search, one to suggest a memory.

import { environmentCommand } from "@bunker/engines/omlx"
import type { Endpoint } from "@bunker/engines/types"
import {
  createKnowledge,
  KnowledgeError,
  parseExport,
  type Converter,
  type Embedder,
  type Hit,
  type Reranker,
} from "@bunker/knowledge"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, stat, unlink } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { HubEvent, KnowledgeInfo, KnowledgeSearch, LocalModel, Memory } from "./api"
import type { Db } from "./db"
import type { Home } from "./home"
import { HttpError, invalid, notFound, type createRouter } from "./router"
import type { HubTool } from "./tools/server"

export type KnowledgeOptions = {
  readonly home: Home
  readonly db: Db
  readonly router: ReturnType<typeof createRouter>
  readonly emit: (event: HubEvent) => void
  readonly models: () => Promise<readonly LocalModel[]>
  /** Where to send requests for a helper model; see the engine supervisor. */
  readonly side: (id: string) => Promise<Endpoint>
  /** The real path of a folder or file inside the home folder, or a refusal. */
  readonly inside: (target: string) => Promise<string>
  /** Called when what agents are told about the user changes. */
  readonly changed?: () => Promise<void> | void
  readonly fetch?: typeof fetch
  /** Replace the models and the document converter, for tests. */
  readonly embedder?: () => Embedder | undefined
  readonly reranker?: () => Reranker | undefined
  readonly convert?: Converter
  readonly now?: () => number
}

/**
 * A reranking model scores each passage between 0 (unrelated) and 1 (answers the question). Passages under this
 * are left out, so an agent is not handed unrelated text just because nothing better was found. Measured with
 * Qwen3-Reranker: right passages scored 0.09 to 0.99, unrelated ones under 0.001.
 */
const RERANK_FLOOR = 0.02

/** How each family of embedding model wants a question and a document worded. */
function wording(repo: string) {
  if (/embeddinggemma/i.test(repo))
    return {
      query: (text: string) => `task: search result | query: ${text}`,
      document: (text: string, title?: string) => `title: ${title?.trim() || "none"} | text: ${text}`,
    }
  if (/qwen3-embedding/i.test(repo))
    return {
      query: (text: string) =>
        `Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery:${text}`,
      document: (text: string) => text,
    }
  return { query: (text: string) => text, document: (text: string) => text }
}

function vector(value: unknown) {
  if (Array.isArray(value)) return Float32Array.from(value as number[])
  if (typeof value !== "string") return new Float32Array(0)
  // Little-endian floats, copied so they sit on a four-byte boundary.
  const bytes = Buffer.from(value, "base64")
  return new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
}

async function post(fetcher: typeof fetch, endpoint: Endpoint, route: string, body: Record<string, unknown>) {
  const response = await fetcher(`${endpoint.url}${route}`, {
    method: "POST",
    headers: { ...endpoint.headers, "content-type": "application/json" },
    body: JSON.stringify({ model: endpoint.model, ...body }),
    signal: AbortSignal.timeout(300_000),
  }).catch((cause: unknown) => {
    throw new Error(`The search model could not be reached: ${cause instanceof Error ? cause.message : String(cause)}`)
  })
  if (response.ok) return (await response.json()) as Record<string, unknown>
  const detail = (await response.text().catch(() => "")).slice(0, 300)
  throw new Error(`The search model answered ${response.status}: ${detail}`)
}

/** PDFs, Word files and the like, through the converter that comes with the MLX engine, else the Mac's own. */
function converter(home: Home): Converter {
  const markitdown = path.join(home.tools, "omlx", "bin", "markitdown")
  return async (file) => {
    const command = existsSync(markitdown)
      ? [...environmentCommand(markitdown), file]
      : /\.(docx?|rtf|odt)$/i.test(file)
        ? ["/usr/bin/textutil", "-convert", "txt", "-stdout", file]
        : undefined
    if (!command) throw new Error("No converter for this kind of file is installed.")
    const child = Bun.spawn(command, {
      stdout: "pipe",
      stderr: "ignore",
      env: { ...process.env, HF_HUB_OFFLINE: "1" },
      timeout: 120_000,
    })
    const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
    if (code !== 0) throw new Error("It could not be converted to text.")
    return text
  }
}

async function output(command: string[]) {
  const child = Bun.spawn(command, { stdout: "pipe", stderr: "ignore" })
  const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
  if (code !== 0) invalid("That archive could not be opened.")
  return text
}

/** The conversations in an export: the archive as it was sent, the folder it unpacks to, or the JSON file. */
async function readExport(target: string): Promise<unknown> {
  const info = await stat(target).catch(() => undefined)
  if (!info) invalid("There is nothing at that path.")
  if (info.isDirectory()) return readExport(path.join(target, "conversations.json"))
  const parse = (text: string): unknown =>
    Promise.resolve(text)
      .then(JSON.parse)
      .catch(() => invalid("That file is not valid JSON."))
  if (!/\.zip$/i.test(target)) return parse(await Bun.file(target).text())
  const names = (await output(["/usr/bin/unzip", "-Z1", target]))
    .split("\n")
    .filter((name) => /(^|\/)conversations[-_\d]*\.json$/.test(name))
  if (names.length === 0) invalid("There is no conversations.json in that archive.")
  const parts: unknown[] = []
  for (const name of names) parts.push(await parse(await output(["/usr/bin/unzip", "-p", target, name])))
  return parts.flat()
}

const tilde = (file: string) => (file.startsWith(os.homedir()) ? `~${file.slice(os.homedir().length)}` : file)
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "")

/** A search result as an agent reads it: numbered passages, each with the file and lines it came from. */
export function describeHits(query: string, hits: readonly Hit[]) {
  if (hits.length === 0)
    return `Nothing in the user's folders or past conversations matches "${query}". Say so; do not guess what they contain.`
  const passages = hits.map((hit, index) => {
    const where = `${tilde(hit.document.path)}, lines ${hit.start}-${hit.end}`
    const title = hit.document.title === path.basename(hit.document.path) ? "" : ` "${hit.document.title}"`
    return `[${index + 1}]${title} (${where}; from ${hit.source.name})\n${hit.text}`
  })
  return [
    `${hits.length === 1 ? "1 passage" : `${hits.length} passages`} from the user's own files for "${query}". Answer from what is below, cite by number like [1], and name the file. If it does not answer the question, say so.`,
    ...passages,
  ].join("\n\n")
}

export function createKnowledgeRoutes(options: KnowledgeOptions) {
  const now = options.now ?? Date.now
  const fetcher = options.fetch ?? fetch
  const memories = options.db.records<Memory>("memory")
  const chosen: { embedder?: Embedder; reranker?: Reranker; names: KnowledgeInfo["models"] } = { names: {} }

  const knowledge = createKnowledge({
    file: path.join(options.home.db, "knowledge.db"),
    embedder: () => (options.embedder ? options.embedder() : chosen.embedder),
    reranker: () => (options.reranker ? options.reranker() : chosen.reranker),
    convert: options.convert ?? converter(options.home),
    onChange: () => announce(),
    now,
  })

  // Reading a big folder reports after every file; the app hears of it a few times a second at most.
  const pace: { last: number; timer?: ReturnType<typeof setTimeout> } = { last: 0 }
  function announce() {
    const wait = 250 - (now() - pace.last)
    clearTimeout(pace.timer)
    if (wait > 0) {
      pace.timer = setTimeout(announce, wait)
      return
    }
    pace.last = now()
    options.emit({ type: "knowledge.updated" })
  }

  /** Picks the installed search models. Call when the set of installed models changes. */
  async function refresh() {
    const usable = (await options.models()).filter((model) => model.engine !== "none")
    const embedding = usable.find((model) => model.role === "embedding")
    const ranking = usable.find((model) => model.role === "reranker")
    chosen.names = {
      ...(embedding ? { embedder: { id: embedding.id, name: embedding.name } } : {}),
      ...(ranking ? { reranker: { id: ranking.id, name: ranking.name } } : {}),
    }
    const words = embedding && wording(embedding.repo)
    chosen.embedder =
      embedding && words
        ? {
            id: embedding.id,
            async embed(texts, kind, titles) {
              const endpoint = await options.side(embedding.id)
              const body = await post(fetcher, endpoint, "/embeddings", {
                input: texts.map((item, index) =>
                  kind === "query" ? words.query(item) : words.document(item, titles?.[index]),
                ),
                encoding_format: "base64",
              })
              const data = Array.isArray(body.data) ? (body.data as { index?: number; embedding?: unknown }[]) : []
              return data.toSorted((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((item) => vector(item.embedding))
            },
          }
        : undefined
    chosen.reranker = ranking
      ? async (query, texts) => {
          const endpoint = await options.side(ranking.id)
          const body = await post(fetcher, endpoint, "/rerank", { query, documents: texts })
          const results = Array.isArray(body.results)
            ? (body.results as { index?: number; relevance_score?: number }[])
            : []
          const scores = texts.map(() => 0)
          results.forEach((result) => {
            if (typeof result.index === "number") scores[result.index] = result.relevance_score ?? 0
          })
          return scores
        }
      : undefined
    announce()
  }

  const kept = () =>
    memories
      .list()
      .filter((memory) => memory.status === "kept")
      .toSorted((a, b) => b.created - a.created)

  function info(): KnowledgeInfo {
    return {
      sources: knowledge.sources(),
      progress: knowledge.progress(),
      waiting: knowledge.waiting(),
      models: chosen.names,
      memories: memories.list().toSorted((a, b) => b.created - a.created),
    }
  }

  const fail = (cause: unknown): never => {
    if (cause instanceof HttpError) throw cause
    if (cause instanceof KnowledgeError)
      throw new HttpError(cause.code === "not_found" ? 404 : 409, cause.message, cause.code)
    throw cause
  }

  /** Starts reading a source; the answer does not wait for it to finish. */
  function start(id: string) {
    void Promise.resolve()
      .then(() => knowledge.sync(id))
      .catch(() => undefined)
  }

  async function search(input: {
    query?: string
    limit?: number
    sources?: readonly string[]
  }): Promise<KnowledgeSearch> {
    const query = text(input.query)
    if (!query) invalid("Give the words to search for.")
    const began = now()
    const hits = await knowledge
      .search(query, { limit: input.limit, sources: input.sources, floor: RERANK_FLOOR })
      .catch(fail)
    // Folders read a while ago are read again now, while the model is in memory, so the next search is current.
    if (options.embedder || chosen.embedder)
      knowledge
        .sources()
        .filter((source) => source.status === "ready" && (source.synced ?? 0) < now() - 3_600_000)
        .filter((source) => !knowledge.waiting().includes(source.id))
        .forEach((source) => start(source.id))
    return { query, hits, ms: now() - began, reranked: !!(options.reranker?.() ?? chosen.reranker) && hits.length > 1 }
  }

  async function importExport(target: string) {
    const parsed = await Promise.resolve(readExport(target))
      .then(parseExport)
      .catch((cause: unknown) => {
        if (cause instanceof HttpError) throw cause
        throw new HttpError(400, cause instanceof Error ? cause.message : String(cause), "invalid")
      })
    const folder = path.join(options.home.files, "imports", parsed.from)
    const source = await knowledge.importConversations(parsed, folder)
    if (options.embedder?.() ?? chosen.embedder) start(source.id)
    return { source, from: parsed.from, conversations: parsed.conversations.length, folder }
  }

  function suggest(wording: string, status: Memory["status"]) {
    const value = wording.replace(/\s+/g, " ").trim().slice(0, 400)
    if (!value) invalid("Give the sentence to remember.")
    const same = memories.list().find((memory) => memory.text.toLowerCase() === value.toLowerCase())
    if (same) return same
    const memory: Memory = { id: randomUUID(), text: value, created: now(), status }
    memories.put(memory.id, memory)
    announce()
    return memory
  }

  const router = options.router
  router.get("/knowledge", info)
  router.post("/knowledge/sources", async ({ body }) => {
    const input = await body<{ path?: string; name?: string }>()
    if (!text(input.path)) invalid("Choose a folder.")
    const folder = await options.inside(text(input.path))
    if (!(await stat(folder).catch(() => undefined))?.isDirectory()) invalid("That is not a folder.")
    const source = knowledge.add({ path: folder, name: text(input.name) || undefined })
    if (options.embedder?.() ?? chosen.embedder) start(source.id)
    void options.changed?.()
    return info()
  })
  router.post("/knowledge/sources/:id/sync", ({ params }) => {
    if (!knowledge.source(params.id)) notFound("That source")
    if (!(options.embedder?.() ?? chosen.embedder))
      throw new HttpError(409, "Install the search model in Models first.", "no_model")
    start(params.id)
    return info()
  })
  router.get("/knowledge/sources/:id/skipped", ({ params }) => knowledge.skipped(params.id))
  router.delete("/knowledge/sources/:id", ({ params }) => {
    knowledge.remove(params.id)
    void options.changed?.()
    return info()
  })
  router.post("/knowledge/stop", () => {
    knowledge.stop()
    return info()
  })
  router.post("/knowledge/search", async ({ body }) => search(await body()))
  router.post("/knowledge/import", async ({ body }) => {
    const input = await body<{ path?: string }>()
    if (!text(input.path)) invalid("Give the path of the export.")
    const result = await importExport(await options.inside(text(input.path)))
    void options.changed?.()
    return result
  })
  // The same, for a file chosen in the browser: its bytes are the request body.
  router.post("/knowledge/import/upload", async ({ request, url }) => {
    const name = path.basename(url.searchParams.get("name") ?? "conversations.json")
    const folder = path.join(options.home.state, "uploads")
    await mkdir(folder, { recursive: true })
    const file = path.join(folder, `${randomUUID()}${/\.zip$/i.test(name) ? ".zip" : ".json"}`)
    await Bun.write(file, new Response(request.body))
    const result = await importExport(file).finally(() => unlink(file).catch(() => undefined))
    void options.changed?.()
    return result
  })
  router.post("/knowledge/memories", async ({ body }) => {
    const input = await body<{ text?: string }>()
    suggest(text(input.text), "kept")
    void options.changed?.()
    return info()
  })
  router.put("/knowledge/memories/:id", async ({ params, body }) => {
    const memory = memories.get(params.id)
    if (!memory) notFound("That memory")
    const input = await body<{ text?: string; status?: string }>()
    const status = input.status === "kept" || input.status === "suggested" ? input.status : memory.status
    const value = text(input.text).replace(/\s+/g, " ").slice(0, 400) || memory.text
    memories.put(memory.id, { ...memory, text: value, status })
    announce()
    void options.changed?.()
    return info()
  })
  router.delete("/knowledge/memories/:id", ({ params }) => {
    memories.remove(params.id)
    announce()
    void options.changed?.()
    return info()
  })

  const tools: HubTool[] = [
    {
      name: "knowledge",
      description:
        "Search the user's own notes, documents and past conversations (the folders they added in Knowledge). Returns the passages that match, with the file each came from. Use it for questions about their own things.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "What to look for, as a question or a few words." },
          limit: { type: "number", description: "How many passages, 1 to 10. Default 5." },
        },
        required: ["query"],
      },
      async run(args) {
        if (knowledge.sources().length === 0)
          return "The user has not added any folders or conversations to Knowledge yet. Tell them they can add some in the Knowledge pane."
        const limit = Math.max(1, Math.min(10, typeof args.limit === "number" ? Math.round(args.limit) : 5))
        const found = await search({ query: text(args.query), limit })
        return describeHits(found.query, found.hits)
      },
    },
    {
      name: "remember",
      description:
        "Suggest one lasting fact about the user or how they like things done, as one short sentence. The user is asked whether to keep it; kept facts are given to you in every conversation.",
      parameters: {
        type: "object",
        properties: { text: { type: "string", description: 'One sentence, such as "The user is vegetarian."' } },
        required: ["text"],
      },
      run(args) {
        const memory = suggest(text(args.text), "suggested")
        return memory.status === "kept"
          ? "That is already remembered."
          : "Suggested. The user decides whether to keep it; carry on with the conversation."
      },
    },
  ]

  return {
    knowledge,
    refresh,
    info,
    search,
    tools,
    /** What agents are told about the user in every conversation: the kept memories, newest first, kept short. */
    memories() {
      const lines: string[] = []
      const budget = { left: 2000 }
      kept().forEach((memory) => {
        if (budget.left < memory.text.length) return
        budget.left -= memory.text.length
        lines.push(memory.text)
      })
      return lines
    },
    hasSources: () => knowledge.sources().length > 0,
    close() {
      clearTimeout(pace.timer)
      knowledge.close()
    },
  }
}
