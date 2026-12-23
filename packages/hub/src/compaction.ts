// A conversation that no longer fits the model's context is summarised by the harness to make room. When the
// summary does not make enough room (the fixed parts alone are too large, or one message is), the harness
// summarises again after every turn and nothing else happens: twelve times in a row was seen with a 4B model.
// This notices that pattern and turns the next summary away with a reason the user can act on.

export type Seen = { readonly kind?: string; readonly sessionID?: string }

export const LOOP_MESSAGE =
  "This conversation no longer fits in the model's context, and summarising it did not make room. " +
  "Start a new conversation, or give the model a larger context in Models."

/**
 * `limit` summaries in a row, each after at most one turn of real work, is a loop. A healthy long conversation
 * gets several turns out of each summary.
 */
export function createCompactionGuard(limit = 3, most = 500) {
  const sessions = new Map<string, { turns: number; barren: number }>()

  /** Called for every request. True when this one is a summary that should be turned away. */
  function looping(seen: Seen) {
    if (!seen.sessionID) return false
    const state = sessions.get(seen.sessionID) ?? { turns: 0, barren: 0 }
    // Re-inserting keeps the most recently used conversations when the oldest are dropped.
    sessions.delete(seen.sessionID)
    if (seen.kind !== "compaction") {
      // Titles and other helpers are not the conversation making progress.
      sessions.set(seen.sessionID, seen.kind === "primary" ? { ...state, turns: state.turns + 1 } : state)
      return false
    }
    const barren = state.turns <= 1 ? state.barren + 1 : 0
    sessions.set(seen.sessionID, { turns: 0, barren })
    const oldest = sessions.size > most ? sessions.keys().next().value : undefined
    if (oldest !== undefined) sessions.delete(oldest)
    return barren >= limit
  }

  return { looping }
}
