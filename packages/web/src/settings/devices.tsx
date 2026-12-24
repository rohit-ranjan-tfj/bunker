// Settings, "Other devices": letting a phone or tablet on the same Wi-Fi open Bunker.
//
// Two steps, each with a code to scan. First the device is told to trust this Mac's certificate, once, so the
// connection is encrypted and the device knows it is talking to this Mac. Then it is paired: a link that signs it
// in, works once, and for five minutes.

import type { AccessInfo } from "@bunker/hub/api"
import { createSignal, For, onCleanup, Show } from "solid-js"
import { useHub } from "@/hub/store"
import { describeError } from "@/lib/format"
import { useClient } from "@/server/client"

type Shown =
  | { readonly kind: "trust"; readonly link: string; readonly svg: string }
  | { readonly kind: "pair"; readonly link: string; readonly svg: string; readonly until: number }

export function DevicesSection() {
  const hub = useHub()
  const client = useClient()
  const [access, setAccess] = createSignal<AccessInfo>()
  const [shown, setShown] = createSignal<Shown>()
  const [problem, setProblem] = createSignal<string>()
  const [left, setLeft] = createSignal(0)
  const load = () =>
    hub.api
      .get<AccessInfo>("/settings/access")
      .then(setAccess)
      .catch(() => undefined)
  void load()

  // The pairing code is taken away the moment its link stops working.
  const tick = setInterval(() => {
    const current = shown()
    if (current?.kind !== "pair") return
    const seconds = Math.round((current.until - Date.now()) / 1000)
    setLeft(Math.max(0, seconds))
    if (seconds <= 0) setShown(undefined)
  }, 1000)
  onCleanup(() => clearInterval(tick))

  const attempt = (work: Promise<unknown>) => {
    setProblem(undefined)
    void work.catch((cause: unknown) => setProblem(describeError(cause)))
  }

  const secure = () => access()?.secure
  const draw = (link: string) => hub.api.post<{ svg: string }>("/settings/access/qr", { text: link })

  /** The page that hands out the certificate. Plain HTTP by address: a device cannot trust anything before this. */
  async function trust() {
    const door = secure()
    const address = door?.addresses[0]
    if (!door || !address) throw new Error("This Mac is not on a home network right now.")
    const link = `http://${address}:${door.setupPort}/`
    setShown({ kind: "trust", link, svg: (await draw(link)).svg })
  }

  /** A one-time sign-in link through the encrypted door, by this Mac's name or by one of its addresses. */
  async function pair(host: string) {
    const door = secure()
    if (!door) return
    const made = await client.api.server.pair()
    const link = `https://${host}:${door.port}/#pair=${encodeURIComponent(made.code)}`
    const drawn = await draw(link)
    setLeft(made.expires_in)
    setShown({ kind: "pair", link, svg: drawn.svg, until: Date.now() + made.expires_in * 1000 })
  }

  /** By name when this Mac has one: the name stays the same when the address changes. */
  const hosts = () => {
    const door = secure()
    return door ? [...(door.name ? [door.name] : []), ...door.addresses] : []
  }

  return (
    <section class="bk-setting-group" aria-labelledby="set-devices">
      <h2 id="set-devices">Other devices</h2>
      <Show when={problem() ?? access()?.problem}>
        {(message) => (
          <div class="bk-error" role="alert">
            <span>{message()}</span>
          </div>
        )}
      </Show>
      <label class="bk-setting">
        <div>
          <span class="bk-setting-name">Open Bunker from devices on this Wi-Fi</span>
          <span class="bk-setting-help">
            A phone or tablet on the same network can then use Bunker in its browser. The connection is encrypted, and a
            device also needs a pairing code from here or your Bunker password. The Mac may ask once whether to accept
            incoming connections: allow it.
          </span>
        </div>
        <input
          type="checkbox"
          class="bk-switch"
          role="switch"
          checked={access()?.lan ?? false}
          disabled={!access()}
          onChange={(event) => {
            setShown(undefined)
            attempt(hub.api.put<AccessInfo>("/settings/access", { lan: event.currentTarget.checked }).then(setAccess))
          }}
        />
      </label>
      <Show when={access()?.active ? secure() : undefined}>
        {(door) => (
          <>
            <div class="bk-setting">
              <div>
                <span class="bk-setting-name">1. Make the device trust this Mac</span>
                <span class="bk-setting-help">
                  <Show when={door().addresses.length > 0} fallback="This Mac is not on a home network right now.">
                    Once per device. The code opens a page on the device with Bunker's certificate and the steps to
                    install it. Until that is done, the device's browser warns that the connection is not private.
                  </Show>
                </span>
              </div>
              <div class="bk-device-buttons">
                <button
                  type="button"
                  class="bk-button"
                  disabled={door().addresses.length === 0}
                  onClick={() => attempt(trust())}
                >
                  Show a code
                </button>
              </div>
            </div>
            <Show when={shown()?.kind === "trust" ? shown() : undefined}>
              {(current) => (
                <div class="bk-device-pair" role="status">
                  {/* eslint-disable-next-line solid/no-innerhtml -- an SVG drawn by Bunker's own server from a link */}
                  <div class="bk-device-code" innerHTML={current().svg} aria-label="Certificate page" role="img" />
                  <div>
                    <p>Scan this with the device's camera, or type the address into its browser:</p>
                    <p class="bk-device-link">{current().link}</p>
                    <p>
                      The certificate is called <b>{door().label}</b>. Before trusting it on the device, check that its
                      SHA-256 fingerprint there matches this one:
                    </p>
                    <p class="bk-device-link">{door().fingerprint}</p>
                    <p class="bk-faint">
                      It can only vouch for this Mac on your home network, never for a site on the internet. To send the
                      file yourself instead, for example by AirDrop:{" "}
                      <button
                        type="button"
                        class="bk-link"
                        onClick={() => attempt(hub.api.post("/settings/access/reveal"))}
                      >
                        show it in the Finder
                      </button>
                    </p>
                    <button type="button" class="bk-link" onClick={() => setShown(undefined)}>
                      Hide the code
                    </button>
                  </div>
                </div>
              )}
            </Show>
            <div class="bk-setting">
              <div>
                <span class="bk-setting-name">2. Pair the device</span>
                <span class="bk-setting-help">
                  <Show when={hosts().length > 0} fallback="This Mac is not on a home network right now.">
                    Shows a code to scan with the device's camera. It signs that device in, works once, and for five
                    minutes.
                  </Show>
                </span>
              </div>
              <div class="bk-device-buttons">
                <button
                  type="button"
                  class="bk-button"
                  disabled={hosts().length === 0}
                  onClick={() => attempt(pair(hosts()[0] ?? ""))}
                >
                  Show a code
                </button>
              </div>
            </div>
            <Show when={shown()?.kind === "pair" ? shown() : undefined}>
              {(current) => (
                <div class="bk-device-pair" role="status">
                  {/* eslint-disable-next-line solid/no-innerhtml -- an SVG drawn by Bunker's own server from a link */}
                  <div class="bk-device-code" innerHTML={current().svg} aria-label="Pairing code" role="img" />
                  <div>
                    <p>Scan this with the device's camera, or type the address into its browser:</p>
                    <p class="bk-device-link">{current().link}</p>
                    <p class="bk-faint">
                      Works once. {Math.floor(left() / 60)}:{String(left() % 60).padStart(2, "0")} left.
                      <Show when={door().name}>
                        <For each={door().addresses}>
                          {(address) => (
                            <>
                              {" "}
                              If the device cannot find this Mac by name:{" "}
                              <button type="button" class="bk-link" onClick={() => attempt(pair(address))}>
                                use {address} instead
                              </button>
                            </>
                          )}
                        </For>
                      </Show>
                    </p>
                    <button type="button" class="bk-link" onClick={() => setShown(undefined)}>
                      Hide the code
                    </button>
                  </div>
                </div>
              )}
            </Show>
          </>
        )}
      </Show>
    </section>
  )
}
