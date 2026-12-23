// The frame: a narrow rail of panes, a sidebar for the open pane, and the pane itself.

import { TooltipV2 } from "@bunker/kit/v2/tooltip-v2"
import { createEffect, createSignal, For, Match, on, onCleanup, Show, Switch } from "solid-js"
import { useHub } from "@/hub/store"
import { ImagesPane } from "@/images/images"
import { LibraryPane } from "@/library/library"
import { SessionView } from "@/session/view"
import { SettingsPane } from "@/settings/settings"
import { Icon } from "./icons"
import { Meter } from "./meter"
import { Palette } from "./palette"
import { paneInfo, panes } from "./panes"
import { isSessionPane, navigate, route, type PaneID } from "./route"
import { Sidebar } from "./sidebar"
import { BrowserPane, BrowserQuestions } from "@/browser/browser"
import { ArenaPane } from "@/arena/arena"
import { AutomationsPane } from "@/automations/automations"
import { InboxPane, InboxToast } from "@/inbox/inbox"
import { KnowledgePane, MemoryToast } from "@/knowledge/knowledge"
import { SwarmsPane } from "@/swarms/swarms"
import { Soon } from "./soon"

export function Shell() {
  const hub = useHub()
  // On a phone-width window the sidebar is a drawer; this is whether it is open.
  const [drawer, setDrawer] = createSignal(false)
  const [collapsed, setCollapsed] = createSignal(localStorage.getItem("bunker.sidebar") === "collapsed")

  createEffect(on(route, () => setDrawer(false), { defer: true }))
  createEffect(() => localStorage.setItem("bunker.sidebar", collapsed() ? "collapsed" : "open"))

  function open(pane: PaneID) {
    if (route().pane === pane && isSessionPane(pane)) return navigate({ pane })
    navigate({ pane })
  }

  function toggleSidebar() {
    if (matchMedia("(max-width: 860px)").matches) return setDrawer((value) => !value)
    setCollapsed((value) => !value)
  }

  const [palette, setPalette] = createSignal(false)
  function onKey(event: KeyboardEvent) {
    if (!(event.metaKey || event.ctrlKey) || event.altKey) return
    const key = event.key.toLowerCase()
    if (key === "k" && !event.shiftKey) {
      event.preventDefault()
      return setPalette((value) => !value)
    }
    if (key === "b" && !event.shiftKey) {
      event.preventDefault()
      return toggleSidebar()
    }
    if (key === "o" && event.shiftKey && isSessionPane(route().pane)) {
      event.preventDefault()
      navigate({ pane: route().pane })
    }
  }
  addEventListener("keydown", onKey)
  onCleanup(() => removeEventListener("keydown", onKey))

  const group = (name: string) => panes.filter((pane) => pane.group === name)

  return (
    <div class="bk-shell" data-collapsed={collapsed() ? "" : undefined} data-drawer={drawer() ? "" : undefined}>
      <nav class="bk-rail" aria-label="Panes">
        <button type="button" class="bk-rail-brand" aria-label="Bunker" onClick={() => navigate({ pane: "chat" })}>
          <span class="bk-mark" aria-hidden="true" />
        </button>
        <TooltipV2 value="Search and commands" placement="right" gutter={8}>
          <button type="button" class="bk-rail-item" aria-label="Search and commands" onClick={() => setPalette(true)}>
            <Icon name="search" size={18} />
          </button>
        </TooltipV2>
        <div class="bk-rail-divider" />
        <For each={["talk", "make", "manage"]}>
          {(name, index) => (
            <>
              <Show when={index() > 0}>
                <div class={name === "manage" ? "bk-rail-spacer" : "bk-rail-divider"} />
              </Show>
              <For each={group(name)}>
                {(pane) => (
                  <TooltipV2 value={pane.label} placement="right" gutter={8}>
                    <button
                      type="button"
                      class="bk-rail-item"
                      aria-label={pane.label}
                      aria-current={route().pane === pane.id ? "page" : undefined}
                      onClick={() => open(pane.id)}
                    >
                      <Icon name={pane.icon} size={18} />
                      <Show when={pane.id === "inbox" && hub.inbox().unread > 0}>
                        <span class="bk-count">{hub.inbox().unread > 99 ? "99+" : hub.inbox().unread}</span>
                      </Show>
                    </button>
                  </TooltipV2>
                )}
              </For>
            </>
          )}
        </For>
      </nav>

      <aside class="bk-side" aria-label={paneInfo(route().pane).label}>
        <Sidebar />
        <Meter />
      </aside>
      <button
        type="button"
        class="bk-scrim"
        aria-label="Close sidebar"
        tabIndex={-1}
        onClick={() => setDrawer(false)}
      />

      <main class="bk-main">
        <Show when={hub.notice()}>
          {(notice) => (
            <div class="bk-notice" data-level={notice().level} role="status">
              <Icon name={notice().level === "warn" ? "bolt" : "brain"} size={15} />
              <span>{notice().message}</span>
            </div>
          )}
        </Show>
        <BrowserQuestions />
        <Switch fallback={<Soon pane={route().pane} onToggleSidebar={toggleSidebar} />}>
          <Match when={isSessionPane(route().pane)}>
            <SessionView onToggleSidebar={toggleSidebar} />
          </Match>
          <Match when={route().pane === "browser"}>
            <BrowserPane onToggleSidebar={toggleSidebar} />
          </Match>
          <Match when={route().pane === "swarms"}>
            <SwarmsPane onToggleSidebar={toggleSidebar} />
          </Match>
          <Match when={route().pane === "arena"}>
            <ArenaPane onToggleSidebar={toggleSidebar} open={route().id} />
          </Match>
          <Match when={route().pane === "knowledge"}>
            <KnowledgePane onToggleSidebar={toggleSidebar} />
          </Match>
          <Match when={route().pane === "automations"}>
            <AutomationsPane onToggleSidebar={toggleSidebar} />
          </Match>
          <Match when={route().pane === "inbox"}>
            <InboxPane onToggleSidebar={toggleSidebar} open={route().id} />
          </Match>
          <Match when={route().pane === "images"}>
            <ImagesPane onToggleSidebar={toggleSidebar} />
          </Match>
          <Match when={route().pane === "library"}>
            <LibraryPane onToggleSidebar={toggleSidebar} />
          </Match>
          <Match when={route().pane === "settings"}>
            <SettingsPane onToggleSidebar={toggleSidebar} />
          </Match>
        </Switch>
      </main>
      <InboxToast />
      <MemoryToast />
      <Palette open={palette()} onClose={() => setPalette(false)} />
    </div>
  )
}
