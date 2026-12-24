// The inbox: reminders that came due and what scheduled tasks produced, newest first. Opening an item marks it
// read; a task's item leads back to the conversation or swarm run it came from.

import { Markdown } from "@bunker/session-ui/markdown"
// What a result may hold besides words: diagrams, charts and pictures are drawn by these.
import "@/session/embeds"
import { createMemo, createSignal, For, Show } from "solid-js"
import type { InboxItem } from "@/hub/client"
import { useHub } from "@/hub/store"
import { clock, dayGroup, describeError, shortDate } from "@/lib/format"
import { Icon, type IconName } from "@/shell/icons"
import { navigate } from "@/shell/route"

const icons: Record<InboxItem["kind"], IconName> = { reminder: "bell", result: "check", failure: "close" }
const kinds: Record<InboxItem["kind"], string> = {
  reminder: "Reminder",
  result: "Task finished",
  failure: "Task did not finish",
}

const lateness = (ms: number) => {
  const minutes = Math.round(ms / 60_000)
  if (minutes < 90) return `${minutes} minutes`
  const hours = Math.round(minutes / 60)
  return hours < 36 ? `${hours} hours` : `${Math.round(hours / 24)} days`
}

const sessionPane = (agent: string) => (agent === "work" ? "work" : agent === "code" ? "code" : "chat")

/** A passing note when something arrives, shown over any pane. Click it to open the inbox. */
export function InboxToast() {
  const hub = useHub()
  const [shown, setShown] = createSignal<InboxItem>()
  const state: { timer?: ReturnType<typeof setTimeout> } = {}
  const hide = () => {
    clearTimeout(state.timer)
    setShown(undefined)
  }
  hub.on((event) => {
    if (event.type !== "inbox.updated" || !event.arrived) return
    hub.clearArrived()
    clearTimeout(state.timer)
    setShown(event.arrived)
    state.timer = setTimeout(hide, 9_000)
  })
  return (
    <Show when={shown()}>
      {(item) => (
        <div class="bk-toast" data-kind={item().kind} role="status">
          <button
            type="button"
            class="bk-toast-body"
            onClick={() => {
              hide()
              navigate({ pane: "inbox", id: item().id })
            }}
          >
            <Icon name={icons[item().kind]} size={15} />
            <span>
              <small>{kinds[item().kind]}</small>
              <strong class="bk-truncate">{item().title}</strong>
            </span>
          </button>
          <button type="button" class="bk-icon-button" aria-label="Dismiss" onClick={hide}>
            <Icon name="close" size={13} />
          </button>
        </div>
      )}
    </Show>
  )
}

export function InboxPane(props: { onToggleSidebar: () => void; open?: string }) {
  const hub = useHub()
  const api = hub.api.inbox
  const [problem, setProblem] = createSignal<string>()
  const [chosen, setChosen] = createSignal<string | undefined>(props.open)
  const items = () => hub.inbox().items
  const apply = (work: ReturnType<typeof api.info>) =>
    work.then(hub.setInbox).catch((cause: unknown) => setProblem(describeError(cause)))

  const groups = createMemo(() => {
    const now = Date.now()
    return items().reduce<{ name: string; items: InboxItem[] }[]>((found, item) => {
      const name = dayGroup(item.at, now)
      const last = found.at(-1)
      if (last?.name === name) return [...found.slice(0, -1), { name, items: [...last.items, item] }]
      return [...found, { name, items: [item] }]
    }, [])
  })

  function toggle(item: InboxItem) {
    const opening = chosen() !== item.id
    setChosen(opening ? item.id : undefined)
    if (opening && !item.read) void apply(api.read({ id: item.id }))
  }

  // An item opened from a note on screen counts as read too.
  const first = items().find((item) => item.id === props.open)
  if (first && !first.read) void apply(api.read({ id: first.id }))

  return (
    <>
      <header class="bk-header">
        <button type="button" class="bk-icon-button" aria-label="Toggle sidebar" onClick={props.onToggleSidebar}>
          <Icon name="sidebar" />
        </button>
        <h1 class="bk-header-title">Inbox</h1>
        <Show when={hub.inbox().unread > 0}>
          <span class="bk-header-note">{hub.inbox().unread} new</span>
        </Show>
        <span class="bk-header-spacer" />
        <Show when={hub.inbox().unread > 0}>
          <button type="button" class="bk-chip" data-quiet="" onClick={() => void apply(api.read({ all: true }))}>
            Mark all read
          </button>
        </Show>
        <Show when={items().some((item) => item.read)}>
          <button type="button" class="bk-chip" data-quiet="" onClick={() => void apply(api.remove({ read: true }))}>
            Clear read
          </button>
        </Show>
      </header>

      <div class="bk-page">
        <div class="bk-page-inner bk-inbox">
          <Show when={problem()}>
            <div class="bk-error" role="alert">
              <span>{problem()}</span>
              <button type="button" class="bk-icon-button" aria-label="Dismiss" onClick={() => setProblem(undefined)}>
                <Icon name="close" size={14} />
              </button>
            </div>
          </Show>

          <Show when={items().length === 0}>
            <div class="bk-empty">
              <Icon name="inbox" size={22} />
              <p>Nothing here yet.</p>
              <p class="bk-faint">Reminders arrive here when they are due, and so does what scheduled tasks produce.</p>
              <button
                type="button"
                class="bk-button"
                data-variant="quiet"
                onClick={() => navigate({ pane: "automations" })}
              >
                Set a reminder or schedule a task
              </button>
            </div>
          </Show>

          <For each={groups()}>
            {(group) => (
              <section>
                <h2 class="bk-section-title">{group.name}</h2>
                <ul class="bk-inbox-list">
                  <For each={group.items}>
                    {(item) => (
                      <li class="bk-inbox-item" data-kind={item.kind} data-unread={item.read ? undefined : ""}>
                        <button
                          type="button"
                          class="bk-inbox-row"
                          aria-expanded={chosen() === item.id}
                          onClick={() => toggle(item)}
                        >
                          <span class="bk-inbox-icon">
                            <Icon name={icons[item.kind]} size={14} />
                          </span>
                          <span class="bk-inbox-title">
                            <strong class="bk-truncate">{item.title}</strong>
                            <small>
                              {kinds[item.kind]}
                              <Show when={item.late}>{(late) => ` · ${lateness(late())} late`}</Show>
                              <Show when={item.refused?.length}>
                                {(count) => ` · ${count()} request${count() === 1 ? "" : "s"} refused`}
                              </Show>
                            </small>
                          </span>
                          <span class="bk-inbox-time">
                            {group.name === "Today" ? clock(item.at) : `${shortDate(item.at)}, ${clock(item.at)}`}
                          </span>
                        </button>
                        <Show when={chosen() === item.id}>
                          <div class="bk-inbox-open">
                            <Show when={item.late}>
                              {(late) => (
                                <p class="bk-faint">
                                  This was due {lateness(late())} earlier; Bunker was not running, or was busy, then.
                                </p>
                              )}
                            </Show>
                            <Show when={item.body}>
                              {(body) => (
                                <div class="bk-inbox-body">
                                  <Markdown text={body()} />
                                </div>
                              )}
                            </Show>
                            <Show when={item.refused?.length}>
                              <div class="bk-inbox-refused">
                                <strong>Asked for and refused, because nobody was there to allow it</strong>
                                <ul>
                                  <For each={item.refused}>{(line) => <li>{line}</li>}</For>
                                </ul>
                              </div>
                            </Show>
                            <div class="bk-inbox-actions">
                              <Show when={item.session}>
                                {(session) => (
                                  <button
                                    type="button"
                                    class="bk-button"
                                    data-variant="quiet"
                                    onClick={() => navigate({ pane: sessionPane(session().agent), id: session().id })}
                                  >
                                    Open the conversation
                                  </button>
                                )}
                              </Show>
                              <Show when={item.swarm}>
                                {(id) => (
                                  <button
                                    type="button"
                                    class="bk-button"
                                    data-variant="quiet"
                                    onClick={() => navigate({ pane: "swarms", id: id() })}
                                  >
                                    Open the swarm run
                                  </button>
                                )}
                              </Show>
                              <button
                                type="button"
                                class="bk-button"
                                data-variant="quiet"
                                onClick={() =>
                                  void apply(api.read({ id: item.id, read: false })).then(() => setChosen(undefined))
                                }
                              >
                                Mark unread
                              </button>
                              <button
                                type="button"
                                class="bk-button"
                                data-variant="quiet"
                                onClick={() => void apply(api.remove({ id: item.id }))}
                              >
                                Delete
                              </button>
                            </div>
                          </div>
                        </Show>
                      </li>
                    )}
                  </For>
                </ul>
              </section>
            )}
          </For>
        </div>
      </div>
    </>
  )
}
