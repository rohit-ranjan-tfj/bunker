// Which model a session uses. A new session takes the pane's last choice; an existing one keeps its own.

import type { SessionInfo } from "@opencode/client"
import { createMemo, createSignal } from "solid-js"
import { needNowBytes, type Hub, type LocalModel } from "@/hub/store"
import type { SessionPane } from "@/shell/route"

/** The provider id local models are served under. */
export const providerID = "bunker"

const key = (pane: SessionPane) => `bunker.model.${pane}`

/**
 * The model to start with when the user has not chosen: their default; else the one already in memory, which
 * answers with no wait; else the largest that fits in the memory other apps leave free right now.
 */
export function fallbackModel(hub: Hub): LocalModel | undefined {
  const all = hub.chatModels()
  const real = all.filter((model) => model.engine !== "fake")
  const usable = real.length > 0 ? real : all
  const roomy = usable.filter((model) => needNowBytes(model) <= hub.freeNowBytes())
  const bySize = (list: LocalModel[]) => list.toSorted((a, b) => b.bytes - a.bytes)
  return (
    usable.find((model) => model.id === hub.settings().defaultModel) ??
    usable.find((model) => model.id === hub.loaded()?.id) ??
    bySize(roomy.filter((model) => model.engine === "omlx"))[0] ??
    bySize(roomy)[0] ??
    bySize(usable.filter((model) => model.plan.fit === "fits")).at(-1) ??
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
