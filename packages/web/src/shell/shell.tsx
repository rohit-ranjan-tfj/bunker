// The frame: a narrow rail of panes, a sidebar for the open pane, and the pane itself.

import { TooltipV2 } from "@bunker/kit/v2/tooltip-v2"
import { createEffect, createSignal, For, Match, on, Show, Switch } from "solid-js"
import { LibraryPane } from "@/library/library"
import { SessionView } from "@/session/view"
import { Icon } from "./icons"
import { Meter } from "./meter"
import { paneInfo, panes } from "./panes"
import { isSessionPane, navigate, route, type PaneID } from "./route"
import { Sidebar } from "./sidebar"
import { Soon } from "./soon"

export function Shell() {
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

  const group = (name: string) => panes.filter((pane) => pane.group === name)

  return (
    <div class="bk-shell" data-collapsed={collapsed() ? "" : undefined} data-drawer={drawer() ? "" : undefined}>
      <nav class="bk-rail" aria-label="Panes">
        <button type="button" class="bk-rail-brand" aria-label="Bunker" onClick={() => navigate({ pane: "chat" })}>
          <span class="bk-mark" aria-hidden="true" />
        </button>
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
      <button type="button" class="bk-scrim" aria-label="Close sidebar" tabIndex={-1} onClick={() => setDrawer(false)} />

      <main class="bk-main">
        <Switch fallback={<Soon pane={route().pane} onToggleSidebar={toggleSidebar} />}>
          <Match when={isSessionPane(route().pane)}>
            <SessionView onToggleSidebar={toggleSidebar} />
          </Match>
          <Match when={route().pane === "library"}>
            <LibraryPane onToggleSidebar={toggleSidebar} />
          </Match>
        </Switch>
      </main>
    </div>
  )
}
