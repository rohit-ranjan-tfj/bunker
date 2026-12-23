// Which model a session uses. A new session takes the pane's last choice; an existing one keeps its own.

import type { SessionInfo } from "@opencode/client"
import { createMemo, createSignal } from "solid-js"
import type { Hub, LocalModel } from "@/hub/store"
import type { SessionPane } from "@/shell/route"

/** The provider id local models are served under. */
export const providerID = "bunker"

const key = (pane: SessionPane) => `bunker.model.${pane}`

/** The model to start with when the user has not chosen: their default, else the largest that fits in memory. */
export function fallbackModel(hub: Hub): LocalModel | undefined {
  const usable = hub.chatModels()
  return (
    usable.find((model) => model.id === hub.settings().defaultModel) ??
    usable.filter((model) => model.plan.fit === "fits").toSorted((a, b) => b.bytes - a.bytes)[0] ??
    usable[0]
  )
}

export function createModelChoice(hub: Hub, pane: () => SessionPane, session: () => SessionInfo | undefined) {
  const [picked, setPicked] = createSignal<Record<string, string | undefined>>({})
  const remembered = (name: SessionPane) => picked()[name] ?? localStorage.getItem(key(name)) ?? undefined

  const current = createMemo(() => {
    const own = session()?.model
    if (own?.providerID === providerID) return hub.model(own.id) ?? fallbackModel(hub)
    return hub.chatModels().find((model) => model.id === remembered(pane())) ?? fallbackModel(hub)
  })

  return {
    current,
    /** Remember a choice for new sessions in this pane. */
    remember(id: string) {
      localStorage.setItem(key(pane()), id)
      setPicked((value) => ({ ...value, [pane()]: id }))
    },
  }
}
