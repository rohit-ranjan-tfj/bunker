// What a conversation made that is better looked at than read: pages, drawings, diagrams, formulas, documents and
// pictures. They are found in the replies themselves (fenced blocks) and in what the agent's tools wrote to disk.

import { parseFound } from "@bunker/hub/found"
import type { Message, Part } from "@bunker/compat/v1"
import { saysChart } from "./chart"

export type ArtifactKind = "page" | "drawing" | "diagram" | "chart" | "formula" | "document" | "picture" | "table"

export type Artifact = {
  /** Stays the same while the conversation grows. */
  readonly id: string
  readonly kind: ArtifactKind
  readonly title: string
  /** The extension to save it with. */
  readonly extension: string
  /** The text of it, when it was written in a reply. */
  readonly source?: string
  /** Where it is on disk, when a tool wrote it. */
  readonly file?: string
  /** Still being written. */
  readonly open: boolean
}

/** What the conversation itself shows where it was made, so the panel beside it need not open for it. */
export const shownInline: readonly ArtifactKind[] = ["diagram", "drawing", "chart", "formula", "picture"]

export const kindLabel: Record<ArtifactKind, string> = {
  page: "Page",
  drawing: "Drawing",
  diagram: "Diagram",
  chart: "Chart",
  formula: "Formulas",
  document: "Document",
  picture: "Picture",
  table: "Table",
}

type Block = { readonly lang: string; readonly code: string; readonly open: boolean }

/** The fenced blocks of a Markdown text, in order. The last one may still be open while a reply streams. */
export function fencedBlocks(text: string): Block[] {
  const blocks: Block[] = []
  const state: { fence?: string; lang: string; lines: string[] } = { lang: "", lines: [] }
  text.split("\n").forEach((line) => {
    if (state.fence === undefined) {
      const start = /^\s{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)/.exec(line)
      if (!start) return
      state.fence = start[1]
      state.lang = (start[2] ?? "").toLowerCase()
      state.lines = []
      return
    }
    const end = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(line)
    if (end && end[1][0] === state.fence[0] && end[1].length >= state.fence.length) {
      blocks.push({ lang: state.lang, code: state.lines.join("\n"), open: false })
      state.fence = undefined
      return
    }
    state.lines.push(line)
  })
  if (state.fence !== undefined) blocks.push({ lang: state.lang, code: state.lines.join("\n"), open: true })
  return blocks
}

const startsWith = (code: string, pattern: RegExp) => pattern.test(code.trimStart().slice(0, 200))

/** What a fenced block is, if it is something to look at. */
export function kindOf(lang: string, code: string): ArtifactKind | undefined {
  const svg = startsWith(code, /^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)?<svg[\s>]/i)
  if (lang === "svg") return "drawing"
  if (lang === "chart" || (lang === "mermaid" && saysChart(code))) return code.trim().length > 8 ? "chart" : undefined
  if (lang === "mermaid") return code.trim().length > 8 ? "diagram" : undefined
  if (lang === "latex" || lang === "tex" || lang === "katex" || lang === "math")
    return code.trim().length > 2 ? "formula" : undefined
  if (lang === "markdown" || lang === "md") return code.trim().length >= 200 ? "document" : undefined
  if (lang === "html" || lang === "htm" || lang === "xhtml" || lang === "xml" || lang === "") {
    if (svg) return "drawing"
    if (lang === "xml") return undefined
    const page = startsWith(code, /^(<!doctype html|<html[\s>])/i)
    if (lang === "" && !page) return undefined
    // A line or two of markup is an example to read, not a page to open.
    return page || code.trim().length >= 80 ? "page" : undefined
  }
  return undefined
}

const extensions: Record<ArtifactKind, string> = {
  page: "html",
  drawing: "svg",
  diagram: "mmd",
  chart: "json",
  formula: "tex",
  document: "md",
  picture: "png",
  table: "csv",
}

const diagramNames: readonly (readonly [RegExp, string])[] = [
  [/^(flowchart|graph)\b/i, "Flowchart"],
  [/^sequenceDiagram\b/i, "Sequence diagram"],
  [/^classDiagram\b/i, "Class diagram"],
  [/^stateDiagram/i, "State diagram"],
  [/^erDiagram\b/i, "Entity diagram"],
  [/^gantt\b/i, "Gantt chart"],
  [/^pie\b/i, "Pie chart"],
  [/^mindmap\b/i, "Mind map"],
  [/^timeline\b/i, "Timeline"],
  [/^journey\b/i, "Journey"],
  [/^gitGraph\b/i, "Git graph"],
]

const clean = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 60)

function titleOf(kind: ArtifactKind, code: string) {
  if (kind === "page" || kind === "drawing") {
    const title = /<title[^>]*>([^<]{1,120})<\/title>/i.exec(code)?.[1]
    const heading = kind === "page" ? /<h1[^>]*>([^<]{1,120})<\/h1>/i.exec(code)?.[1] : undefined
    return clean(title ?? heading ?? "")
  }
  if (kind === "document") return clean(/^#{1,3}\s+(.+)$/m.exec(code)?.[1] ?? "")
  if (kind === "chart") return clean(/"title"\s*:\s*"([^"]{1,120})"/.exec(code)?.[1] ?? "")
  if (kind === "diagram") {
    const first = code
      .trim()
      .split("\n")
      .find((line) => !line.trim().startsWith("%%") && !line.startsWith("---"))
    return diagramNames.find(([pattern]) => pattern.test((first ?? "").trim()))?.[1] ?? ""
  }
  return ""
}

const fileKinds: Record<string, ArtifactKind> = {
  html: "page",
  htm: "page",
  svg: "drawing",
  md: "document",
  markdown: "document",
  mmd: "diagram",
  png: "picture",
  jpg: "picture",
  jpeg: "picture",
  webp: "picture",
  gif: "picture",
  csv: "table",
  tsv: "table",
}

const baseName = (file: string) => file.slice(file.lastIndexOf("/") + 1)
const extensionOf = (file: string) => (/\.([a-z0-9]+)$/i.exec(file)?.[1] ?? "").toLowerCase()

function absolute(file: string, directory: string) {
  if (file.startsWith("/")) return file
  return `${directory.replace(/\/$/, "")}/${file.replace(/^\.\//, "")}`
}

function fromFile(file: string, directory: string): Artifact | undefined {
  const kind = fileKinds[extensionOf(file)]
  if (!kind) return undefined
  const full = absolute(file, directory)
  return { id: `file:${full}`, kind, title: baseName(full), extension: extensionOf(full), file: full, open: false }
}

/** Where the picture tool says it saved what it made. The folder's name may have spaces in it. */
export function madePicture(output: string) {
  return /saved as (\/.+?\.(?:png|jpe?g|webp))(?=[\s.]|$)/i.exec(output)?.[1]
}

/** Where the research tool says it kept its report. */
export const researchReport = (output: string) => /^Report: (\/.+\.md)$/m.exec(output)?.[1]

/** What a run of the analysis tool saved. The tool lists it, one full path to a line. */
export function savedFiles(output: string) {
  return Array.from(output.matchAll(/^- (\/.+?) \([\d,]+ (?:bytes|KB)\)$/gm), (match) => match[1])
}

/** The pictures among them: the charts, which the conversation shows under the step that made them. */
export const savedPictures = (output: string) =>
  savedFiles(output).filter((file) => /\.(png|jpe?g|webp|gif)$/i.test(file))

function fromTool(part: Extract<Part, { type: "tool" }>, directory: string): Artifact[] {
  if (part.state.status !== "completed") return []
  const input = part.state.input
  if (part.tool === "write" || part.tool === "edit") {
    const target = typeof input.filePath === "string" ? input.filePath : input.path
    const found = typeof target === "string" ? fromFile(target, directory) : undefined
    return found ? [found] : []
  }
  if (part.tool === "bunker_image_generate") {
    const saved = madePicture(part.state.output)
    if (!saved) return []
    const prompt = typeof input.prompt === "string" ? clean(input.prompt) : ""
    return [
      {
        id: `file:${saved}`,
        kind: "picture",
        title: prompt || baseName(saved),
        extension: "png",
        file: saved,
        open: false,
      },
    ]
  }
  if (part.tool === "bunker_image_search")
    return parseFound(part.state.output).map((picture) => ({
      id: `file:${picture.file}`,
      kind: "picture" as const,
      title: clean(picture.title) || baseName(picture.file),
      extension: extensionOf(picture.file) || "jpg",
      file: picture.file,
      open: false,
    }))
  if (part.tool === "bunker_research") {
    // The research tool says where it kept the report, on a line of its own.
    const report = researchReport(part.state.output)
    const shown = report ? fromFile(report, directory) : undefined
    return shown ? [{ ...shown, title: "Research report" }] : []
  }
  if (part.tool === "bunker_python") {
    // The analysis tool lists what a run saved, one full path to a line.
    return savedFiles(part.state.output).flatMap((file) => fromFile(file, directory) ?? [])
  }
  return []
}

/**
 * A table of text as rows of cells: the first `most` rows after the header. Quoted cells may hold the separator,
 * line breaks and doubled quotes. The separator is whichever of tab, semicolon and comma the first line uses most.
 */
export function parseTable(text: string, most = 200) {
  const end = text.indexOf("\n")
  const firstLine = end === -1 ? text : text.slice(0, end)
  const count = (mark: string) => firstLine.split(mark).length - 1
  const separator = ["\t", ";", ","].reduce((best, mark) => (count(mark) > count(best) ? mark : best), ",")
  const rows: string[][] = []
  const state = { row: [] as string[], cell: "", quoted: false }
  const endCell = () => {
    state.row.push(state.cell)
    state.cell = ""
  }
  const endRow = () => {
    endCell()
    if (state.row.length > 1 || state.row[0] !== "") rows.push(state.row)
    state.row = []
  }
  // One row more than asked for is read, to know whether there are more.
  for (let index = 0; index < text.length && rows.length < most + 2; index++) {
    const char = text[index]
    if (state.quoted) {
      const doubled = char === '"' && text[index + 1] === '"'
      if (doubled) index++
      if (char !== '"' || doubled) state.cell += char
      else state.quoted = false
      continue
    }
    if (char === '"' && state.cell === "") state.quoted = true
    else if (char === separator) endCell()
    else if (char === "\n") endRow()
    else if (char !== "\r") state.cell += char
  }
  if (rows.length < most + 2 && (state.cell !== "" || state.row.length > 0)) endRow()
  const [header = [], ...body] = rows
  return { header, rows: body.slice(0, most), more: body.length > most }
}

/** Everything in a conversation worth opening beside it, oldest first. A file written twice is listed once. */
export function findArtifacts(
  messages: readonly Message[],
  parts: Readonly<Record<string, readonly Part[] | undefined>>,
  directory: string,
): Artifact[] {
  const found = messages
    .filter((message) => message.role === "assistant")
    .flatMap((message) =>
      (parts[message.id] ?? []).flatMap((part): Artifact[] => {
        if (part.type === "tool") return fromTool(part, directory)
        if (part.type !== "text" || part.synthetic) return []
        return fencedBlocks(part.text).flatMap((block, index): Artifact[] => {
          const kind = kindOf(block.lang, block.code)
          if (!kind) return []
          return [
            {
              id: `${part.id}:${index}`,
              kind,
              title: titleOf(kind, block.code),
              extension: extensions[kind],
              source: block.code,
              open: block.open,
            },
          ]
        })
      }),
    )
  // Keep the last mention of each file, in the place of that last mention.
  const last = new Map(found.map((item, index) => [item.id, index]))
  const kept = found.filter((item, index) => last.get(item.id) === index)
  // Untitled ones are numbered by kind, so a list of them can be told apart.
  const counts = new Map<ArtifactKind, number>()
  return kept.map((item) => {
    const count = (counts.get(item.kind) ?? 0) + 1
    counts.set(item.kind, count)
    return item.title
      ? item
      : { ...item, title: count === 1 ? kindLabel[item.kind] : `${kindLabel[item.kind]} ${count}` }
  })
}

/** How many files a page asks for from the internet. Previews do not load them unless the reader says so. */
export function outsideFiles(html: string) {
  const tags = html.match(/<(script|link|img|iframe|video|audio|source)\b[^>]*>/gi) ?? []
  return tags.filter((tag) => /\b(src|href)\s*=\s*["']?\s*(https?:)?\/\//i.test(tag)).length
}

/** The separate formulas in a block of LaTeX: display environments and $$ … $$, or the whole block. */
export function formulas(tex: string): string[] {
  const body = tex
    .replace(/\\documentclass(\[[^\]]*\])?\{[^}]*\}/g, "")
    .replace(/\\usepackage(\[[^\]]*\])?\{[^}]*\}/g, "")
    .replace(/\\(begin|end)\{document\}/g, "")
    .trim()
  const found = Array.from(
    body.matchAll(
      /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|(\\begin\{(equation|align|gather|multline|eqnarray)\*?\}[\s\S]+?\\end\{\4\*?\})/g,
    ),
  ).map((match) => {
    const whole = match[3]
    if (!whole) return (match[1] ?? match[2] ?? "").trim()
    // KaTeX knows `aligned` and `gathered` inside display maths; `equation` is just the formula.
    return whole
      .replace(/\\(begin|end)\{(equation|multline)\*?\}/g, "")
      .replace(/\\(begin|end)\{(align|eqnarray)\*?\}/g, "\\$1{aligned}")
      .replace(/\\(begin|end)\{gather\*?\}/g, "\\$1{gathered}")
      .replace(/\\label\{[^}]*\}/g, "")
      .trim()
  })
  return (found.length > 0 ? found : [body]).filter((item) => item.length > 0)
}

/** One picture of a `pictures` block: a file Bunker keeps, and what to say under it. */
export type ListedPicture = { file: string; title: string; source?: string; credit?: string; seen?: string }

/** The pictures a block lists. Only files that are pictures count, and only web addresses become links. */
export function readPictures(source: string): ListedPicture[] {
  const listed: unknown = (() => {
    try {
      return JSON.parse(source)
    } catch {
      return undefined
    }
  })()
  if (!Array.isArray(listed)) return []
  return listed
    .flatMap((item: unknown): ListedPicture[] => {
      if (typeof item !== "object" || item === null) return []
      const entry = item as Record<string, unknown>
      const word = (name: string) => (typeof entry[name] === "string" ? entry[name].trim() : "")
      const file = word("file")
      if (!file.startsWith("/") || !/\.(png|jpe?g|webp|gif)$/i.test(file)) return []
      const source = word("source")
      return [
        {
          file,
          title: word("title") || "Picture",
          source: /^https:\/\//i.test(source) && URL.canParse(source) ? source : undefined,
          credit: word("credit") || undefined,
          seen: word("seen") || undefined,
        },
      ]
    })
    .slice(0, 6)
}
