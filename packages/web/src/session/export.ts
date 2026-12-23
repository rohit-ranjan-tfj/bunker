// Saves one conversation as a Markdown file, built in the browser from the stored messages.

import type { SessionInfo } from "@opencode/client"
import type { Client } from "@/server/client"

type Stored = {
  readonly type: string
  readonly text?: string
  readonly content?: readonly { readonly type: string; readonly text?: string; readonly name?: string }[]
}

export function toMarkdown(session: SessionInfo, messages: readonly Stored[]) {
  const title = session.title?.trim() || "Untitled"
  const body = messages.flatMap((message) => {
    if (message.type === "user" && message.text) return [`## You\n\n${message.text.trim()}`]
    if (message.type !== "assistant") return []
    const text = (message.content ?? [])
      .flatMap((part) => {
        if (part.type === "text" && part.text?.trim()) return [part.text.trim()]
        if (part.type === "tool" && part.name) return [`_Used the ${part.name} tool._`]
        return []
      })
      .join("\n\n")
    return text ? [`## Bunker\n\n${text}`] : []
  })
  const date = new Date(session.time.created).toLocaleString()
  return `# ${title}\n\n_${date}_\n\n${body.join("\n\n")}\n`
}

export async function exportSession(client: Client, session: SessionInfo) {
  const messages = (await client.api.session.context({ sessionID: session.id })) as readonly Stored[]
  const blob = new Blob([toMarkdown(session, messages)], { type: "text/markdown" })
  const link = document.createElement("a")
  link.href = URL.createObjectURL(blob)
  link.download = `${(session.title?.trim() || "conversation").replace(/[^\p{L}\p{N} _-]+/gu, "").slice(0, 60) || "conversation"}.md`
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}
