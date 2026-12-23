// The always-visible reading of this Mac: memory in use, and which model holds it.

import { createMemo, Show } from "solid-js"
import { useHub } from "@/hub/store"
import { memory, speed } from "@/lib/format"
import { useClient } from "@/server/client"
import { Icon } from "./icons"
import { navigate } from "./route"

export function Meter() {
  const hub = useHub()
  const client = useClient()
  const total = () => hub.status.system.memoryBytes
  const used = () => Math.min(hub.sample().usedBytes, total())
  const percent = () => Math.round((used() / total()) * 100)
  const level = () =>
    hub.sample().pressure === "critical" ? "danger" : hub.sample().pressure === "warn" ? "warning" : "ok"
  const state = createMemo(() => {
    const engines = hub.engines()
    if (engines?.loading)
      return { label: "Loading", detail: hub.model(engines.loading.id)?.name ?? engines.loading.id, busy: true }
    // Something other than a language model holds the memory; its label says what, as a whole phrase.
    if (engines?.claim) return { label: engines.claim.label, detail: undefined, busy: false }
    const loaded = hub.loaded()
    if (!loaded) return { label: "No model in memory", detail: undefined, busy: false }
    return { label: loaded.name, detail: undefined, busy: (engines?.loaded?.active ?? 0) > 0 }
  })
  const offline = () => client.connection.status() !== "connected"

  return (
    <button
      type="button"
      class="bk-meter"
      onClick={() => navigate({ pane: "library" })}
      aria-label="Memory and loaded model"
    >
      <div class="bk-meter-row">
        <span class="bk-meter-label">
          <Icon name="memory" size={14} />
          Memory
        </span>
        <span class="bk-meter-value">
          {memory(used())} of {memory(total(), 0)}
        </span>
      </div>
      <div class="bk-meter-track" role="img" aria-label={`${percent()} percent of memory in use`}>
        <div class="bk-meter-fill" data-level={level()} style={{ width: `${percent()}%` }} />
      </div>
      <div class="bk-meter-row">
        <span class="bk-meter-model" data-busy={state().busy ? "" : undefined}>
          <span
            class="bk-dot"
            data-status={offline() ? "offline" : hub.loaded() || state().busy ? "connected" : "idle"}
            aria-hidden="true"
          />
          <span class="bk-truncate">
            {offline() ? "Reconnecting" : state().label}
            <Show when={state().detail}> {state().detail}</Show>
          </span>
        </span>
        <Show when={hub.loaded() && speed(hub.usage()?.tokensPerSecond)}>
          {(value) => <span class="bk-meter-value">{value()}</span>}
        </Show>
      </div>
    </button>
  )
}
