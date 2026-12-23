// Mending the tool calls a small model writes.
//
// The usual damage, all of which would otherwise cost a failed step and a retry:
// - arguments that are almost JSON: a trailing comma, a missing closing brace, a code fence around them;
// - the right argument under the wrong name (`file_path` for `path`, `old_str` for `oldString`);
// - a number or a flag sent as a string;
// - a tool called by the name it has in some other product (`bash` for `shell`);
// - the whole call written into the reply as text instead of being sent as a call.
// Nothing here guesses at meaning. A call that cannot be mended without guessing is passed on as it came, so
// the tool reports the problem to the model in its own words.

import { isDict, type Dict, type ToolCall, type ToolDef } from "./types"

/** Names small models use for an argument, by the name the tool really takes. Compared without case or separators. */
const ARGUMENT_ALIASES: Readonly<Record<string, readonly string[]>> = {
  path: ["filepath", "file", "filename", "targetfile", "absolutepath", "directory", "dir", "folder"],
  oldstring: ["oldstr", "oldtext", "old", "search", "find", "original", "oldcontent"],
  newstring: ["newstr", "newtext", "new", "replace", "replacement", "newcontent"],
  replaceall: ["all", "global"],
  command: ["cmd", "script", "commandline", "bash", "shell"],
  workdir: ["cwd", "workingdirectory", "directory", "dir"],
  content: ["contents", "text", "filetext", "data", "body"],
  pattern: ["query", "regex", "search", "glob", "expression"],
  url: ["link", "uri", "address"],
}

/** Names small models use for a tool, by the name the harness gives it. */
const TOOL_ALIASES: Readonly<Record<string, readonly string[]>> = {
  shell: ["bash", "run", "terminal", "exec", "execute", "runcommand", "runshell", "sh", "command"],
  read: ["readfile", "cat", "open", "view", "viewfile", "ls", "list", "listdir", "listfiles"],
  write: ["writefile", "create", "createfile", "save", "savefile"],
  edit: ["editfile", "replace", "strreplace", "strreplaceeditor", "replaceinfile", "patch", "applypatch", "update"],
  grep: ["search", "searchfiles", "ripgrep", "rg", "findinfiles", "grepsearch"],
  glob: ["find", "findfiles", "filesearch"],
  webfetch: ["fetch", "browse", "openurl", "geturl", "curl"],
  websearch: ["search_web", "googlesearch", "web"],
  question: ["ask", "askuser"],
}

const plain = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "")

/**
 * Reads text that is meant to be JSON. Tries it as it is, then with the common damage undone: code fences,
 * trailing commas, and brackets or a string left open at the end.
 */
export function readJson(text: string): unknown {
  const attempts = [
    text,
    text.replace(/^\s*```[\w-]*\s*|\s*```\s*$/g, ""),
    closed(text.replace(/^\s*```[\w-]*\s*|\s*```\s*$/g, "")),
  ].map((candidate) =>
    candidate.replace(/("(?:[^"\\]|\\.)*")|,(?=\s*[}\]])/g, (_, quoted: string | undefined) => quoted ?? ""),
  )
  for (const attempt of attempts) {
    // JSON.parse has no non-throwing form.
    try {
      return JSON.parse(attempt)
    } catch {
      continue
    }
  }
  return undefined
}

/** Closes whatever is still open at the end of `text`: a string, then every bracket, innermost first. */
function closed(text: string) {
  const state = { quoted: false, escaped: false, open: [] as string[] }
  for (const char of text) {
    if (state.escaped) {
      state.escaped = false
      continue
    }
    if (state.quoted) {
      state.escaped = char === "\\"
      if (char === '"') state.quoted = false
      continue
    }
    if (char === '"') state.quoted = true
    if (char === "{") state.open.push("}")
    if (char === "[") state.open.push("]")
    if (char === "}" || char === "]") state.open.pop()
  }
  return `${text.trimEnd().replace(/,$/, "")}${state.quoted ? '"' : ""}${state.open.toReversed().join("")}`
}

function coerce(value: unknown, schema: unknown): unknown {
  if (!isDict(schema)) return value
  const type = schema.type
  if (typeof value === "string") {
    const trimmed = value.trim()
    if ((type === "integer" || type === "number") && /^-?\d+(\.\d+)?$/.test(trimmed)) {
      const parsed = Number(trimmed)
      if (type === "number" || Number.isInteger(parsed)) return parsed
    }
    if (type === "boolean" && /^(true|false)$/i.test(trimmed)) return trimmed.toLowerCase() === "true"
    if (type === "array") {
      const parsed = /^\s*\[/.test(value) ? readJson(value) : undefined
      return Array.isArray(parsed) ? parsed : [value]
    }
    if (type === "object") {
      const parsed = readJson(value)
      return isDict(parsed) ? parsed : value
    }
  }
  if (type === "string" && (typeof value === "number" || typeof value === "boolean")) return String(value)
  return value
}

/** Arguments under the names the tool takes, with obvious type slips corrected. Unknown extras are left alone. */
export function repairArguments(args: Dict, parameters: Dict | undefined): Dict {
  const properties = parameters && isDict(parameters.properties) ? parameters.properties : undefined
  if (!properties) return args
  const wanted = Object.keys(properties)
  const taken = new Set(wanted.filter((name) => name in args))
  const rename = (given: string) => {
    if (given in properties) return given
    const key = plain(given)
    const exact = wanted.find((name) => !taken.has(name) && plain(name) === key)
    const alias =
      exact ?? wanted.find((name) => !taken.has(name) && (ARGUMENT_ALIASES[plain(name)] ?? []).includes(key))
    if (!alias) return given
    taken.add(alias)
    return alias
  }
  const renamed = Object.entries(args).map(([name, value]) => [rename(name), value] as const)
  const strict = parameters?.additionalProperties === false
  return Object.fromEntries(
    renamed
      // An argument the tool does not take is dropped only when the tool refuses extras and the value is empty;
      // anything with content stays, so the tool can say what was wrong with it.
      .filter(
        ([name, value]) => name in properties || !strict || (value !== null && value !== "" && value !== undefined),
      )
      .map(([name, value]) => [name, coerce(value, properties[name])]),
  )
}

function resolveName(name: string, tools: readonly ToolDef[]) {
  if (tools.some((tool) => tool.function.name === name)) return name
  const key = plain(name)
  const known = tools.find((tool) => plain(tool.function.name) === key)
  if (known) return known.function.name
  const alias = tools.find((tool) => (TOOL_ALIASES[tool.function.name] ?? []).includes(key))
  return alias?.function.name ?? name
}

export type Repaired = { readonly call: ToolCall; readonly changed: boolean }

export function repairCall(call: ToolCall, tools: readonly ToolDef[]): Repaired {
  const name = resolveName(call.function.name, tools)
  const tool = tools.find((item) => item.function.name === name)
  const parsed = readJson(call.function.arguments.trim() === "" ? "{}" : call.function.arguments)
  // Some models wrap the arguments once more: {"arguments": {...}} or {"parameters": {...}}.
  const inner =
    isDict(parsed) && Object.keys(parsed).length === 1 && isDict(parsed.arguments ?? parsed.parameters)
      ? ((parsed.arguments ?? parsed.parameters) as Dict)
      : parsed
  if (!isDict(inner))
    return { call: { ...call, function: { ...call.function, name } }, changed: name !== call.function.name }
  const mended = tool ? repairArguments(inner, tool.function.parameters) : inner
  const text = JSON.stringify(mended)
  // Arguments that were already right keep the exact text the model wrote, spacing included.
  const untouched =
    strictJson(call.function.arguments) !== undefined && JSON.stringify(strictJson(call.function.arguments)) === text
  if (untouched)
    return { call: { ...call, function: { ...call.function, name } }, changed: name !== call.function.name }
  return { call: { ...call, function: { name, arguments: text } }, changed: true }
}

function strictJson(text: string): unknown {
  // JSON.parse has no non-throwing form.
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const BLOCKS: readonly RegExp[] = [
  /<tool_call>\s*([\s\S]*?)\s*(?:<\/tool_call>|$)/g,
  /<function=([\w.-]+)>\s*([\s\S]*?)\s*(?:<\/function>|$)/g,
  /```(?:json|tool_call|tool)?\s*(\{[\s\S]*?\})\s*```/g,
]

/** The earliest position in `text` where a call written as text could begin, or -1. Used to hold text back. */
export function callStart(text: string) {
  const positions = ["<tool_call>", "<function="].map((marker) => text.indexOf(marker)).filter((index) => index !== -1)
  return positions.length > 0 ? Math.min(...positions) : -1
}

/** True when the end of `text` could be the beginning of a call marker that has not fully arrived. */
export function partialMarker(text: string) {
  return ["<tool_call>", "<function="].some((marker) =>
    Array.from({ length: marker.length - 1 }, (_, index) => marker.slice(0, index + 1)).some((prefix) =>
      text.endsWith(prefix),
    ),
  )
}

function asCall(value: unknown, tools: readonly ToolDef[], index: number, name?: string): ToolCall | undefined {
  if (!isDict(value)) return undefined
  const given =
    name ?? (typeof value.name === "string" ? value.name : typeof value.tool === "string" ? value.tool : undefined)
  if (!given) return undefined
  const resolved = resolveName(given, tools)
  if (!tools.some((tool) => tool.function.name === resolved)) return undefined
  const args = name ? value : (value.arguments ?? value.parameters ?? value.args ?? {})
  const parsed = typeof args === "string" ? readJson(args) : args
  if (!isDict(parsed)) return undefined
  return {
    id: `call_text_${index}_${plain(resolved)}`,
    type: "function",
    function: { name: resolved, arguments: JSON.stringify(parsed) },
  }
}

/**
 * Tool calls that were written into the reply as text. Only calls to tools that exist are taken; text that
 * merely looks like one is left where it is.
 */
export function textCalls(content: string, tools: readonly ToolDef[]): { calls: ToolCall[]; rest: string } {
  if (tools.length === 0) return { calls: [], rest: content }
  const found: { call: ToolCall; text: string }[] = []
  BLOCKS.forEach((pattern, kind) => {
    for (const match of content.matchAll(pattern)) {
      if (found.some((item) => item.text.includes(match[0]) || match[0].includes(item.text))) continue
      const call =
        kind === 1
          ? asCall(readJson(match[2]), tools, found.length, match[1])
          : asCall(readJson(match[1]), tools, found.length)
      if (call) found.push({ call, text: match[0] })
    }
  })
  if (found.length === 0) {
    // The whole reply is one bare JSON call.
    const whole = content.trim().startsWith("{") ? asCall(readJson(content), tools, 0) : undefined
    return whole ? { calls: [whole], rest: "" } : { calls: [], rest: content }
  }
  return {
    calls: found.map((item) => item.call),
    rest: found.reduce((text, item) => text.replace(item.text, ""), content).trim(),
  }
}
