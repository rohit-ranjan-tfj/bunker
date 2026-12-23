// A smaller request for a smaller model.
//
// Measured on a coding request from the harness (2026-12-23): about 3,400 tokens before the user's first word,
// of which 2,500 are tool definitions written for large models and 430 describe a personal workspace folder.
// A 4B model reads all of it on every step and follows less of it than a short version. This file cuts the
// request to what such a model uses: short tool descriptions, no rarely needed options, no side notes.

import { isDict, messagesOf, textOf, toolsOf, type Dict, type Message, type ToolDef } from "./types"

/** One or two sentences per tool: what it does and the one mistake small models make with it. */
export const SHORT: Readonly<Record<string, string>> = {
  read: "Read a file, or list a folder. Each line comes back as `<number>: <text>`; the number is not part of the file. Use offset and limit for long files.",
  edit: "Replace text in a file. oldString must be copied exactly from the file as it is now, without the line-number prefix, and must match one place only: add a neighbouring line if it matches more. Set replaceAll to change every match.",
  write: "Create a file with the given content, or replace a whole file. To change part of an existing file, use edit.",
  shell:
    "Run one shell command (zsh on macOS) and get its output and exit code. Use workdir to choose the folder; do not use cd.",
  glob: "Find files by name pattern, such as **/*.py.",
  grep: "Search inside files with a regular expression. Returns the matching lines with file and line number.",
  webfetch: "Fetch a web page and return its text.",
  websearch: "Search the web and return a list of results.",
  question:
    "Ask the user a question and wait for the answer. Use it only when you cannot continue without their decision.",
  todowrite: "Keep a short list of steps for work that has several.",
  skill: "Load the instructions of a named skill.",
  subagent: "Give a self-contained piece of work to a helper agent and get its result.",
}

/** Options a small model misuses more often than it needs them. */
const DROPPED_PARAMETERS: Readonly<Record<string, readonly string[]>> = {
  shell: ["background", "persistent"],
}

/** Tools of the upstream project that mean nothing in Bunker. Removed for every model. */
export const isForeignTool = (name: string) => name.startsWith("opencode_")

const firstSentence = (text: string) => {
  const end = text.search(/(?<=[.!?])\s/)
  const sentence = end === -1 ? text : text.slice(0, end)
  return sentence.length > 140 ? `${sentence.slice(0, 137)}...` : sentence
}

function slimSchema(schema: Dict, dropped: readonly string[]): Dict {
  const properties = isDict(schema.properties) ? schema.properties : undefined
  if (!properties) return schema
  const kept = Object.entries(properties)
    .filter(([name]) => !dropped.includes(name))
    .map(([name, property]) => [
      name,
      isDict(property) && typeof property.description === "string"
        ? { ...property, description: firstSentence(property.description) }
        : property,
    ])
  return { ...schema, properties: Object.fromEntries(kept) }
}

export function slimTool(tool: ToolDef): ToolDef {
  const name = tool.function.name
  const description = SHORT[name] ?? (tool.function.description ? firstSentence(tool.function.description) : undefined)
  return {
    ...tool,
    function: {
      ...tool.function,
      ...(description ? { description } : {}),
      ...(tool.function.parameters
        ? { parameters: slimSchema(tool.function.parameters, DROPPED_PARAMETERS[name] ?? []) }
        : {}),
    },
  }
}

/** Side notes the harness adds to every system prompt that a small model does not need. */
const NOTES: readonly RegExp[] = [
  /Project references provide additional directories[^\n]*\n<available_references>[\s\S]*?<\/available_references>\n?/g,
  /Prefer \S+ over generic system temporary directories[^\n]*\n?/g,
]

export function slimSystem(text: string) {
  return NOTES.reduce((result, pattern) => result.replace(pattern, ""), text)
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd()
}

function slimMessage(message: Message): Message {
  if (message.role !== "system") return message
  if (typeof message.content === "string") return { ...message, content: slimSystem(message.content) }
  if (!Array.isArray(message.content)) return message
  return {
    ...message,
    content: message.content.map((part) =>
      isDict(part) && typeof part.text === "string" ? { ...part, text: slimSystem(part.text) } : part,
    ),
  }
}

/** Removes the upstream-only tools. Applied to every request, whatever the model. */
export function withoutForeignTools(body: Dict): Dict {
  const tools = toolsOf(body)
  if (!tools.some((tool) => isForeignTool(tool.function.name))) return body
  return { ...body, tools: tools.filter((tool) => !isForeignTool(tool.function.name)) }
}

export function slim(body: Dict): Dict {
  const tools = toolsOf(body)
  return {
    ...body,
    messages: messagesOf(body).map(slimMessage),
    ...(tools.length > 0 ? { tools: tools.map(slimTool) } : {}),
  }
}

/** Characters in the parts of a request the model reads, as a rough size. Four characters are about a token. */
export function sizeOf(body: Dict) {
  const messages = messagesOf(body).reduce(
    (sum, message) => sum + textOf(message.content).length + JSON.stringify(message.tool_calls ?? "").length,
    0,
  )
  return messages + JSON.stringify(body.tools ?? "").length
}
