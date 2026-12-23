// The offline reference library: ZIM files (the format of Kiwix's offline Wikipedia and similar collections)
// that the user puts in Bunker's `reference` folder. Bunker indexes the titles once, then looks articles up
// with no network at all. Agents reach it through `bunker_reference`.
//
// Bunker does not download these files itself. They are large (English Wikipedia without pictures is about
// 50 GB), come from outside the model library, and a browser downloads them just as well.

import { Database } from "bun:sqlite"
import { readdir, stat } from "node:fs/promises"
import path from "node:path"
import { htmlText, openZim, type Zim } from "@bunker/knowledge"
import type { HubEvent, ReferenceArticle, ReferenceFile, ReferenceHit, ReferenceInfo } from "./api"
import type { Home } from "./home"
import { invalid, notFound, type createRouter } from "./router"
import type { HubTool } from "./tools/server"

/** Characters of an article handed to an agent at a time: about 1,200 tokens. */
export const PART = 5000

/** The words of a question as a title search: every word must be there, the last may be a beginning. */
export function titleQuery(question: string) {
  const words = question.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
  return words
    .slice(0, 12)
    .map((word, index) => (index === words.length - 1 ? `"${word}"*` : `"${word}"`))
    .join(" ")
}

/** What a page says, without the furniture of a wiki page. */
export function articleText(html: string) {
  const body = html
    .replace(/<head\b[\s\S]*?<\/head>/i, " ")
    .replace(/<(table|figure|sup|nav|footer|header)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(
      /<(div|span|ul|ol|section)\b[^>]*class="[^"]*(reflist|references|navbox|infobox|mw-editsection|noprint|thumb)[^"]*"[\s\S]*?<\/\1>/gi,
      " ",
    )
  return htmlText(body)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

type Row = {
  name: string
  bytes: number
  modified: number
  title: string | null
  language: string | null
  date: string | null
  articles: number
  status: ReferenceFile["status"]
  error: string | null
}

export function createReference(options: {
  readonly home: Home
  readonly router: ReturnType<typeof createRouter>
  readonly emit: (event: HubEvent) => void
  /** Called when the library gains or loses its first usable file, so agents learn of the tool. */
  readonly changed?: () => Promise<void> | void
  /** Titles written per step while indexing. */
  readonly batch?: number
}) {
  const folder = options.home.reference
  const sqlite = new Database(path.join(options.home.db, "reference.db"), { create: true })
  sqlite.exec(`
    pragma journal_mode = wal;
    create table if not exists files (
      name text primary key, bytes integer not null, modified integer not null, title text, language text,
      date text, articles integer not null default 0, status text not null, error text
    );
    create virtual table if not exists titles using fts5(title, file unindexed, path unindexed, prefix = '2 3 4');
  `)
  const open = new Map<string, Promise<Zim>>()
  const running = new Map<string, Promise<void>>()
  const rows = () => sqlite.query<Row, []>("select * from files order by name").all()
  const ready = () => rows().some((row) => row.status === "ready")

  const describe = (row: Row): ReferenceFile => ({
    name: row.name,
    bytes: row.bytes,
    title: row.title ?? row.name.replace(/\.zim$/i, ""),
    language: row.language ?? undefined,
    date: row.date ?? undefined,
    articles: row.articles,
    status: row.status,
    error: row.error ?? undefined,
  })
  const info = (): ReferenceInfo => ({ folder, files: rows().map(describe) })
  const announce = () => options.emit({ type: "reference.updated" })

  function zim(name: string) {
    const existing = open.get(name)
    if (existing) return existing
    const opened = openZim(path.join(folder, name))
    open.set(name, opened)
    opened.catch(() => open.delete(name))
    return opened
  }

  async function forget(name: string) {
    const handle = open.get(name)
    open.delete(name)
    await handle?.then((file) => file.close()).catch(() => undefined)
    sqlite.query("delete from titles where file = ?").run(name)
    sqlite.query("delete from files where name = ?").run(name)
  }

  async function index(name: string, bytes: number, modified: number) {
    const before = ready()
    sqlite.query("delete from titles where file = ?").run(name)
    sqlite
      .query("insert or replace into files (name, bytes, modified, articles, status) values (?, ?, ?, 0, 'indexing')")
      .run(name, bytes, modified)
    announce()
    const file = await zim(name)
    const [title, language, date] = await Promise.all(["Title", "Language", "Date"].map((key) => file.metadata(key)))
    sqlite
      .query("update files set title = ?, language = ?, date = ? where name = ?")
      .run(title ?? null, language ?? null, date ?? null, name)
    const content = file.modern ? "C" : "A"
    const insert = sqlite.query("insert into titles (title, file, path) values (?, ?, ?)")
    const write = sqlite.transaction((batch: readonly { title: string; path: string }[]) =>
      batch.forEach((item) => insert.run(item.title, name, item.path)),
    )
    const size = options.batch ?? 5000
    const state = { pending: [] as { title: string; path: string }[], count: 0 }
    const flush = async () => {
      write(state.pending)
      state.count += state.pending.length
      state.pending = []
      sqlite.query("update files set articles = ? where name = ?").run(state.count, name)
      announce()
      // Let requests through between steps: indexing a whole encyclopedia takes minutes.
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    for await (const entry of file.walk()) {
      if (entry.namespace !== content) continue
      // Pages, and the other names that lead to them. Pictures, styles and scripts are not titles.
      const page = entry.mime === "text/html" || (entry.redirect !== undefined && !/\.[a-z0-9]{2,5}$/i.test(entry.path))
      if (!page) continue
      state.pending.push({ title: entry.title.replaceAll("_", " "), path: entry.path })
      if (state.pending.length >= size) await flush()
    }
    await flush()
    sqlite.query("update files set status = 'ready' where name = ?").run(name)
    announce()
    if (!before) await options.changed?.()
  }

  /** Looks at the folder: new and changed files are indexed in the background, vanished ones forgotten. */
  async function scan() {
    const before = ready()
    const names = (await readdir(folder).catch(() => [] as string[])).filter((name) => /\.zim$/i.test(name))
    const known = new Map(rows().map((row) => [row.name, row]))
    await Promise.all([...known.keys()].filter((name) => !names.includes(name)).map(forget))
    await Promise.all(
      names.map(async (name) => {
        const details = await stat(path.join(folder, name)).catch(() => undefined)
        if (!details?.isFile() || running.has(name)) return
        const row = known.get(name)
        const same = row && row.bytes === details.size && row.modified === Math.round(details.mtimeMs)
        if (same && row.status !== "indexing") return
        const work = index(name, details.size, Math.round(details.mtimeMs))
          .catch((cause: unknown) => {
            sqlite
              .query("update files set status = 'failed', error = ? where name = ?")
              .run(cause instanceof Error ? cause.message : String(cause), name)
            announce()
          })
          .finally(() => running.delete(name))
        running.set(name, work)
      }),
    )
    if (before && !ready()) await options.changed?.()
    announce()
    return info()
  }

  function search(question: string, most = 8): ReferenceHit[] {
    const query = titleQuery(question)
    if (!query) return []
    const exact = question.trim().toLowerCase()
    return sqlite
      .query<{ title: string; file: string; path: string }, [string, string, number]>(
        `select title, file, path from titles where titles match ?
         order by (lower(title) = ?) desc, bm25(titles), length(title) limit ?`,
      )
      .all(query, exact, most * 3)
      .filter(
        (hit, index, all) => all.findIndex((other) => other.file === hit.file && other.path === hit.path) === index,
      )
      .slice(0, most)
  }

  async function article(name: string, target: string): Promise<ReferenceArticle> {
    if (!rows().some((row) => row.name === name)) return notFound("That reference file is not in the library.")
    const file = await zim(name)
    const found = (await file.find(file.modern ? "C" : "A", target)) ?? (await file.find("A", target))
    const entry = found && (await file.resolve(found))
    if (!entry) return notFound("That article is not in the file.")
    const html = new TextDecoder().decode(await file.read(entry))
    return { file: name, path: entry.path, title: entry.title.replaceAll("_", " "), text: articleText(html) }
  }

  options.router.get("/reference", info)
  options.router.post("/reference/scan", scan)
  options.router.get("/reference/search", ({ url }) => ({ hits: search(url.searchParams.get("q") ?? "", 20) }))
  options.router.get("/reference/article", ({ url }) => {
    const file = url.searchParams.get("file")
    const target = url.searchParams.get("path")
    if (!file || !target) return invalid("Give the file and the path of the article.")
    return article(file, target)
  })

  const tool: HubTool = {
    name: "reference",
    description:
      "Look a topic up in the offline encyclopedia on this computer. Give the topic as a few words, like an article title. Returns the start of the best article and other matching titles. To read on, call again with the same topic and part 2, 3 and so on.",
    parameters: {
      type: "object",
      properties: {
        topic: {
          type: "string",
          description: "What to look up, as an article title: 'Photosynthesis', 'Battle of Hastings'.",
        },
        part: { type: "number", description: "Which part of the article to read. Starts at 1." },
      },
      required: ["topic"],
    },
    async run(args) {
      const topic = typeof args.topic === "string" ? args.topic.trim() : ""
      if (!topic) return { text: "Give the topic to look up.", failed: true }
      if (!ready()) return { text: "No reference library is installed on this computer.", failed: true }
      const hits = search(topic, 6)
      if (hits.length === 0)
        return {
          text: `Nothing in the reference library has a title like "${topic}". Try a shorter or more general title.`,
        }
      const found = await article(hits[0].file, hits[0].path)
      const part = Math.max(1, Math.round(Number(args.part) || 1))
      const parts = Math.max(1, Math.ceil(found.text.length / PART))
      if (part > parts)
        return { text: `"${found.title}" has ${parts} part(s). There is no part ${part}.`, failed: true }
      const others = hits.slice(1).map((hit) => hit.title)
      return {
        text: [
          `[${found.title}, part ${part} of ${parts}]`,
          found.text.slice((part - 1) * PART, part * PART),
          part < parts ? `[More: call again with part ${part + 1}.]` : "",
          others.length > 0 ? `Other titles: ${others.join("; ")}` : "",
        ]
          .filter(Boolean)
          .join("\n\n"),
      }
    },
  }

  return {
    tool,
    info,
    scan,
    search,
    article,
    ready,
    /** Resolves when the indexing now under way is done. */
    settled: () => Promise.all([...running.values()]).then(() => undefined),
    async close() {
      await Promise.all([...running.values()])
      await Promise.all([...open.values()].map((handle) => handle.then((file) => file.close()).catch(() => undefined)))
      sqlite.close()
    },
  }
}
