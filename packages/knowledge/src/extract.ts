// Which files are read, and how their text is got out.

import { readdir, stat } from "node:fs/promises"
import path from "node:path"
import type { Converter } from "./types"

const plain = new Set(
  "md markdown mdx txt text rst org tex bib log csv tsv json jsonl yaml yml toml ini cfg conf env xml srt vtt".split(
    " ",
  ),
)
const code = new Set(
  "py js jsx ts tsx mjs cjs go rs java kt swift c h cc cpp hpp cs rb php lua r jl scala sh zsh bash fish sql css scss vue svelte dart ex exs clj hs ml nix tf proto gradle make cmake dockerfile".split(
    " ",
  ),
)
const markup = new Set(["html", "htm"])
/** Formats a converter is needed for. */
const converted = new Set("pdf docx doc pptx xlsx epub rtf odt".split(" "))

/** Folders that hold nothing a person wrote. */
const skippedFolders = new Set(
  "node_modules .git .hg .svn dist build out target vendor __pycache__ .venv venv .next .turbo .cache .idea .vscode Pods DerivedData".split(
    " ",
  ),
)

export type FileKind = "text" | "code" | "markup" | "converted"

export function fileKind(file: string): FileKind | undefined {
  const base = path.basename(file).toLowerCase()
  const extension = base.includes(".") ? base.slice(base.lastIndexOf(".") + 1) : base
  if (plain.has(extension)) return "text"
  if (code.has(extension)) return "code"
  if (markup.has(extension)) return "markup"
  if (converted.has(extension)) return "converted"
  if (base === "readme" || base === "license" || base === "notes") return "text"
  return undefined
}

export type FoundFile = {
  readonly path: string
  readonly bytes: number
  readonly modified: number
  readonly kind: FileKind
}

export type WalkOptions = {
  /** Stop after this many files; the rest are counted as left out. */
  readonly most?: number
  /** Files larger than this are left out. */
  readonly largest?: number
  readonly signal?: AbortSignal
}

/** Every readable file under a folder, in a steady order. Hidden files and build folders are passed over. */
export async function walk(folder: string, options: WalkOptions = {}) {
  const most = options.most ?? 5000
  const largest = options.largest ?? 40 * 1024 * 1024
  const files: FoundFile[] = []
  const state = { leftOut: 0 }
  async function visit(directory: string): Promise<void> {
    if (options.signal?.aborted) return
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => [])
    const sorted = entries.toSorted((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
    for (const entry of sorted) {
      if (entry.name.startsWith(".")) continue
      const full = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        if (!skippedFolders.has(entry.name)) await visit(full)
        continue
      }
      if (!entry.isFile()) continue
      const kind = fileKind(entry.name)
      if (!kind) continue
      const info = await stat(full).catch(() => undefined)
      if (!info) continue
      if (files.length >= most || info.size > largest || info.size === 0) {
        state.leftOut += 1
        continue
      }
      files.push({ path: full, bytes: info.size, modified: Math.round(info.mtimeMs), kind })
    }
  }
  await visit(folder)
  return { files, leftOut: state.leftOut }
}

const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " }

/** The words of a web page, with scripts, styles and tags taken out. */
export function htmlText(html: string) {
  return html
    .replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(
      /<(h[1-6])\b[^>]*>([\s\S]*?)<\/\1>/gi,
      (_, tag: string, inner: string) => `\n\n${"#".repeat(Number(tag[1]))} ${inner}\n\n`,
    )
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/section|\/article)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (whole, name: string) => {
      if (name.startsWith("#x") || name.startsWith("#X")) return String.fromCodePoint(parseInt(name.slice(2), 16))
      if (name.startsWith("#")) return String.fromCodePoint(Number(name.slice(1)))
      return entities[name.toLowerCase()] ?? whole
    })
    .replace(/[ \t]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

const looksBinary = (text: string) => {
  const sample = text.slice(0, 4000)
  const odd = Array.from(sample).filter((char) => char === "\uFFFD" || (char < " " && !"\n\r\t\f".includes(char)))
  return odd.length > sample.length * 0.02
}

export type Extracted = { readonly text: string; readonly title: string }

/**
 * The text of one file. `most` caps how much of a very long file is kept. Rejects with a short reason when the
 * file cannot be read as text.
 */
export async function extract(
  file: FoundFile,
  options: { convert?: Converter; most?: number } = {},
): Promise<Extracted> {
  const most = options.most ?? 1_500_000
  const name = path.basename(file.path)
  if (file.kind === "converted") {
    if (!options.convert) throw new Error("No converter for this kind of file is installed.")
    const text = (await options.convert(file.path)).slice(0, most).trim()
    if (!text) throw new Error("No text was found in it. It may be a scan.")
    return { text, title: name }
  }
  const raw = await Bun.file(file.path)
    .slice(0, most * 2)
    .text()
  if (looksBinary(raw)) throw new Error("It is not a text file.")
  const text = (file.kind === "markup" ? htmlText(raw) : raw).slice(0, most).trim()
  if (!text) throw new Error("It is empty.")
  const title =
    file.kind === "markup"
      ? /<title[^>]*>([^<]{1,160})<\/title>/i.exec(raw)?.[1]?.trim()
      : file.kind === "text"
        ? /^\s{0,3}#\s+(.{1,160})$/m.exec(text.slice(0, 2000))?.[1]?.trim()
        : undefined
  return { text, title: title || name }
}
