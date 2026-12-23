import { createMemo, createSignal, For, Show } from "solid-js"
import { useClient } from "@/server/client"
import { useData } from "@/server/data"
import { SessionView } from "@/session/view"

export function Shell() {
  const client = useClient()
  const data = useData()
  const [selected, setSelected] = createSignal<string>()

  const sessions = createMemo(() =>
    data.session
      .list()
      .filter((session) => !session.parentID && !session.time.archived)
      .toSorted((a, b) => b.time.updated - a.time.updated),
  )

  function newChat() {
    setSelected(undefined)
  }

  return (
    <div class="bk-shell">
      <aside class="bk-rail" aria-label="Navigation">
        <div class="bk-brand">
          <div class="bk-brand-mark" aria-hidden="true" />
          Bunker
        </div>
        <nav class="bk-nav">
          <button type="button" class="bk-nav-item" aria-current={selected() ? undefined : "page"} onClick={newChat}>
            New chat
          </button>
        </nav>
        <div class="bk-section">Recent</div>
        <div class="bk-list">
          <For each={sessions()}>
            {(session) => (
              <button
                type="button"
                class="bk-row"
                aria-current={selected() === session.id ? "page" : undefined}
                onClick={() => setSelected(session.id)}
              >
                {session.title?.trim() || "Untitled"}
              </button>
            )}
          </For>
          <Show when={data.sessions.ready() && sessions().length === 0}>
            <div class="bk-status">No conversations yet</div>
          </Show>
        </div>
        <div class="bk-status" role="status">
          <span class="bk-dot" data-status={client.connection.status()} aria-hidden="true" />
          {client.connection.status() === "connected" ? "Local server connected" : "Reconnecting to local server"}
        </div>
      </aside>
      <main class="bk-main">
        <SessionView sessionID={selected()} onCreated={setSelected} />
      </main>
    </div>
  )
}
