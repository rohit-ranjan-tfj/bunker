// Settings, "This Mac": the disk the MLX engine has filled with the start of recent conversations, and a way
// to have it back.

import type { EngineCache } from "@bunker/hub/api"
import { createSignal, Show } from "solid-js"
import { useHub } from "@/hub/store"
import { bytes, describeError } from "@/lib/format"

export function CacheRow() {
  const hub = useHub()
  const [cache, setCache] = createSignal<EngineCache>()
  const [clearing, setClearing] = createSignal(false)
  const [problem, setProblem] = createSignal<string>()
  void hub.api
    .get<EngineCache>("/engines/cache")
    .then(setCache)
    .catch(() => undefined)

  const clear = () => {
    setClearing(true)
    setProblem(undefined)
    void hub.api
      .delete<EngineCache>("/engines/cache")
      .then(setCache, (cause: unknown) => setProblem(describeError(cause)))
      .finally(() => setClearing(false))
  }

  return (
    <Show when={cache()}>
      {(current) => (
        <div class="bk-setting">
          <div>
            <span class="bk-setting-name">Conversation cache</span>
            <span class="bk-setting-help">
              {bytes(current().bytes)} of disk; the engine keeps it to about {bytes(current().limitBytes, 0)}. It lets a
              long conversation carry on without being read again from the top. Clearing it frees the space; the model
              in memory is unloaded and the next reply in an old conversation starts slower.
            </span>
            <Show when={problem()}>
              <span class="bk-setting-help" role="alert">
                {problem()}
              </span>
            </Show>
          </div>
          <button
            type="button"
            class="bk-button"
            data-variant="quiet"
            disabled={clearing() || current().bytes === 0}
            onClick={clear}
          >
            {clearing() ? "Clearing" : "Clear"}
          </button>
        </div>
      )}
    </Show>
  )
}
