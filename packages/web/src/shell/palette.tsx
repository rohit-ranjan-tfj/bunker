// The command palette: one box to jump to a pane, start something, flip a setting, or find a conversation.

import { useTheme } from "@bunker/kit/theme/context"
import { createEffect, createMemo, createResource, createSignal, For, on, onCleanup, Show } from "solid-js"
import { Portal } from "solid-js/web"
import { useHub } from "@/hub/store"
import { useClient } from "@/server/client"
import { useData } from "@/server/data"
import { excerpt, searchHistory } from "@/server/history"
import { Icon, type IconName } from "./icons"
import { newLabel, paneInfo, panes, sessionPane } from "./panes"
import { navigate, sessionPanes } from "./route"

const mac = /Mac|iPhone|iPad/.test(navigator.platform)
const mod = mac ? "⌘" : "Ctrl"

/** Shown in Settings, and the single place shortcuts are described. */
export const shortcuts: readonly { readonly label: string; readonly keys: readonly string[] }[] = [
  { label: "Open the command palette", keys: [mod, "K"] },
  { label: "New conversation in this pane", keys: [mod, "Shift", "O"] },
  { label: "Show or hide the sidebar", keys: [mod, "B"] },
  { label: "Send a message", keys: ["Return"] },
  { label: "New line in a message", keys: ["Shift", "Return"] },
  { label: "Commands in a message", keys: ["/"] },
  { label: "Mention a file in a message", keys: ["@"] },
]

type Item = {
  readonly id: string
  readonly group: string
  readonly label: string
  readonly hint?: string
  readonly icon: IconName
  readonly run: () => void
}

export function Palette(props: { open: boolean; onClose: () => void }) {
  const hub = useHub()
  const data = useData()
  const client = useClient()
  const theme = useTheme()
  const [query, setQuery] = createSignal("")
  const [cursor, setCursor] = createSignal(0)
  let input: HTMLInputElement | undefined
  let list: HTMLDivElement | undefined

  createEffect(
    on(
      () => props.open,
      (open) => {
        if (!open) return
        setQuery("")
        setCursor(0)
        queueMicrotask(() => input?.focus())
      },
    ),
  )

  const [settled, setSettled] = createSignal("")
  createEffect(
    on(query, (value) => {
      const timer = setTimeout(() => setSettled(value.trim()), 200)
      onCleanup(() => clearTimeout(timer))
    }),
  )
  const [found] = createResource(
    () => (props.open && settled().length >= 2 ? settled() : undefined),
    (text) => searchHistory(client, text, 8).catch(() => []),
  )

  const actions = createMemo<Item[]>(() => [
    ...sessionPanes.map(
      (pane): Item => ({
        id: `new:${pane}`,
        group: "Start",
        label: newLabel[pane],
        icon: "plus",
        run: () => navigate({ pane }),
      }),
    ),
    ...panes.map(
      (pane): Item => ({
        id: `go:${pane.id}`,
        group: "Go to",
        label: pane.label,
        hint: pane.summary,
        icon: pane.icon,
        run: () => navigate({ pane: pane.id }),
      }),
    ),
    {
      id: "scheme",
      group: "Settings",
      label: theme.mode() === "dark" ? "Switch to light colours" : "Switch to dark colours",
      icon: theme.mode() === "dark" ? "sun" : "moon",
      run: () => theme.setColorScheme(theme.mode() === "dark" ? "light" : "dark"),
    },
    {
      id: "offline",
      group: "Settings",
      label: hub.offline() ? "Turn the offline lock off" : "Turn the offline lock on",
      hint: "Blocks downloads and the browser pane",
      icon: "lock",
      run: () => void hub.setOffline(!hub.offline()).catch(() => undefined),
    },
    ...(hub.loaded()
      ? [
          {
            id: "unload",
            group: "Settings",
            label: `Free memory: put ${hub.loaded()?.name} away`,
            icon: "eject",
            run: () => void hub.api.engines.unload().catch(() => undefined),
          } satisfies Item,
        ]
      : []),
  ])

  const items = createMemo<Item[]>(() => {
    const needle = query().trim().toLowerCase()
    const sessions = data.session
      .list()
      .filter((session) => !session.time.archived && sessionPane(session))
      .toSorted((a, b) => b.time.updated - a.time.updated)
    const open = (id: string) => {
      const session = data.session.get(id)
      const pane = session ? sessionPane(session) : undefined
      navigate({ pane: pane ?? "chat", id })
    }
    if (!needle) {
      return [
        ...actions().filter((item) => item.group === "Start"),
        ...sessions.slice(0, 5).map(
          (session): Item => ({
            id: `session:${session.id}`,
            group: "Recent",
            label: session.title?.trim() || "Untitled",
            hint: paneInfo(sessionPane(session) ?? "chat").label,
            icon: paneInfo(sessionPane(session) ?? "chat").icon,
            run: () => open(session.id),
          }),
        ),
        ...actions().filter((item) => item.group !== "Start"),
      ]
    }
    const titled = sessions.filter((session) => (session.title ?? "").toLowerCase().includes(needle)).slice(0, 6)
    const seen = new Set(titled.map((session) => session.id))
    const inside = (found.latest ?? []).filter(
      (result) => !seen.has(result.sessionID) && data.session.get(result.sessionID) && excerpt(result),
    )
    return [
      ...actions().filter((item) => `${item.label} ${item.hint ?? ""}`.toLowerCase().includes(needle)),
      ...titled.map(
        (session): Item => ({
          id: `session:${session.id}`,
          group: "Conversations",
          label: session.title?.trim() || "Untitled",
          hint: paneInfo(sessionPane(session) ?? "chat").label,
          icon: paneInfo(sessionPane(session) ?? "chat").icon,
          run: () => open(session.id),
        }),
      ),
      ...inside.map(
        (result): Item => ({
          id: `found:${result.sessionID}`,
          group: "Inside conversations",
          label: result.title.trim() || "Untitled",
          hint: excerpt(result, needle),
          icon: "search",
          run: () => open(result.sessionID),
        }),
      ),
    ]
  })

  createEffect(on(items, () => setCursor((value) => Math.min(value, Math.max(0, items().length - 1)))))
  createEffect(
    on(cursor, (index) => list?.querySelector(`[data-index="${index}"]`)?.scrollIntoView({ block: "nearest" })),
  )

  function choose(item: Item | undefined) {
    if (!item) return
    props.onClose()
    item.run()
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault()
      return props.onClose()
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault()
      const count = items().length
      if (count > 0) setCursor((value) => (value + (event.key === "ArrowDown" ? 1 : -1) + count) % count)
      return
    }
    if (event.key === "Enter") {
      event.preventDefault()
      choose(items()[cursor()])
    }
  }

  return (
    <Show when={props.open}>
      <Portal>
        <div class="bk-layer bk-palette-scrim" onMouseDown={props.onClose}>
          <div
            class="bk-palette"
            role="dialog"
            aria-modal="true"
            aria-label="Command palette"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <label class="bk-palette-input">
              <Icon name="search" />
              <input
                ref={input}
                type="text"
                placeholder="Search conversations, panes and commands"
                aria-label="Search conversations, panes and commands"
                aria-controls="bk-palette-list"
                value={query()}
                onInput={(event) => {
                  setQuery(event.currentTarget.value)
                  setCursor(0)
                }}
                onKeyDown={onKeyDown}
              />
              <kbd>Esc</kbd>
            </label>
            <div class="bk-palette-list" id="bk-palette-list" role="listbox" ref={list}>
              <For each={items()}>
                {(item, index) => (
                  <>
                    <Show when={index() === 0 || items()[index() - 1]?.group !== item.group}>
                      <div class="bk-palette-group">{item.group}</div>
                    </Show>
                    <button
                      type="button"
                      role="option"
                      class="bk-palette-item"
                      data-index={index()}
                      aria-selected={cursor() === index()}
                      onMouseMove={() => setCursor(index())}
                      onClick={() => choose(item)}
                    >
                      <Icon name={item.icon} />
                      <span class="bk-palette-label bk-truncate">{item.label}</span>
                      <Show when={item.hint}>
                        <span class="bk-palette-hint bk-truncate">{item.hint}</span>
                      </Show>
                    </button>
                  </>
                )}
              </For>
              <Show when={items().length === 0}>
                <p class="bk-palette-empty">{found.loading ? "Searching" : "Nothing matches."}</p>
              </Show>
            </div>
          </div>
        </div>
      </Portal>
    </Show>
  )
}
