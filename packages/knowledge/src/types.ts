// Shared shapes for the knowledge layer: what is indexed, and what a search gives back.

export type SourceKind = "folder" | "conversations"

export type SourceStatus = "new" | "indexing" | "ready" | "failed"

export type Source = {
  readonly id: string
  readonly kind: SourceKind
  readonly name: string
  /** The folder that is read. For imported conversations, the folder their Markdown copies were written to. */
  readonly path: string
  readonly added: number
  /** When it was last read through to the end. */
  readonly synced?: number
  readonly status: SourceStatus
  readonly documents: number
  readonly chunks: number
  /** Files that could not be read, with the reason, newest sync only. */
  readonly skipped: number
  readonly error?: string
  /** The model whose vectors are stored. A source indexed with another model must be indexed again. */
  readonly embedder?: string
}

export type Progress = {
  readonly source: string
  readonly done: number
  readonly total: number
  /** The file being read. */
  readonly current?: string
}

export type Chunk = {
  readonly text: string
  /** First and last line in the document, counted from 1. */
  readonly start: number
  readonly end: number
  /** The nearest heading above it, when the document has headings. */
  readonly heading?: string
}

export type Hit = {
  readonly id: number
  readonly text: string
  readonly score: number
  readonly start: number
  readonly end: number
  readonly heading?: string
  readonly document: { readonly path: string; readonly title: string; readonly modified: number }
  readonly source: { readonly id: string; readonly name: string; readonly kind: SourceKind }
}

/** Turns text into vectors. Queries and documents are worded differently for most models, so it is told which. */
export type Embedder = {
  /** Names the model and the vector size, so stored vectors are never compared with another model's. */
  readonly id: string
  embed(
    texts: readonly string[],
    kind: "query" | "document",
    titles?: readonly (string | undefined)[],
  ): Promise<Float32Array[]>
}

/** Scores how well each text answers the query, higher is better. Same order as the texts. */
export type Reranker = (query: string, texts: readonly string[]) => Promise<number[]>

/** Turns a file that is not plain text (PDF, Word, slides) into text. Rejects when it cannot. */
export type Converter = (file: string) => Promise<string>
