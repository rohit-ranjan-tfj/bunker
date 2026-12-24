// Settings, "Apple Reminders and Calendar": connecting Bunker to the two apps, and what it may do with them.
// The permission itself is macOS's to give: "Connect" only makes macOS ask, and the user answers its dialog.

import type { AppleAccess, AppleInfo } from "@bunker/hub/api"
import { createSignal, For, Show } from "solid-js"
import { useHub } from "@/hub/store"
import { describeError } from "@/lib/format"

type Kind = "reminders" | "calendar"

const settingsPlace: Record<Kind, string> = { reminders: "Reminders", calendar: "Calendars" }

/** What macOS has said, in words for the row. */
function standing(access: AppleAccess, kind: Kind) {
  if (access === "allowed") return "Connected."
  if (access === "undetermined") return "Not connected. Connect makes macOS ask you; choose Allow there."
  if (access === "unknown") return "Bunker could not find out."
  return `macOS is not allowing it. Change that in System Settings, Privacy & Security, ${settingsPlace[kind]}, Bunker.`
}

export function AppleSection() {
  const hub = useHub()
  const [info, setInfo] = createSignal<AppleInfo>()
  const [problem, setProblem] = createSignal<string>()
  const [asking, setAsking] = createSignal<Kind>()
  const failed = (cause: unknown) => setProblem(describeError(cause))
  void hub.api.get<AppleInfo>("/apple").then(setInfo).catch(failed)

  function connect(kind: Kind) {
    setProblem(undefined)
    setAsking(kind)
    void hub.api
      .post<AppleInfo>("/apple/connect", { what: kind })
      .then(setInfo)
      .catch(failed)
      .finally(() => setAsking(undefined))
  }

  function change(patch: { mirror?: boolean; read?: boolean; list?: string }) {
    setProblem(undefined)
    void hub.api.put<AppleInfo>("/apple", patch).then(setInfo).catch(failed)
  }

  const row = (kind: Kind, name: string, access: () => AppleAccess) => (
    <div class="bk-setting">
      <div>
        <span class="bk-setting-name">{name}</span>
        <span class="bk-setting-help">
          {asking() === kind ? "macOS is asking you now. Choose Allow in its dialog." : standing(access(), kind)}
        </span>
      </div>
      <Show when={access() === "undetermined"}>
        <button type="button" class="bk-button" disabled={asking() !== undefined} onClick={() => connect(kind)}>
          {asking() === kind ? "Waiting…" : "Connect"}
        </button>
      </Show>
    </div>
  )

  return (
    <section class="bk-setting-group" aria-labelledby="set-apple">
      <h2 id="set-apple">Apple Reminders and Calendar</h2>
      <Show when={problem()}>
        <div class="bk-error" role="alert">
          <span>{problem()}</span>
        </div>
      </Show>
      <Show when={info()} fallback={<p class="bk-field-help">Asking this Mac…</p>}>
        {(current) => (
          <Show
            when={current().available}
            fallback={
              <p class="bk-field-help">
                This needs Bunker's Mac app, because macOS gives this permission to an app. Build it with{" "}
                <code>bin/bunker app</code>, then come back here.
              </p>
            }
          >
            {row("reminders", "Reminders", () => current().reminders)}
            {row("calendar", "Calendar", () => current().calendar)}
            <label class="bk-setting">
              <div>
                <span class="bk-setting-name">Copy Bunker's reminders into Apple Reminders</span>
                <span class="bk-setting-help">
                  A reminder you set in Bunker also appears in Reminders, and so on your phone if Reminders is in
                  iCloud. Cancel it in Bunker and the copy goes too. Ticking it off on the phone does not change Bunker.
                  Switching this off removes the copies that are still to come.
                  {current().copied > 0 ? ` ${current().copied} copied now.` : ""}
                </span>
              </div>
              <input
                type="checkbox"
                class="bk-switch"
                role="switch"
                checked={current().settings.mirror}
                onChange={(event) => change({ mirror: event.currentTarget.checked })}
              />
            </label>
            <Show when={current().lists.length > 0}>
              <label class="bk-setting">
                <div>
                  <span class="bk-setting-name">List for the copies</span>
                  <span class="bk-setting-help">Which list in Reminders new copies go to.</span>
                </div>
                <select
                  class="bk-select"
                  value={current().settings.list}
                  onChange={(event) => change({ list: event.currentTarget.value })}
                >
                  <option value="">
                    {current().defaultList
                      ? `Reminders' own choice (${current().defaultList})`
                      : "Reminders' own choice"}
                  </option>
                  <For each={current().lists}>{(list) => <option value={list}>{list}</option>}</For>
                </select>
              </label>
            </Show>
            <label class="bk-setting">
              <div>
                <span class="bk-setting-name">Let agents read what is on</span>
                <span class="bk-setting-help">
                  Asked "what's on tomorrow?", an agent reads your calendar and the reminders that are due. What it
                  reads goes to the model on this Mac and nowhere else.
                </span>
              </div>
              <input
                type="checkbox"
                class="bk-switch"
                role="switch"
                checked={current().settings.read}
                onChange={(event) => change({ read: event.currentTarget.checked })}
              />
            </label>
          </Show>
        )}
      </Show>
    </section>
  )
}
