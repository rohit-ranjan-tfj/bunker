// Where passages are kept: one SQLite file with the sources, their documents, every passage with its vector,
// and a full-text index over the passages.

import { Database } from "bun:sqlite"
import type { Chunk, Hit, Source } from "./types"
import type { Matrix } from "./search"

const migrations = [
  `create table sources (id text primary key, value text not null)`,
  `create table documents (
     id integer primary key,
     source text not null,
     path text not null,
     title text not null,
     modified integer not null,
     bytes integer not null,
     chunks integer not null,
     unique (source, path)
   )`,
  `create table chunks (
     id integer primary key,
     document integer not null,
     source text not null,
     ordinal integer not null,
     text text not null,
     start integer not null,
     end integer not null,
     heading text,
     vector blob not null
   )`,
  `create index chunks_document on chunks (document)`,
  `create index chunks_source on chunks (source)`,
  `create virtual table chunks_fts using fts5 (text, content='chunks', content_rowid='id', tokenize='porter unicode61')`,
  `create trigger chunks_added after insert on chunks begin
     insert into chunks_fts (rowid, text) values (new.id, new.text);
   end`,
  `create trigger chunks_removed after delete on chunks begin
     insert into chunks_fts (chunks_fts, rowid, text) values ('delete', old.id, old.text);
   end`,
  `create table skipped (source text not null, path text not null, reason text not null)`,
]

export type StoredDocument = {
  readonly id: number
  readonly path: string
  readonly modified: number
  readonly bytes: number
}

type Row = {
  id: number
  text: string
  start: number
  end: number
  heading: string | null
  path: string
  title: string
  modified: number
  source: string
}

export type Store = ReturnType<typeof createStore>

export function createStore(file: string) {
  const sqlite = new Database(file, { create: true })
  sqlite.exec("pragma journal_mode = wal; pragma synchronous = normal;")
  const version = (sqlite.query("pragma user_version").get() as { user_version: number }).user_version
  migrations.slice(version).forEach((statement, index) => {
    sqlite.transaction(() => {
      sqlite.exec(statement)
      sqlite.exec(`pragma user_version = ${version + index + 1}`)
    })()
  })

  // Vectors of a source, read once and kept until the source changes.
  const matrices = new Map<string, Matrix>()

  const listSources = sqlite.query<{ value: string }, []>("select value from sources")
  const putSource = sqlite.query(
    "insert into sources (id, value) values (?, ?) on conflict (id) do update set value = excluded.value",
  )
  const insertDocument = sqlite.query<{ id: number }, [string, string, string, number, number, number]>(
    "insert into documents (source, path, title, modified, bytes, chunks) values (?, ?, ?, ?, ?, ?) returning id",
  )
  const insertChunk = sqlite.query(
    "insert into chunks (document, source, ordinal, text, start, end, heading, vector) values (?, ?, ?, ?, ?, ?, ?, ?)",
  )
  const findDocument = sqlite.query<{ id: number }, [string, string]>(
    "select id from documents where source = ? and path = ?",
  )

  function dropDocument(id: number) {
    sqlite.query("delete from chunks where document = ?").run(id)
    sqlite.query("delete from documents where id = ?").run(id)
  }

  const marks = (count: number) => Array.from({ length: count }, () => "?").join(", ")

  return {
    sources(): Source[] {
      return listSources.all().map((row) => JSON.parse(row.value) as Source)
    },
    source(id: string) {
      return this.sources().find((source) => source.id === id)
    },
    putSource(source: Source) {
      putSource.run(source.id, JSON.stringify(source))
    },
    removeSource(id: string) {
      sqlite.transaction(() => {
        sqlite.query("delete from chunks where source = ?").run(id)
        sqlite.query("delete from documents where source = ?").run(id)
        sqlite.query("delete from skipped where source = ?").run(id)
        sqlite.query("delete from sources where id = ?").run(id)
      })()
      matrices.delete(id)
    },
    /** Empties a source but keeps it listed, for indexing it again from nothing. */
    clearSource(id: string) {
      sqlite.transaction(() => {
        sqlite.query("delete from chunks where source = ?").run(id)
        sqlite.query("delete from documents where source = ?").run(id)
        sqlite.query("delete from skipped where source = ?").run(id)
      })()
      matrices.delete(id)
    },
    documents(source: string): StoredDocument[] {
      return sqlite
        .query<StoredDocument, [string]>("select id, path, modified, bytes from documents where source = ?")
        .all(source)
    },
    /** Stores a document's passages in place of whatever was stored for that file before. */
    putDocument(input: {
      source: string
      path: string
      title: string
      modified: number
      bytes: number
      chunks: readonly Chunk[]
      vectors: readonly Float32Array[]
    }) {
      sqlite.transaction(() => {
        const old = findDocument.get(input.source, input.path)
        if (old) dropDocument(old.id)
        const row = insertDocument.get(
          input.source,
          input.path,
          input.title,
          input.modified,
          input.bytes,
          input.chunks.length,
        )
        if (!row) throw new Error("The document could not be stored.")
        input.chunks.forEach((chunk, index) => {
          const vector = input.vectors[index]
          insertChunk.run(
            row.id,
            input.source,
            index,
            chunk.text,
            chunk.start,
            chunk.end,
            chunk.heading ?? null,
            new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength),
          )
        })
      })()
      matrices.delete(input.source)
    },
    removeDocument(source: string, id: number) {
      sqlite.transaction(() => dropDocument(id))()
      matrices.delete(source)
    },
    counts(source: string) {
      const documents = sqlite
        .query<{ n: number }, [string]>("select count(*) as n from documents where source = ?")
        .get(source)
      const chunks = sqlite
        .query<{ n: number }, [string]>("select count(*) as n from chunks where source = ?")
        .get(source)
      return { documents: documents?.n ?? 0, chunks: chunks?.n ?? 0 }
    },
    setSkipped(source: string, items: readonly { path: string; reason: string }[]) {
      sqlite.transaction(() => {
        sqlite.query("delete from skipped where source = ?").run(source)
        const insert = sqlite.query("insert into skipped (source, path, reason) values (?, ?, ?)")
        items.forEach((item) => insert.run(source, item.path, item.reason))
      })()
    },
    skipped(source: string) {
      return sqlite
        .query<
          { path: string; reason: string },
          [string]
        >("select path, reason from skipped where source = ? limit 200")
        .all(source)
    },
    /** Every vector of a source, as one block. */
    matrix(source: string): Matrix {
      const cached = matrices.get(source)
      if (cached) return cached
      const rows = sqlite
        .query<{ id: number; vector: Uint8Array }, [string]>("select id, vector from chunks where source = ?")
        .all(source)
      const dims = rows[0] ? rows[0].vector.byteLength / 4 : 0
      const usable = rows.filter((row) => row.vector.byteLength === dims * 4)
      const data = new Float32Array(usable.length * dims)
      usable.forEach((row, index) => {
        // The stored bytes may not sit on a four-byte boundary, so they are copied rather than viewed.
        data.set(new Float32Array(row.vector.slice().buffer), index * dims)
      })
      const matrix = { ids: Int32Array.from(usable.map((row) => row.id)), data, dims }
      matrices.set(source, matrix)
      return matrix
    },
    /** Passages whose words match, best first. */
    keyword(query: string, sources: readonly string[], limit: number): number[] {
      if (!query || sources.length === 0) return []
      return sqlite
        .query<{ id: number }, (string | number)[]>(
          `select chunks.id as id from chunks_fts join chunks on chunks.id = chunks_fts.rowid
           where chunks_fts match ? and chunks.source in (${marks(sources.length)})
           order by bm25(chunks_fts) limit ?`,
        )
        .all(query, ...sources, limit)
        .map((row) => row.id)
    },
    /** The passages with these ids, with where each came from. Order is not kept. */
    passages(ids: readonly number[]): Omit<Hit, "score">[] {
      if (ids.length === 0) return []
      const names = new Map(this.sources().map((source) => [source.id, source]))
      return sqlite
        .query<Row, number[]>(
          `select chunks.id as id, chunks.text as text, chunks.start as start, chunks.end as end,
                  chunks.heading as heading, documents.path as path, documents.title as title,
                  documents.modified as modified, chunks.source as source
           from chunks join documents on documents.id = chunks.document
           where chunks.id in (${marks(ids.length)})`,
        )
        .all(...ids)
        .map((row) => ({
          id: row.id,
          text: row.text,
          start: row.start,
          end: row.end,
          ...(row.heading ? { heading: row.heading } : {}),
          document: { path: row.path, title: row.title, modified: row.modified },
          source: {
            id: row.source,
            name: names.get(row.source)?.name ?? "",
            kind: names.get(row.source)?.kind ?? "folder",
          },
        }))
    },
    close: () => sqlite.close(),
  }
}
