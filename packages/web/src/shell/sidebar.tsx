// The sidebar: history for the session panes, a short description for the others.

import type { SessionInfo } from "@opencode/client"
import { MenuV2 } from "@bunker/kit/v2/menu-v2"
import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  Match,
  on,
  onCleanup,
  Show,
  Switch,
} from "solid-js"
import { dayGroup, describeError, folderName } from "@/lib/format"
import { useClient } from "@/server/client"
import { useData } from "@/server/data"
import { excerpt, searchHistory } from "@/server/history"
import { exportSession } from "@/session/export"
import { Icon } from "./icons"
import { newLabel, paneInfo, sessionPane } from "./panes"
import { isSessionPane, navigate, route, type SessionPane } from "./route"

export function Sidebar() {
  return (
    <Switch fallback={<About />}>
      <Match when={isSessionPane(route().pane) && (route().pane as SessionPane)} keyed>
        {(pane) => <History pane={pane} />}
      </Match>
    </Switch>
  )
}

function About() {
  const info = () => paneInfo(route().pane)
  return (
    <div class="bk-side-body">
      <div class="bk-side-head">
        <h2>{info().label}</h2>
      </div>
      <p class="bk-side-note">{info().summary}</p>
    </div>
  )
}

const pinned = (session: SessionInfo) => session.metadata?.pinned === true

function History(props: { pane: SessionPane }) {
  const data = useData()
  const client = useClient()
  const [query, setQuery] = createSignal("")
  const [renaming, setRenaming] = createSignal<string>()
  // Deleting a conversation cannot be undone, so the row asks first.
  const [doomed, setDoomed] = createSignal<string>()
  const [problem, setProblem] = createSignal<string>()

  const sessions = createMemo(() =>
    data.session
      .list()
      .filter((session) => !session.time.archived && sessionPane(session) === props.pane)
      .toSorted((a, b) => b.time.updated - a.time.updated),
  )
  // Titles filter as you type; the words inside conversations are searched a moment after you stop.
  const [settled, setSettled] = createSignal("")
  createEffect(
    on(query, (value) => {
      const timer = setTimeout(() => setSettled(value.trim()), 220)
      onCleanup(() => clearTimeout(timer))
    }),
  )
  const [found] = createResource(
    () => (settled().length >= 2 ? settled() : undefined),
    (text) => searchHistory(client, text, 20).catch(() => []),
  )
  const excerpts = createMemo(
    () =>
      new Map(
        (query().trim() ? (found.latest ?? []) : []).flatMap((result) => {
          const text = excerpt(result, query())
          return text ? [[result.sessionID, text] as const] : []
        }),
      ),
  )
  const matching = createMemo(() => {
    const needle = query().trim().toLowerCase()
    if (!needle) return sessions()
    const inside = excerpts()
    return sessions().filter(
      (session) =>
        (session.title ?? "").toLowerCase().includes(needle) ||
        session.location.directory.toLowerCase().includes(needle) ||
        inside.has(session.id),
    )
  })
  const groups = createMemo(() => {
    const now = Date.now()
    const order: string[] = []
    const byName = new Map<string, SessionInfo[]>()
    matching().forEach((session) => {
      const name = pinned(session) ? "Pinned" : dayGroup(session.time.updated, now)
      if (!byName.has(name)) {
        byName.set(name, [])
        order.push(name)
      }
      byName.get(name)?.push(session)
    })
    return order
      .toSorted((a, b) => Number(b === "Pinned") - Number(a === "Pinned"))
      .map((name) => ({ name, sessions: byName.get(name) ?? [] }))
  })

  const guard = (work: Promise<unknown>) => {
    setProblem(undefined)
    void work.catch((cause: unknown) => setProblem(describeError(cause)))
  }

  function rename(session: SessionInfo, title: string) {
    setRenaming(undefined)
    const next = title.trim()
    if (!next || next === session.title) return
    guard(client.api.session.update({ sessionID: session.id, title: next }))
  }

  function togglePin(session: SessionInfo) {
    guard(
      client.api.session.update({
        sessionID: session.id,
        metadata: { ...session.metadata, pinned: !pinned(session) },
      }),
    )
  }

  function remove(session: SessionInfo) {
    if (route().id === session.id) navigate({ pane: props.pane }, { replace: true })
    guard(client.api.session.remove({ sessionID: session.id }).then(() => data.session.forget(session.id)))
  }

  return (
    <div class="bk-side-body">
      <div class="bk-side-head">
        <h2>{paneInfo(props.pane).label}</h2>
        <button
          type="button"
          class="bk-icon-button"
          aria-label={newLabel[props.pane]}
          title={newLabel[props.pane]}
          onClick={() => navigate({ pane: props.pane })}
        >
          <Icon name="edit" />
        </button>
      </div>
      <label class="bk-search">
        <Icon name="search" size={14} />
        <input
          type="search"
          placeholder="Search history"
          aria-label="Search history"
          value={query()}
          onInput={(event) => setQuery(event.currentTarget.value)}
        />
      </label>
      <Show when={problem()}>
        <p class="bk-side-problem" role="alert">
          {problem()}
        </p>
      </Show>
      <div class="bk-list" role="list">
        <For each={groups()}>
          {(group) => (
            <>
              <div class="bk-list-heading">{group.name}</div>
              <For each={group.sessions}>
                {(session) => (
                  <div
                    class="bk-row"
                    role="listitem"
                    data-current={route().id === session.id ? "" : undefined}
                    data-running={data.session.status(session.id) === "running" ? "" : undefined}
                  >
                    <Show
                      when={renaming() === session.id}
                      fallback={
                        <button
                          type="button"
                          class="bk-row-main"
                          aria-current={route().id === session.id ? "page" : undefined}
                          onClick={() => navigate({ pane: props.pane, id: session.id })}
                          onDblClick={() => setRenaming(session.id)}
                        >
                          <span class="bk-row-title bk-truncate">{session.title?.trim() || "Untitled"}</span>
                          <Show
                            when={excerpts().get(session.id)}
                            fallback={
                              <Show when={props.pane !== "chat"}>
                                <span class="bk-row-sub bk-truncate">{folderName(session.location.directory)}</span>
                              </Show>
                            }
                          >
                            {(text) => <span class="bk-row-sub bk-row-excerpt">{text()}</span>}
                          </Show>
                        </button>
                      }
                    >
                      <input
                        class="bk-row-input"
                        aria-label="Title"
                        value={session.title ?? ""}
                        ref={(element) => queueMicrotask(() => element.select())}
                        onBlur={(event) => rename(session, event.currentTarget.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") event.currentTarget.blur()
                          if (event.key === "Escape") setRenaming(undefined)
                        }}
                      />
                    </Show>
                    <Show when={doomed() === session.id}>
                      <div class="bk-row-confirm" role="alertdialog" aria-label="Delete this conversation?">
                        <span class="bk-truncate">Delete for good?</span>
                        <button
                          type="button"
                          class="bk-button"
                          data-variant="quiet"
                          onClick={() => setDoomed(undefined)}
                        >
                          Keep
                        </button>
                        <button
                          type="button"
                          class="bk-button"
                          data-variant="danger"
                          ref={(element) => queueMicrotask(() => element.focus())}
                          onClick={() => {
                            setDoomed(undefined)
                            remove(session)
                          }}
                          onKeyDown={(event) => event.key === "Escape" && setDoomed(undefined)}
                        >
                          Delete
                        </button>
                      </div>
                    </Show>
                    <span class="bk-row-spinner" aria-hidden="true" />
                    <MenuV2 gutter={4} placement="bottom-start">
                      <MenuV2.Trigger class="bk-row-menu" aria-label={`Actions for ${session.title ?? "Untitled"}`}>
                        <Icon name="dots" />
                      </MenuV2.Trigger>
                      <MenuV2.Portal>
                        <MenuV2.Content>
                          <MenuV2.Item onSelect={() => setRenaming(session.id)}>Rename</MenuV2.Item>
                          <MenuV2.Item onSelect={() => togglePin(session)}>
                            {pinned(session) ? "Unpin" : "Pin"}
                          </MenuV2.Item>
                          <MenuV2.Item onSelect={() => guard(exportSession(client, session))}>
                            Export as Markdown
                          </MenuV2.Item>
                          <MenuV2.Separator />
                          <MenuV2.Item onSelect={() => setDoomed(session.id)}>Delete</MenuV2.Item>
                        </MenuV2.Content>
                      </MenuV2.Portal>
                    </MenuV2>
                  </div>
                )}
              </For>
            </>
          )}
        </For>
        <Show when={data.sessions.ready() && matching().length === 0}>
          <p class="bk-side-note">{query() ? "Nothing matches that search." : "Nothing here yet."}</p>
        </Show>
      </div>
    </div>
  )
}
