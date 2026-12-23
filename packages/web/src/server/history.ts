// Full-text search over every conversation, served by the core's own index.

import type { Client } from "./client"

export type HistoryMatch = {
  readonly messageID?: string
  readonly type: string
  readonly time: string
  readonly snippet: string
}

export type HistoryResult = {
  readonly sessionID: string
  readonly title: string
  readonly directory: string
  readonly updated: string
  readonly matches: readonly HistoryMatch[]
}

/** Sessions whose title or text matches, best first. An index that is still being built answers with nothing. */
export async function searchHistory(client: Client, query: string, limit = 12): Promise<HistoryResult[]> {
  const response = await client.fetch(
    `/api/experimental/history/search?${new URLSearchParams({ query, limit: String(limit) })}`,
  )
  if (!response.ok) return []
  const body = (await response.json()) as { data?: HistoryResult[] }
  return body.data ?? []
}

/** Markdown marks are dropped: an excerpt is read as one line of plain text. */
const plain = (text: string) =>
  text
    .replace(/[*`|]+/g, " ")
    .replace(/(^|\s)#{1,6}(?=\s)/g, " ")
    .replace(/-{3,}/g, " ")
    .replace(/\s+/g, " ")
    .trim()

/**
 * The excerpt to show for a result: the first match that is in the conversation and not the title, as plain
 * text. With the searched words it starts a little before the first of them, so the reason for the match is
 * in view even where only a line or two is shown.
 */
export function excerpt(result: HistoryResult, query = "") {
  const snippet = result.matches.find((match) => match.type !== "title")?.snippet
  if (!snippet) return undefined
  const text = plain(snippet)
  const lower = text.toLowerCase()
  const at = query
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word.length > 1)
    .map((word) => lower.indexOf(word))
    .filter((index) => index >= 0)
    .toSorted((a, b) => a - b)
    .at(0)
  if (at === undefined || at < 48) return text
  return `…${text.slice(text.lastIndexOf(" ", at - 24) + 1)}`
}
