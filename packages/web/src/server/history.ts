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

/** The excerpt to show for a result: the first match that is in the conversation and not the title. */
export function excerpt(result: HistoryResult) {
  return result.matches
    .find((match) => match.type !== "title")
    ?.snippet.replace(/\s+/g, " ")
    .trim()
}
