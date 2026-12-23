// The parts of an OpenAI-style chat request and reply that small-model mode reads and rewrites.
// Everything else in a request passes through untouched, so these stay loose on purpose.

export type Dict = Record<string, unknown>

export type ToolDef = {
  readonly type: "function"
  readonly function: {
    readonly name: string
    readonly description?: string
    readonly parameters?: Dict
    readonly strict?: boolean
  }
}

export type ToolCall = {
  readonly id?: string
  readonly type?: string
  readonly function: { readonly name: string; readonly arguments: string }
}

export type Message = {
  readonly role: string
  readonly content?: unknown
  readonly tool_calls?: readonly ToolCall[]
  readonly tool_call_id?: string
  readonly reasoning_content?: unknown
  readonly reasoning?: unknown
}

export const isDict = (value: unknown): value is Dict =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export function toolsOf(body: Dict): ToolDef[] {
  if (!Array.isArray(body.tools)) return []
  return body.tools.filter(
    (tool): tool is ToolDef => isDict(tool) && isDict(tool.function) && typeof tool.function.name === "string",
  )
}

export function messagesOf(body: Dict): Message[] {
  if (!Array.isArray(body.messages)) return []
  return body.messages.filter((message): message is Message => isDict(message) && typeof message.role === "string")
}

/** The text of a message whose content is a string or a list of text parts. */
export function textOf(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.map((part) => (isDict(part) && typeof part.text === "string" ? part.text : "")).join("")
}
