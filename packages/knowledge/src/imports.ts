// Reading the conversation exports of ChatGPT and Claude (the `conversations.json` inside the archive each
// service sends) into one plain shape, and writing each conversation out as a Markdown file.

export type Turn = { readonly role: "user" | "assistant"; readonly text: string; readonly at?: number }

export type Conversation = {
  readonly id: string
  readonly title: string
  readonly created: number
  readonly updated: number
  readonly turns: readonly Turn[]
}

export type Export = { readonly from: "chatgpt" | "claude"; readonly conversations: Conversation[] }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value)
const text = (value: unknown) => (typeof value === "string" ? value : "")
/** Seconds or milliseconds since 1970, or an ISO date, as milliseconds. */
const time = (value: unknown) => {
  if (typeof value === "number" && Number.isFinite(value)) return Math.round(value < 1e11 ? value * 1000 : value)
  if (typeof value === "string") return Date.parse(value) || 0
  return 0
}

/** ChatGPT keeps a tree of messages (edits make branches); the conversation is the path to the current leaf. */
function chatgptTurns(item: Record<string, unknown>): Turn[] {
  const mapping = isRecord(item.mapping) ? item.mapping : {}
  const nodes = Object.values(mapping).filter(isRecord)
  const byId = new Map(nodes.map((node) => [text(node.id), node]))
  const path: Record<string, unknown>[] = []
  const seen = new Set<string>()
  const walk = { id: text(item.current_node) }
  while (walk.id && byId.has(walk.id) && !seen.has(walk.id)) {
    seen.add(walk.id)
    const node = byId.get(walk.id)!
    path.unshift(node)
    walk.id = text(node.parent)
  }
  // With no leaf named, the messages in the order they were written.
  const ordered =
    path.length > 0
      ? path
      : nodes.toSorted(
          (a, b) =>
            time(isRecord(a.message) ? a.message.create_time : 0) -
            time(isRecord(b.message) ? b.message.create_time : 0),
        )
  return ordered.flatMap((node): Turn[] => {
    const message = isRecord(node.message) ? node.message : undefined
    if (!message) return []
    const role = isRecord(message.author) ? text(message.author.role) : ""
    if (role !== "user" && role !== "assistant") return []
    const content = isRecord(message.content) ? message.content : {}
    const parts = Array.isArray(content.parts) ? content.parts : []
    const body = [...parts.map((part) => (typeof part === "string" ? part : "")), text(content.text)]
      .filter((part) => part.trim())
      .join("\n\n")
      .trim()
    if (!body) return []
    const at = time(message.create_time)
    return [{ role, text: body, ...(at ? { at } : {}) }]
  })
}

function claudeTurns(item: Record<string, unknown>): Turn[] {
  const messages = Array.isArray(item.chat_messages) ? item.chat_messages.filter(isRecord) : []
  return messages.flatMap((message): Turn[] => {
    const sender = text(message.sender)
    const role = sender === "human" ? "user" : sender === "assistant" ? "assistant" : undefined
    if (!role) return []
    const parts = Array.isArray(message.content) ? message.content.filter(isRecord) : []
    const fromParts = parts
      .filter((part) => part.type === "text")
      .map((part) => text(part.text))
      .join("\n\n")
    const body = (text(message.text) || fromParts).trim()
    if (!body) return []
    const at = time(message.created_at)
    return [{ role, text: body, ...(at ? { at } : {}) }]
  })
}

/** Reads the parsed `conversations.json` of either service. Throws when it is neither. */
export function parseExport(data: unknown): Export {
  const list = Array.isArray(data) ? data.filter(isRecord) : []
  const first = list[0]
  if (!first) throw new Error("This file has no conversations in it.")
  const from = "mapping" in first ? "chatgpt" : "chat_messages" in first ? "claude" : undefined
  if (!from) throw new Error("This does not look like a ChatGPT or Claude export.")
  const conversations = list.flatMap((item, index): Conversation[] => {
    const turns = from === "chatgpt" ? chatgptTurns(item) : claudeTurns(item)
    if (turns.length === 0) return []
    const created = time(from === "chatgpt" ? item.create_time : item.created_at) || turns[0]?.at || 0
    const updated = time(from === "chatgpt" ? item.update_time : item.updated_at) || created
    const id = text(item.conversation_id) || text(item.id) || text(item.uuid) || `conversation-${index + 1}`
    const title = (text(from === "chatgpt" ? item.title : item.name) || turns[0].text.split("\n")[0])
      .trim()
      .slice(0, 120)
    return [{ id, title: title || "Untitled", created, updated, turns }]
  })
  return { from, conversations }
}

const service = { chatgpt: "ChatGPT", claude: "Claude" } as const

const day = (at: number) => (at ? new Date(at).toISOString().slice(0, 10) : "undated")

/** A steady, readable file name: the day, the title, and a few characters of the id to keep names apart. */
export function fileName(conversation: Conversation) {
  const slug =
    conversation.title
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "untitled"
  const tail = conversation.id.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "0"
  return `${day(conversation.created)}-${slug}-${tail}.md`
}

export function conversationMarkdown(conversation: Conversation, from: Export["from"]) {
  const head = `# ${conversation.title}\n\n_${service[from]} conversation, ${day(conversation.created)}_`
  const body = conversation.turns
    .map((turn) => `## ${turn.role === "user" ? "You" : service[from]}\n\n${turn.text}`)
    .join("\n\n")
  return `${head}\n\n${body}\n`
}
