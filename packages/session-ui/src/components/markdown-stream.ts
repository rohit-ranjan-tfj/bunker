import { marked, type Tokens } from "marked"
import remend from "remend"
import { completedProjection } from "./markdown-projection"

export type Block = {
  raw: string
  src: string
  mode: "full" | "live" | "code"
  language?: string
  complete?: boolean
}

export type Projection = {
  text: string
  blocks: Block[]
}

function refs(text: string) {
  if (!text.includes("]:")) return false
  return /^[ \t]{0,3}\[[^\]]+\]:[ \t]*(?:\S+|\r?\n[ \t]+\S+)/m.test(text)
}

function language(value: string | undefined) {
  return value?.trim().split(/\s+/, 1)[0] || undefined
}

function openCode(raw: string) {
  const newline = raw.indexOf("\n")
  return newline < 0 ? "" : raw.slice(newline + 1)
}

function open(raw: string) {
  const match = raw.match(/^[ \t]{0,3}(`{3,}|~{3,})/)
  if (!match) return false
  const mark = match[1]
  if (!mark) return false
  const char = mark[0]
  const size = mark.length
  const last = raw.trimEnd().split("\n").at(-1)?.trim() ?? ""
  return !new RegExp(`^[\\t ]{0,3}${char}{${size},}[\\t ]*$`).test(last)
}

function closesFence(raw: string, suffix: string) {
  const mark = raw.match(/^[ \t]{0,3}(`{3,}|~{3,})/)?.[1]
  if (!mark) return suffix.includes("```") || suffix.includes("~~~")
  return `${raw.slice(-(mark.length - 1))}${suffix}`.includes(mark)
}

function heal(text: string) {
  return remend(text, { linkMode: "text-only" })
}

export function stream(text: string, live: boolean): Block[] {
  if (!live) return completedProjection(text).blocks
  if (refs(text)) return [{ raw: text, src: heal(text), mode: "live" }] satisfies Block[]
  const tokens = marked.lexer(text)
  const tail = tokens.findLastIndex((token) => token.type !== "space")
  if (tail < 0) return [{ raw: text, src: heal(text), mode: "live" }] satisfies Block[]
  const last = tokens[tail]
  if (!last) return [{ raw: text, src: heal(text), mode: "live" }] satisfies Block[]

  const result: Block[] = []
  for (let index = 0; index < tail; index++) {
    const token = tokens[index]
    if (!token || token.type === "space") continue
    let raw = token.raw
    while (tokens[index + 1]?.type === "space" && index + 1 < tail) raw += tokens[++index]!.raw
    if (token.type === "code") {
      const code = token as Tokens.Code
      result.push({ raw, src: code.text, mode: "code", language: language(code.lang), complete: true })
      continue
    }
    result.push({ raw, src: raw, mode: "full" })
  }

  const raw = tokens
    .slice(tail)
    .map((token) => token.raw)
    .join("")
  if (last.type !== "code") return [...result, { raw, src: heal(raw), mode: "live" }]

  const code = last as Tokens.Code
  if (!open(code.raw))
    return [...result, { raw, src: code.text, mode: "code", language: language(code.lang), complete: true }]
  return [...result, { raw, src: openCode(code.raw), mode: "code", language: language(code.lang) }]
}

export function project(previous: Projection | undefined, text: string, live: boolean): Projection {
  if (!live) {
    const current =
      previous?.text === text
        ? previous
        : previous && text.startsWith(previous.text)
          ? project(previous, text, true)
          : undefined
    if (!current) return completedProjection(text)
    return {
      text,
      blocks: current.blocks.map((block) => {
        if (block.mode === "live") return { raw: block.raw, src: block.raw, mode: "full" }
        if (block.mode === "code" && !block.complete) return { ...block, complete: true }
        return block
      }),
    }
  }
  if (!previous || !text.startsWith(previous.text)) return { text, blocks: stream(text, live) }
  const tail = previous.blocks.at(-1)
  const suffix = text.slice(previous.text.length)
  if (!suffix || tail?.mode !== "code" || tail.complete || closesFence(tail.raw, suffix))
    return { text, blocks: stream(text, live) }
  return {
    text,
    blocks: [
      ...previous.blocks.slice(0, -1),
      {
        ...tail,
        raw: tail.raw + suffix,
        src: tail.src + suffix,
      },
    ],
  }
}

/** The language and the text of a fenced block, read from the Markdown itself: the highlighter may rename a language. */
export function fencedSource(raw: string) {
  // The Markdown reader hands over a block with the blank lines that follow it.
  const lines = raw.replace(/\s+$/, "").split("\n")
  const start = /^[ \t]{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)/.exec(lines[0] ?? "")
  if (!start) return undefined
  const last = lines.at(-1) ?? ""
  const closed = lines.length > 1 && last.trim().startsWith(start[1]) && /^[`~\s]+$/.test(last)
  return { language: start[2].toLowerCase(), source: lines.slice(1, closed ? -1 : undefined).join("\n") }
}

/** Every fenced block of a Markdown text, in order, with the language its fence names. The last may be unclosed. */
export function fencedBlocks(text: string) {
  const blocks: { language: string; source: string }[] = []
  const state: { fence?: string; indent: number; language: string; lines: string[] } = {
    indent: 0,
    language: "",
    lines: [],
  }
  const close = () => {
    blocks.push({ language: state.language, source: state.lines.join("\n") })
    state.fence = undefined
  }
  text.split("\n").forEach((line) => {
    if (state.fence === undefined) {
      const start = /^(\s*)(`{3,}|~{3,})\s*([\w+#.-]*)/.exec(line)
      if (!start) return
      state.fence = start[2]
      state.indent = start[1].length
      state.language = start[3].toLowerCase()
      state.lines = []
      return
    }
    const end = /^\s*(`{3,}|~{3,})\s*$/.exec(line)
    if (end && end[1][0] === state.fence[0] && end[1].length >= state.fence.length) return close()
    // A block inside a list is indented with it; the text of the block is not.
    state.lines.push(line.slice(Math.min(state.indent, line.length - line.trimStart().length)))
  })
  if (state.fence !== undefined) close()
  return blocks
}
