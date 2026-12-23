// The knowledge layer: folders and imported conversations, kept as searchable passages.
//
// A source is read file by file. Each file's text is cut into passages, each passage gets a vector from the
// embedding model, and both go into the store. Reading again only touches files that changed. A search asks two
// ways at once (by meaning, with vectors; by words, with the full-text index), joins the two lists, and lets a
// reranking model, when there is one, put the best few in order.

import { randomUUID } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { chunkText } from "./chunk"
import { extract, walk } from "./extract"
import { conversationMarkdown, fileName, type Export } from "./imports"
import { fuse, keywordQuery, nearest, normalize } from "./search"
import { createStore } from "./store"
import type { Converter, Embedder, Hit, Progress, Reranker, Source, SourceKind } from "./types"

/** Passages sent to the embedding model in one request. */
const BATCH = 16
/** How many candidates each way of searching contributes, and how many the reranker reads. */
const CANDIDATES = 40
const RERANKED = 16

export type KnowledgeOptions = {
  /** The SQLite file. */
  readonly file: string
  /** The embedding model, or nothing when none is installed. Read at every use, so installing one takes effect. */
  readonly embedder: () => Embedder | undefined
  readonly reranker?: () => Reranker | undefined
  readonly convert?: Converter
  readonly onChange?: (progress?: Progress) => void
  readonly now?: () => number
}

export class KnowledgeError extends Error {
  constructor(
    message: string,
    readonly code: "no_model" | "not_found" | "invalid" | "busy",
  ) {
    super(message)
  }
}

export function createKnowledge(options: KnowledgeOptions) {
  const now = options.now ?? Date.now
  const store = createStore(options.file)
  const state: { queue: Promise<unknown>; stop?: AbortController; progress?: Progress; waiting: Set<string> } = {
    queue: Promise.resolve(),
    waiting: new Set(),
  }

  // A sync cut short by a restart is not still running.
  store
    .sources()
    .filter((source) => source.status === "indexing")
    .forEach((source) => store.putSource({ ...source, status: source.synced ? "ready" : "new" }))

  const changed = (progress?: Progress) => {
    state.progress = progress
    options.onChange?.(progress)
  }

  function need() {
    const embedder = options.embedder()
    if (!embedder) throw new KnowledgeError("Install the search model in Models first.", "no_model")
    return embedder
  }

  function save(source: Source, patch: Partial<Source>) {
    const next = { ...source, ...patch, ...store.counts(source.id) }
    store.putSource(next)
    return next
  }

  async function embedAll(embedder: Embedder, texts: readonly string[], title: string, signal: AbortSignal) {
    const vectors: Float32Array[] = []
    for (let index = 0; index < texts.length; index += BATCH) {
      if (signal.aborted) throw new Error("stopped")
      const batch = texts.slice(index, index + BATCH)
      const made = await embedder.embed(
        batch,
        "document",
        batch.map(() => title),
      )
      if (made.length !== batch.length) throw new Error("The search model returned the wrong number of vectors.")
      made.forEach((vector) => vectors.push(normalize(vector)))
    }
    return vectors
  }

  async function run(id: string, signal: AbortSignal) {
    const embedder = need()
    const first = store.source(id)
    if (!first) return
    // Vectors from another model cannot be searched with this one: start that source again.
    if (first.embedder && first.embedder !== embedder.id) store.clearSource(id)
    const source = save(first, { status: "indexing", error: undefined, embedder: embedder.id })
    changed({ source: id, done: 0, total: 0 })
    const found = await walk(source.path, { signal })
    const known = new Map(store.documents(id).map((document) => [document.path, document]))
    const present = new Set(found.files.map((file) => file.path))
    Array.from(known.values())
      .filter((document) => !present.has(document.path))
      .forEach((document) => store.removeDocument(id, document.id))
    const skipped: { path: string; reason: string }[] = []
    const todo = found.files.filter((file) => {
      const old = known.get(file.path)
      return !old || old.modified !== file.modified || old.bytes !== file.bytes
    })
    const counter = { done: 0 }
    for (const file of todo) {
      if (signal.aborted) break
      changed({ source: id, done: counter.done, total: todo.length, current: file.path })
      const outcome = await extract(file, { convert: options.convert })
        .then(async (read) => {
          const chunks = chunkText(read.text)
          if (chunks.length === 0) throw new Error("It is empty.")
          const vectors = await embedAll(
            embedder,
            chunks.map((chunk) => (chunk.heading ? `${chunk.heading}\n\n${chunk.text}` : chunk.text)),
            read.title,
            signal,
          )
          store.putDocument({
            source: id,
            path: file.path,
            title: read.title,
            modified: file.modified,
            bytes: file.bytes,
            chunks,
            vectors,
          })
          return undefined
        })
        .catch((cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause))))
      counter.done += 1
      if (!outcome || signal.aborted) continue
      // The model being unreachable is not this file's fault: stop, and say so once.
      if (/fetch|connect|ECONNREFUSED|search model|not installed|engine/i.test(outcome.message)) {
        save(source, { status: "failed", error: outcome.message })
        return changed()
      }
      skipped.push({ path: file.path, reason: outcome.message })
    }
    store.setSkipped(id, skipped)
    const current = store.source(id)
    if (!current) return changed()
    save(current, {
      status: signal.aborted && !current.synced ? "new" : "ready",
      ...(signal.aborted ? {} : { synced: now() }),
      skipped: skipped.length + found.leftOut,
      error: undefined,
    })
    changed()
  }

  /** Reads a source again, after whatever is already being read. Resolves when it is done. */
  function sync(id: string) {
    if (!store.source(id)) throw new KnowledgeError("That source is not in the list.", "not_found")
    need()
    state.waiting.add(id)
    const work = state.queue.then(async () => {
      state.waiting.delete(id)
      const stop = new AbortController()
      state.stop = stop
      await run(id, stop.signal).catch((cause: unknown) => {
        const source = store.source(id)
        if (source) save(source, { status: "failed", error: cause instanceof Error ? cause.message : String(cause) })
        changed()
      })
      state.stop = undefined
    })
    state.queue = work
    return work
  }

  function add(input: { path: string; name?: string; kind?: SourceKind }) {
    const folder = path.resolve(input.path)
    const existing = store.sources().find((source) => source.path === folder)
    if (existing) return existing
    const source: Source = {
      id: randomUUID(),
      kind: input.kind ?? "folder",
      name: (input.name ?? path.basename(folder)).trim() || folder,
      path: folder,
      added: now(),
      status: "new",
      documents: 0,
      chunks: 0,
      skipped: 0,
    }
    store.putSource(source)
    changed()
    return source
  }

  /** Writes each conversation of an export as a Markdown file under `folder` and lists that folder as a source. */
  async function importConversations(parsed: Export, folder: string) {
    await mkdir(folder, { recursive: true })
    await Promise.all(
      parsed.conversations.map((conversation) =>
        writeFile(path.join(folder, fileName(conversation)), conversationMarkdown(conversation, parsed.from)),
      ),
    )
    const name = parsed.from === "chatgpt" ? "ChatGPT conversations" : "Claude conversations"
    return add({ path: folder, name, kind: "conversations" })
  }

  async function search(
    question: string,
    input: { sources?: readonly string[]; limit?: number; floor?: number } = {},
  ): Promise<Hit[]> {
    const query = question.trim()
    if (!query) return []
    const embedder = need()
    const limit = Math.max(1, Math.min(20, input.limit ?? 6))
    const usable = store
      .sources()
      .filter((source) => source.chunks > 0 && source.embedder === embedder.id)
      .filter((source) => !input.sources?.length || input.sources.includes(source.id))
      .map((source) => source.id)
    if (usable.length === 0) return []
    const [vector] = await embedder.embed([query], "query")
    if (!vector) return []
    normalize(vector)
    const byMeaning = usable
      .flatMap((source) => nearest(store.matrix(source), vector, CANDIDATES))
      .toSorted((a, b) => b.score - a.score)
      .slice(0, CANDIDATES)
      .map((item) => item.id)
    const byWords = store.keyword(keywordQuery(query), usable, CANDIDATES)
    const fused = fuse([byMeaning, byWords])
    const top = fused.slice(0, Math.max(limit, RERANKED))
    const passages = new Map(store.passages(top.map((item) => item.id)).map((passage) => [passage.id, passage]))
    const ordered = top.flatMap((item): Hit[] => {
      const passage = passages.get(item.id)
      return passage ? [{ ...passage, score: item.score }] : []
    })
    const rerank = options.reranker?.()
    if (!rerank || ordered.length < 2) return ordered.slice(0, limit)
    const scores = await rerank(
      query,
      ordered.map((hit) => hit.text),
    ).catch(() => undefined)
    // A reranker that fails or answers short leaves the joined order as it was.
    if (!scores || scores.length !== ordered.length) return ordered.slice(0, limit)
    return ordered
      .map((hit, index) => ({ ...hit, score: scores[index] }))
      .filter((hit) => hit.score >= (input.floor ?? -Infinity))
      .toSorted((a, b) => b.score - a.score)
      .slice(0, limit)
  }

  return {
    add,
    sync,
    search,
    importConversations,
    sources: () => store.sources().toSorted((a, b) => a.added - b.added),
    source: (id: string) => store.source(id),
    skipped: (id: string) => store.skipped(id),
    remove(id: string) {
      if (state.progress?.source === id) state.stop?.abort()
      store.removeSource(id)
      changed()
    },
    /** Stops the read in progress; what was read so far is kept. */
    stop() {
      state.stop?.abort()
    },
    progress: () => state.progress,
    waiting: () => Array.from(state.waiting),
    /** Resolves when nothing is being read. */
    idle: () => state.queue.then(() => undefined),
    close() {
      state.stop?.abort()
      store.close()
    },
  }
}

export type Knowledge = ReturnType<typeof createKnowledge>
