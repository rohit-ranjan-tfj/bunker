// Settings, "Other devices": letting a phone or tablet on the same Wi-Fi open Bunker, and pairing one with a
// code to scan. The code holds a link that works once and for five minutes.

import type { AccessInfo } from "@bunker/hub/api"
import { createSignal, For, onCleanup, Show } from "solid-js"
import { useHub } from "@/hub/store"
import { describeError } from "@/lib/format"
import { useClient } from "@/server/client"

type Pairing = { readonly link: string; readonly svg: string; readonly until: number }

export function DevicesSection() {
  const hub = useHub()
  const client = useClient()
  const [access, setAccess] = createSignal<AccessInfo>()
  const [pairing, setPairing] = createSignal<Pairing>()
  const [problem, setProblem] = createSignal<string>()
  const [restarting, setRestarting] = createSignal(false)
  const [left, setLeft] = createSignal(0)
  const load = () =>
    hub.api
      .get<AccessInfo>("/settings/access")
      .then(setAccess)
      .catch(() => undefined)
  void load()

  // The code is taken away the moment its link stops working.
  const tick = setInterval(() => {
    const current = pairing()
    if (!current) return
    const seconds = Math.round((current.until - Date.now()) / 1000)
    setLeft(Math.max(0, seconds))
    if (seconds <= 0) setPairing(undefined)
  }, 1000)
  onCleanup(() => clearInterval(tick))

  const attempt = (work: Promise<unknown>) => {
    setProblem(undefined)
    void work.catch((cause: unknown) => setProblem(describeError(cause)))
  }

  async function pair(address: string) {
    const made = await client.api.server.pair()
    const link = `http://${address}:${access()?.port ?? 4096}/#pair=${encodeURIComponent(made.code)}`
    const drawn = await hub.api.post<{ svg: string }>("/settings/access/qr", { text: link })
    setLeft(made.expires_in)
    setPairing({ link, svg: drawn.svg, until: Date.now() + made.expires_in * 1000 })
  }

  async function restart() {
    setRestarting(true)
    await hub.api.post("/restart")
    // The old server answers for a moment longer; after that, the first answer is from the new one.
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
    await sleep(3000)
    const deadline = Date.now() + 60_000
    const back = async (): Promise<AccessInfo | undefined> => {
      const info = await hub.api.get<AccessInfo>("/settings/access").catch(() => undefined)
      if (info || Date.now() > deadline) return info
      await sleep(1500)
      return back()
    }
    const info = await back()
    setRestarting(false)
    if (!info) throw new Error("Bunker did not come back within a minute. Start it again with bin/bunker start.")
    setAccess(info)
  }

  return (
    <section class="bk-setting-group" aria-labelledby="set-devices">
      <h2 id="set-devices">Other devices</h2>
      <Show when={problem()}>
        <div class="bk-error" role="alert">
          <span>{problem()}</span>
        </div>
      </Show>
      <label class="bk-setting">
        <div>
          <span class="bk-setting-name">Open Bunker from devices on this Wi-Fi</span>
          <span class="bk-setting-help">
            A phone or tablet on the same network can then use Bunker in its browser, once you pair it below. The
            connection is not encrypted, so switch this on only on a network you trust. The Mac may ask once whether to
            accept incoming connections: allow it.
          </span>
        </div>
        <input
          type="checkbox"
          class="bk-switch"
          role="switch"
          checked={access()?.lan ?? false}
          disabled={!access()}
          onChange={(event) => {
            setPairing(undefined)
            attempt(hub.api.put<AccessInfo>("/settings/access", { lan: event.currentTarget.checked }).then(setAccess))
          }}
        />
      </label>
      <Show when={access()?.restartNeeded}>
        <div class="bk-setting">
          <div>
            <span class="bk-setting-name">Restart to apply</span>
            <span class="bk-setting-help">
              <Show
                when={access()?.canRestart}
                fallback="Stop Bunker and start it again with bin/bunker start for this to take effect."
              >
                {access()?.lan
                  ? "Bunker starts listening on the network after a restart."
                  : "Bunker stops listening on the network after a restart."}{" "}
                Anything a model is doing right now is stopped.
              </Show>
            </span>
          </div>
          <Show when={access()?.canRestart}>
            <button type="button" class="bk-button" disabled={restarting()} onClick={() => attempt(restart())}>
              {restarting() ? "Restarting…" : "Restart Bunker"}
            </button>
          </Show>
        </div>
      </Show>
      <Show when={access()?.active && access()?.lan}>
        <div class="bk-setting">
          <div>
            <span class="bk-setting-name">Pair a device</span>
            <span class="bk-setting-help">
              <Show
                when={(access()?.addresses.length ?? 0) > 0}
                fallback="This Mac is not on a home network right now."
              >
                Shows a code to scan with the device's camera. It works once, and for five minutes.
              </Show>
            </span>
          </div>
          <div class="bk-device-buttons">
            <For each={access()?.addresses}>
              {(address) => (
                <button type="button" class="bk-button" onClick={() => attempt(pair(address))}>
                  {(access()?.addresses.length ?? 0) > 1 ? `Pair on ${address}` : "Show a code"}
                </button>
              )}
            </For>
          </div>
        </div>
        <Show when={pairing()}>
          {(current) => (
            <div class="bk-device-pair" role="status">
              {/* eslint-disable-next-line solid/no-innerhtml -- an SVG drawn by Bunker's own server from a link */}
              <div class="bk-device-code" innerHTML={current().svg} aria-label="Pairing code" role="img" />
              <div>
                <p>Scan this with the device's camera, or type the address into its browser:</p>
                <p class="bk-device-link">{current().link}</p>
                <p class="bk-faint">
                  Works once. {Math.floor(left() / 60)}:{String(left() % 60).padStart(2, "0")} left.
                </p>
                <button type="button" class="bk-link" onClick={() => setPairing(undefined)}>
                  Hide the code
                </button>
              </div>
            </div>
          )}
        </Show>
      </Show>
    </section>
  )
}
