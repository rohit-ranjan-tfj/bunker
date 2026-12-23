// Converts the server's session messages into the message and part shapes that @bunker/session-ui renders.
//
// The server keeps one flat, ordered list per session: user prompts, assistant steps (each holding its text,
// reasoning and tool calls), shell runs, and markers for agent, model and compaction changes. The views want
// user/assistant messages linked by parentID, with parts stored per message. This is a pure function of the list,
// so it can be recomputed whenever the list changes.

import type {
  SessionMessageAssistant,
  SessionMessageAssistantTool,
  SessionMessageInfo,
  SessionMessageShell,
  SessionMessageUser,
} from "@opencode/client"
import type { AssistantMessage, FilePart, Message, Part, ToolPart, UserMessage } from "@bunker/compat/v1"

type Model = { id: string; providerID: string; variant?: string }

const emptyTokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
const emptyModel: Model = { id: "", providerID: "" }

export type Transcript = {
  readonly messages: Message[]
  readonly parts: Record<string, Part[]>
}

export function partID(messageID: string, type: "text" | "reasoning", ordinal: number) {
  return `${messageID}:${type}:${ordinal}`
}

export function toTranscript(sessionID: string, source: readonly SessionMessageInfo[]): Transcript {
  const messages: Message[] = []
  const parts: Record<string, Part[]> = {}
  let agent = ""
  let model = emptyModel
  let parentID: string | undefined

  source.forEach((message) => {
    if (message.type === "agent-switched") {
      agent = message.agent
      return
    }
    if (message.type === "model-switched") {
      model = message.model
      return
    }
    if (message.type === "user") {
      parentID = message.id
      messages.push(userMessage(sessionID, message, agent, model))
      parts[message.id] = userParts(sessionID, message)
      return
    }
    if (message.type === "synthetic") {
      // Synthetic prompts without a description are internal nudges and stay out of the transcript.
      if (!message.description?.trim()) return
      parentID = message.id
      messages.push({
        id: message.id,
        sessionID,
        role: "user",
        time: message.time,
        agent,
        model: { providerID: model.providerID, modelID: model.id, variant: model.variant },
      })
      parts[message.id] = [textPart(sessionID, message.id, 0, message.description, true)]
      return
    }
    if (message.type === "shell") {
      messages.push(...shellMessages(sessionID, message, agent, model))
      parts[message.id] = [textPart(sessionID, message.id, 0, message.command)]
      parts[`${message.id}:assistant`] = [shellPart(sessionID, message)]
      parentID = undefined
      return
    }
    if (message.type === "assistant") {
      agent = message.agent
      model = message.model
      if (!parentID) return
      const parent = messages.findLast((item) => item.id === parentID)
      if (parent?.role === "user") {
        parent.agent = message.agent
        parent.model = {
          providerID: message.model.providerID,
          modelID: message.model.id,
          variant: message.model.variant,
        }
      }
      messages.push(assistantMessage(sessionID, parentID, message))
      parts[message.id] = assistantParts(sessionID, message)
      return
    }
    if (message.type !== "compaction" || !parentID) return
    parts[parentID] = [
      ...(parts[parentID] ?? []),
      {
        id: `${message.id}:compaction`,
        sessionID,
        messageID: parentID,
        type: "compaction",
        auto: message.reason === "auto",
      },
    ]
  })

  return { messages, parts }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // A tool call's arguments arrive as partial JSON while the model is still writing them.
    return undefined
  }
}

// The file tools name their target `path`; the tool cards read `filePath`.
function toolInput(name: string, input: Record<string, unknown>) {
  if (!["edit", "write"].includes(name) || typeof input.path !== "string" || typeof input.filePath === "string")
    return input
  return { ...input, filePath: input.path }
}

// The edit card reads one `filediff`; the edit tool reports a `files` list.
function toolMetadata(name: string, metadata: Record<string, unknown>) {
  if (name !== "edit" || !Array.isArray(metadata.files)) return metadata
  const file = metadata.files.find(record)
  if (!file || typeof file.file !== "string") return metadata
  return {
    ...metadata,
    filediff: {
      file: file.file,
      patch: typeof file.patch === "string" ? file.patch : undefined,
      additions: typeof file.additions === "number" ? file.additions : 0,
      deletions: typeof file.deletions === "number" ? file.deletions : 0,
    },
  }
}

function userMessage(sessionID: string, message: SessionMessageUser, agent: string, model: Model): UserMessage {
  return {
    id: message.id,
    sessionID,
    role: "user",
    time: message.time,
    agent,
    model: { providerID: model.providerID, modelID: model.id, variant: model.variant },
  }
}

function userParts(sessionID: string, message: SessionMessageUser): Part[] {
  return [
    textPart(sessionID, message.id, 0, message.text),
    ...(message.files ?? []).map(
      (file, index): FilePart => ({
        id: `${message.id}:file:${index}`,
        sessionID,
        messageID: message.id,
        type: "file",
        mime: file.mime,
        filename: file.name,
        url: file.source.type === "uri" ? file.source.uri : `data:${file.mime};base64,${file.data}`,
        source: file.mention
          ? {
              type: "file",
              text: { value: file.mention.text, start: file.mention.start, end: file.mention.end },
              path: file.mention.text.startsWith("@") ? file.mention.text.slice(1) : (file.name ?? file.mention.text),
            }
          : undefined,
      }),
    ),
    ...(message.agents ?? []).map(
      (item, index): Part => ({
        id: `${message.id}:agent:${index}`,
        sessionID,
        messageID: message.id,
        type: "agent",
        name: item.name,
        source: item.mention
          ? { value: item.mention.text, start: item.mention.start, end: item.mention.end }
          : undefined,
      }),
    ),
  ]
}

function shellMessages(
  sessionID: string,
  message: SessionMessageShell,
  agent: string,
  model: Model,
): [UserMessage, AssistantMessage] {
  return [
    {
      id: message.id,
      sessionID,
      role: "user",
      time: { created: message.time.created },
      agent,
      model: { providerID: model.providerID, modelID: model.id, variant: model.variant },
    },
    {
      id: `${message.id}:assistant`,
      sessionID,
      role: "assistant",
      time: message.time,
      parentID: message.id,
      modelID: model.id,
      providerID: model.providerID,
      variant: model.variant,
      mode: agent,
      agent,
      path: { cwd: "", root: "" },
      cost: 0,
      tokens: emptyTokens,
    },
  ]
}

function shellPart(sessionID: string, message: SessionMessageShell): ToolPart {
  const input = { command: message.command }
  const start = message.time.created
  const state: ToolPart["state"] =
    message.status === "running"
      ? { status: "running", input, time: { start } }
      : {
          status: "completed",
          input,
          output: message.output?.output ?? "",
          title: "Shell",
          metadata: { status: message.status, exit: message.exit, truncated: message.output?.truncated },
          time: { start, end: message.time.completed ?? start },
        }
  return {
    id: `${message.id}:tool`,
    sessionID,
    messageID: `${message.id}:assistant`,
    type: "tool",
    callID: message.shellID,
    tool: "bash",
    state,
  }
}

function assistantMessage(sessionID: string, parentID: string, message: SessionMessageAssistant): AssistantMessage {
  const kind = message.error?.type.toLowerCase() ?? ""
  const error = message.error
    ? kind.includes("abort") || kind.includes("interrupt")
      ? { name: "MessageAbortedError" as const, data: { message: message.error.message } }
      : { name: "UnknownError" as const, data: { message: message.error.message } }
    : undefined
  return {
    id: message.id,
    sessionID,
    role: "assistant",
    time: { created: message.time.created, completed: message.time.completed },
    error,
    parentID,
    modelID: message.model.id,
    providerID: message.model.providerID,
    variant: message.model.variant,
    mode: message.agent,
    agent: message.agent,
    path: { cwd: "", root: "" },
    cost: message.cost ?? 0,
    tokens: message.tokens ?? emptyTokens,
    finish: message.finish,
  }
}

function assistantParts(sessionID: string, message: SessionMessageAssistant): Part[] {
  const ordinals = { text: 0, reasoning: 0 }
  return message.content.flatMap((content): Part[] => {
    if (content.type === "text") {
      const part = textPart(sessionID, message.id, ordinals.text++, content.text)
      return content.text.trim() ? [part] : []
    }
    if (content.type === "reasoning") {
      const part: Part = {
        id: partID(message.id, "reasoning", ordinals.reasoning++),
        sessionID,
        messageID: message.id,
        type: "reasoning",
        text: content.text,
        time: { start: content.time?.created ?? message.time.created, end: content.time?.completed },
      }
      return content.text.trim() ? [part] : []
    }
    return [toolPart(sessionID, message.id, content)]
  })
}

function textPart(sessionID: string, messageID: string, ordinal: number, text: string, synthetic?: boolean): Part {
  return { id: partID(messageID, "text", ordinal), sessionID, messageID, type: "text", text, synthetic }
}

function toolPart(sessionID: string, messageID: string, tool: SessionMessageAssistantTool): ToolPart {
  return {
    id: tool.id,
    sessionID,
    messageID,
    type: "tool",
    callID: tool.id,
    tool: tool.name,
    state: toolState(sessionID, messageID, tool),
  }
}

function toolState(sessionID: string, messageID: string, tool: SessionMessageAssistantTool): ToolPart["state"] {
  const start = tool.time.ran ?? tool.time.created
  const state = tool.state
  if (state.status === "streaming") {
    const value = parseJson(state.input)
    return { status: "pending", input: toolInput(tool.name, record(value) ? value : {}), raw: state.input }
  }
  if (state.status === "running") {
    return {
      status: "running",
      input: toolInput(tool.name, state.input),
      metadata: toolMetadata(tool.name, state.metadata ?? {}),
      time: { start },
    }
  }
  if (state.status === "error") {
    return {
      status: "error",
      input: toolInput(tool.name, state.input),
      error: state.error.message,
      metadata: toolMetadata(tool.name, state.metadata ?? {}),
      time: { start, end: tool.time.completed ?? start },
    }
  }
  const attachments = state.content.flatMap((item, index): FilePart[] =>
    item.type === "file"
      ? [
          {
            id: `${tool.id}:file:${index}`,
            sessionID,
            messageID,
            type: "file",
            mime: item.mime,
            filename: item.name ?? undefined,
            url: item.uri,
          },
        ]
      : [],
  )
  return {
    status: "completed",
    input: toolInput(tool.name, state.input),
    output: state.content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n"),
    title: tool.name,
    metadata: toolMetadata(tool.name, state.metadata ?? {}),
    time: { start, end: tool.time.completed ?? start },
    attachments: attachments.length ? attachments : undefined,
  }
}
