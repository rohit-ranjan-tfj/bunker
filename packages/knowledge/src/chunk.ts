// Cuts a document into passages small enough to find and to quote: about a long paragraph each.
//
// Passages follow the document's own blocks (paragraphs, list runs, code), never cut a line, and carry the
// nearest heading and their line numbers, so a search result can say exactly where it came from.

import type { Chunk } from "./types"

export type ChunkOptions = {
  /** Passages are filled up to about this many characters. */
  readonly target?: number
  /** No passage is longer than this; a single block that is longer is cut at line or sentence ends. */
  readonly max?: number
}

type Block = { text: string; start: number; end: number; heading?: string }

const headingOf = (line: string) => /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)?.[1]

/** The document's blocks: runs of lines between blank lines, with fenced code kept whole. */
function blocks(text: string): Block[] {
  const out: Block[] = []
  const state: { lines: string[]; start: number; heading?: string; fence?: string } = { lines: [], start: 1 }
  const flush = (end: number) => {
    if (state.lines.some((line) => line.trim())) {
      out.push({ text: state.lines.join("\n").trimEnd(), start: state.start, end, heading: state.heading })
    }
    state.lines = []
  }
  text.split(/\r?\n/).forEach((line, index) => {
    const number = index + 1
    const fence = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (state.fence) {
      state.lines.push(line)
      if (fence && fence[0] === state.fence[0] && fence.length >= state.fence.length) state.fence = undefined
      return
    }
    if (fence) {
      if (state.lines.length === 0) state.start = number
      state.fence = fence
      state.lines.push(line)
      return
    }
    if (!line.trim()) return flush(number - 1)
    const heading = headingOf(line)
    if (heading) {
      flush(number - 1)
      state.heading = heading
    }
    if (state.lines.length === 0) state.start = number
    state.lines.push(line)
  })
  flush(text.split(/\r?\n/).length)
  return out
}

/** Cuts one long line into pieces no longer than `max`: at a sentence end when one is near, else at a space. */
function cutLine(line: string, max: number) {
  const pieces: string[] = []
  const rest = { text: line.trim() }
  while (rest.text.length > max) {
    const window = rest.text.slice(0, max)
    const sentence = Math.max(
      ...[". ", "! ", "? ", "。"].map((mark) => window.lastIndexOf(mark) + mark.trimEnd().length),
    )
    const space = window.lastIndexOf(" ")
    const at = sentence > max / 2 ? sentence : space > max / 2 ? space : max
    pieces.push(rest.text.slice(0, at).trim())
    rest.text = rest.text.slice(at).trim()
  }
  if (rest.text) pieces.push(rest.text)
  return pieces
}

/** Cuts one over-long block at line ends, and a single over-long line at sentence ends or spaces. */
function split(block: Block, max: number): Block[] {
  if (block.text.length <= max) return [block]
  const pieces: Block[] = []
  const state = { lines: [] as string[], size: 0, start: block.start }
  const flush = (end: number) => {
    if (state.lines.length === 0) return
    pieces.push({ text: state.lines.join("\n"), start: state.start, end, heading: block.heading })
    state.lines = []
    state.size = 0
  }
  block.text.split("\n").forEach((line, index) => {
    const number = block.start + index
    if (line.length > max) {
      flush(number - 1)
      cutLine(line, max).forEach((part) =>
        pieces.push({ text: part, start: number, end: number, heading: block.heading }),
      )
      state.start = number + 1
      return
    }
    if (state.size + line.length + 1 > max) flush(number - 1)
    if (state.lines.length === 0) state.start = number
    state.lines.push(line)
    state.size += line.length + 1
  })
  flush(block.end)
  return pieces.filter((piece) => piece.text.trim())
}

export function chunkText(text: string, options: ChunkOptions = {}): Chunk[] {
  const target = options.target ?? 1200
  const max = Math.max(target, options.max ?? 1800)
  const chunks: Chunk[] = []
  const state: { parts: Block[]; size: number } = { parts: [], size: 0 }
  const flush = () => {
    const first = state.parts[0]
    const last = state.parts.at(-1)
    if (first && last) {
      chunks.push({
        text: state.parts.map((part) => part.text).join("\n\n"),
        start: first.start,
        end: last.end,
        ...(first.heading ? { heading: first.heading } : {}),
      })
    }
    state.parts = []
    state.size = 0
  }
  blocks(text)
    .flatMap((block) => split(block, max))
    .forEach((block) => {
      const first = state.parts[0]
      // A new section starts a new passage, unless the passage so far is only a heading or a line or two.
      const newSection = first !== undefined && block.heading !== first.heading && state.size > target / 4
      if (state.size > 0 && (state.size + block.text.length > target || newSection)) flush()
      state.parts.push(block)
      state.size += block.text.length + 2
    })
  flush()
  return chunks
}
