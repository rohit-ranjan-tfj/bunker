// Where the user is: a pane, and optionally one thing inside it. Kept in the URL fragment so reload, back and
// forward work, and so the server never sees which conversation is open.

import { createSignal } from "solid-js"

export const paneIDs = [
  "chat",
  "work",
  "code",
  "images",
  "swarms",
  "arena",
  "browser",
  "knowledge",
  "automations",
  "inbox",
  "maintain",
  "library",
  "settings",
] as const

export type PaneID = (typeof paneIDs)[number]

export type Route = { readonly pane: PaneID; readonly id?: string }

/** Panes whose items are sessions of the agent harness. */
export const sessionPanes = ["chat", "work", "code", "maintain"] as const
export type SessionPane = (typeof sessionPanes)[number]

export function isSessionPane(pane: PaneID): pane is SessionPane {
  return (sessionPanes as readonly string[]).includes(pane)
}

export function parseRoute(fragment: string): Route {
  const [pane, id] = fragment.replace(/^#\/?/, "").split("/")
  if (!(paneIDs as readonly string[]).includes(pane ?? "")) return { pane: "chat" }
  return { pane: pane as PaneID, ...(id ? { id: decodeURIComponent(id) } : {}) }
}

export function formatRoute(route: Route) {
  return `#/${route.pane}${route.id ? `/${encodeURIComponent(route.id)}` : ""}`
}

const [route, setRoute] = createSignal<Route>(parseRoute(location.hash))

addEventListener("hashchange", () => setRoute(parseRoute(location.hash)))

export { route }

export function navigate(next: Route, options?: { replace?: boolean }) {
  const target = formatRoute(next)
  if (target === location.hash) return
  if (options?.replace) history.replaceState(null, "", target)
  else history.pushState(null, "", target)
  setRoute(next)
}
