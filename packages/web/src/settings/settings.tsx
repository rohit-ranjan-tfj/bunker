// Settings: how Bunker looks, what it may reach, which model answers by default, and facts about this Mac.

import { useTheme } from "@bunker/kit/theme/context"
import type { SandboxInfo } from "@bunker/hub/api"
import { createSignal, For, Show } from "solid-js"
import type { NotificationSettings, WebAccess } from "@/hub/client"
import { useHub } from "@/hub/store"
import { bytes, describeError, memory, tildePath } from "@/lib/format"
import { Icon } from "@/shell/icons"
import { shortcuts } from "@/shell/palette"
import { navigate } from "@/shell/route"
import { UsageSection } from "@/usage/usage"
import { AppleSection } from "./apple"
import { BackupSection } from "./backup"
import { CacheRow } from "./cache"
import { DevicesSection } from "./devices"
import { LockSection } from "./lock"
import { useVoice } from "@/voice/voice"

const schemes = [
  { id: "system", label: "Match the Mac" },
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
] as const

const webChoices: readonly { id: WebAccess; label: string }[] = [
  { id: "off", label: "Off" },
  { id: "ask", label: "Ask every time" },
  { id: "search", label: "Search freely, ask before opening pages" },
  { id: "allow", label: "Search and open pages freely" },
]

const webHelp: Record<WebAccess, string> = {
  off: "Agents have no web search and cannot open web pages.",
  ask: "An agent asks you before each web search and before opening each page.",
  search:
    "An agent may search the web on its own, and asks before opening a page from a site for the first time. A picture search fetches pictures from the pages it finds without asking.",
  allow: "An agent may search the web and open pages without asking.",
}

export function SettingsPane(props: { onToggleSidebar: () => void }) {
  const hub = useHub()
  const voice = useVoice()
  const theme = useTheme()
  const [problem, setProblem] = createSignal<string>()
  const [notifications, setNotifications] = createSignal<NotificationSettings>()
  const [sandbox, setSandbox] = createSignal<SandboxInfo>()
  const loadSandbox = () =>
    void hub.api
      .get<SandboxInfo>("/settings/sandbox")
      .then(setSandbox)
      .catch(() => undefined)
  loadSandbox()
  void hub.api.notifications
    .get()
    .then(setNotifications)
    .catch(() => undefined)
  const guard = (work: Promise<unknown>) => {
    setProblem(undefined)
    void work.catch((cause: unknown) => setProblem(describeError(cause)))
  }
  const home = () => hub.status.userHome
  const system = () => hub.status.system
  const real = () => hub.chatModels().filter((model) => model.engine !== "fake")

  return (
    <>
      <header class="bk-header">
        <button type="button" class="bk-icon-button" aria-label="Toggle sidebar" onClick={props.onToggleSidebar}>
          <Icon name="sidebar" />
        </button>
        <h1 class="bk-header-title">Settings</h1>
      </header>
      <div class="bk-page">
        <div class="bk-page-inner bk-settings">
          <Show when={problem()}>
            <div class="bk-error" role="alert">
              <span>{problem()}</span>
            </div>
          </Show>

          <section class="bk-setting-group" aria-labelledby="set-look">
            <h2 id="set-look">Appearance</h2>
            <div class="bk-setting">
              <div>
                <span class="bk-setting-name">Colours</span>
                <span class="bk-setting-help">Light, dark, or whatever the Mac is using.</span>
              </div>
              <div class="bk-tabs" role="radiogroup" aria-label="Colours">
                <For each={schemes}>
                  {(scheme) => (
                    <button
                      type="button"
                      role="radio"
                      aria-checked={theme.colorScheme() === scheme.id}
                      aria-selected={theme.colorScheme() === scheme.id}
                      onClick={() => theme.setColorScheme(scheme.id)}
                    >
                      {scheme.label}
                    </button>
                  )}
                </For>
              </div>
            </div>
            <label class="bk-setting">
              <div>
                <span class="bk-setting-name">Theme</span>
                <span class="bk-setting-help">The palette for the whole app, code and diffs included.</span>
              </div>
              <select
                class="bk-select"
                value={theme.themeId()}
                onChange={(event) => theme.setTheme(event.currentTarget.value)}
              >
                <For each={theme.ids()}>
                  {(id) => <option value={id}>{id === "oc-2" ? "Bunker" : theme.name(id)}</option>}
                </For>
              </select>
            </label>
          </section>

          <section class="bk-setting-group" aria-labelledby="set-privacy">
            <h2 id="set-privacy">Privacy</h2>
            <label class="bk-setting">
              <div>
                <span class="bk-setting-name">Offline lock</span>
                <span class="bk-setting-help">
                  Blocks everything that would leave this Mac: model search and downloads, web search and pages for
                  agents, and the browser pane. Chat, Work, Code and Images keep working.
                </span>
              </div>
              <input
                type="checkbox"
                class="bk-switch"
                role="switch"
                checked={hub.offline()}
                onChange={(event) => guard(hub.setOffline(event.currentTarget.checked).then(loadSandbox))}
              />
            </label>
            <label class="bk-setting">
              <div>
                <span class="bk-setting-name">Internet for agents</span>
                <span class="bk-setting-help">
                  {hub.offline() ? "Off while the offline lock is on. " : ""}
                  {webHelp[hub.privacy().web]}
                </span>
              </div>
              <select
                class="bk-select"
                disabled={hub.offline()}
                value={hub.privacy().web}
                onChange={(event) => {
                  const choice = webChoices.find((item) => item.id === event.currentTarget.value)
                  if (choice) guard(hub.setPrivacy({ web: choice.id }).then(loadSandbox))
                }}
              >
                <For each={webChoices}>{(choice) => <option value={choice.id}>{choice.label}</option>}</For>
              </select>
            </label>
            <label class="bk-setting">
              <div>
                <span class="bk-setting-name">Search with</span>
                <span class="bk-setting-help">
                  {hub.privacy().services.find((service) => service.id === hub.privacy().search)?.summary ??
                    "The service that answers an agent's web searches."}{" "}
                  It receives the search words and nothing else.
                </span>
              </div>
              <select
                class="bk-select"
                disabled={hub.offline() || hub.privacy().web === "off"}
                value={hub.privacy().search}
                onChange={(event) => guard(hub.setPrivacy({ search: event.currentTarget.value }))}
              >
                <For each={hub.privacy().services}>
                  {(service) => <option value={service.id}>{service.name}</option>}
                </For>
              </select>
            </label>
            <div class="bk-setting">
              <div>
                <span class="bk-setting-name">Where your data lives</span>
                <span class="bk-setting-help">
                  Conversations, models, pictures and logs are files in this folder. Nothing is sent anywhere unless a
                  tool you approve does it.
                </span>
              </div>
              <code class="bk-setting-value">{tildePath(hub.status.home, home())}</code>
            </div>
            <label class="bk-setting">
              <div>
                <span class="bk-setting-name">Confine commands</span>
                <span class="bk-setting-help">
                  <Show
                    when={sandbox()?.available ?? true}
                    fallback="Not available on this computer. Commands are held back by approvals only."
                  >
                    Commands an agent runs can change files only in the conversation's folder, temporary folders and the
                    download caches of common tools. They can never read Bunker's own keys.
                    {sandbox()?.network === "local"
                      ? " With the web off for agents, they also cannot reach the internet."
                      : ""}
                  </Show>
                </span>
              </div>
              <input
                type="checkbox"
                class="bk-switch"
                role="switch"
                checked={sandbox()?.confine ?? true}
                disabled={sandbox()?.available === false}
                onChange={(event) =>
                  guard(
                    hub.api
                      .put<SandboxInfo>("/settings/sandbox", { confine: event.currentTarget.checked })
                      .then(setSandbox),
                  )
                }
              />
            </label>
          </section>

          <DevicesSection />

          <LockSection />

          <BackupSection />

          <section class="bk-setting-group" aria-labelledby="set-notify">
            <h2 id="set-notify">Notifications</h2>
            <label class="bk-setting">
              <div>
                <span class="bk-setting-name">Notifications on this Mac</span>
                <span class="bk-setting-help">
                  Reminders and finished tasks appear as Mac notifications, as well as in the Inbox. They come from the
                  Mac itself, so they show even when this page is closed, as long as Bunker is running.
                </span>
              </div>
              <input
                type="checkbox"
                class="bk-switch"
                role="switch"
                checked={notifications()?.mac ?? true}
                onChange={(event) =>
                  guard(hub.api.notifications.set({ mac: event.currentTarget.checked }).then(setNotifications))
                }
              />
            </label>
          </section>

          <AppleSection />

          <section class="bk-setting-group" aria-labelledby="set-voice">
            <h2 id="set-voice">Voice</h2>
            <div class="bk-setting">
              <div>
                <span class="bk-setting-name">Dictation</span>
                <span class="bk-setting-help">
                  <Show
                    when={voice.info()?.listen}
                    fallback="Needs a speech-to-text model. Parakeet 0.6B (2.5 GB) is in Models."
                  >
                    {(model) => (
                      <>
                        {model().name} turns what you say into text on this Mac. Press the microphone in any message
                        box; attach a recording to have it written out.
                      </>
                    )}
                  </Show>
                </span>
              </div>
              <Show when={!voice.info()?.listen}>
                <button
                  type="button"
                  class="bk-button"
                  data-variant="quiet"
                  onClick={() => navigate({ pane: "library" })}
                >
                  Open Models
                </button>
              </Show>
            </div>
            <div class="bk-setting">
              <div>
                <span class="bk-setting-name">Reading aloud</span>
                <span class="bk-setting-help">
                  <Show
                    when={voice.info()?.speak}
                    fallback="Needs a text-to-speech model. Kokoro 82M (0.4 GB) is in Models."
                  >
                    {(model) => <>{model().name} reads an answer when you press the speaker under it.</>}
                  </Show>
                </span>
              </div>
              <Show
                when={voice.info()?.speak}
                fallback={
                  <button
                    type="button"
                    class="bk-button"
                    data-variant="quiet"
                    onClick={() => navigate({ pane: "library" })}
                  >
                    Open Models
                  </button>
                }
              >
                <div class="bk-voice-row">
                  <select
                    class="bk-select"
                    aria-label="Voice"
                    value={voice.info()?.settings.voice ?? ""}
                    onChange={(event) => guard(voice.saveSettings({ voice: event.currentTarget.value }))}
                  >
                    <For each={voice.info()?.voices}>{(item) => <option value={item.id}>{item.label}</option>}</For>
                  </select>
                  <button
                    type="button"
                    class="bk-button"
                    data-variant="quiet"
                    onClick={() =>
                      voice.speaking() === "sample"
                        ? voice.stop()
                        : void voice.speak("sample", "Hello. This is how I sound when I read an answer to you.")
                    }
                  >
                    {voice.speaking() === "sample" ? "Stop" : "Play a sample"}
                  </button>
                </div>
              </Show>
            </div>
            <Show when={voice.info()?.speak}>
              <label class="bk-setting">
                <div>
                  <span class="bk-setting-name">Reading speed</span>
                  <span class="bk-setting-help">
                    {(voice.info()?.settings.speed ?? 1).toFixed(1)} times the voice's own pace.
                  </span>
                </div>
                <div class="bk-voice-row">
                  <input
                    type="range"
                    min="0.7"
                    max="1.6"
                    step="0.1"
                    value={voice.info()?.settings.speed ?? 1}
                    onChange={(event) => guard(voice.saveSettings({ speed: Number(event.currentTarget.value) }))}
                  />
                </div>
              </label>
            </Show>
          </section>

          <section class="bk-setting-group" aria-labelledby="set-models">
            <h2 id="set-models">Models</h2>
            <label class="bk-setting">
              <div>
                <span class="bk-setting-name">Default model</span>
                <span class="bk-setting-help">
                  What a new conversation starts with. Automatic picks the best one that fits in memory right now.
                </span>
              </div>
              <select
                class="bk-select"
                value={hub.settings().defaultModel ?? ""}
                onChange={(event) => guard(hub.updateEngines({ defaultModel: event.currentTarget.value || undefined }))}
              >
                <option value="">Automatic</option>
                <For each={real()}>
                  {(model) => (
                    <option value={model.id}>
                      {model.name} {model.quant ?? ""}
                    </option>
                  )}
                </For>
              </select>
            </label>
            <label class="bk-setting">
              <div>
                <span class="bk-setting-name">Free memory when idle</span>
                <span class="bk-setting-help">
                  The loaded model is put away after this long without a request, so other apps get the memory back.
                </span>
              </div>
              <select
                class="bk-select"
                value={String(hub.settings().idleUnloadMinutes)}
                onChange={(event) => guard(hub.updateEngines({ idleUnloadMinutes: Number(event.currentTarget.value) }))}
              >
                <For each={[2, 5, 10, 15, 30, 60]}>
                  {(minutes) => <option value={String(minutes)}>After {minutes} minutes</option>}
                </For>
                <option value="0">Never</option>
              </select>
            </label>
          </section>

          <section class="bk-setting-group" aria-labelledby="set-keys">
            <h2 id="set-keys">Keyboard</h2>
            <dl class="bk-keys">
              <For each={shortcuts}>
                {(shortcut) => (
                  <div>
                    <dt>{shortcut.label}</dt>
                    <dd>
                      <For each={shortcut.keys}>{(key) => <kbd>{key}</kbd>}</For>
                    </dd>
                  </div>
                )}
              </For>
            </dl>
          </section>

          <UsageSection />

          <section class="bk-setting-group" aria-labelledby="set-mac">
            <h2 id="set-mac">This Mac</h2>
            <section class="bk-stats">
              <div class="bk-stat">
                <span class="bk-stat-label">Chip</span>
                <span class="bk-stat-value">{system().chip.replace(/^Apple /, "")}</span>
                <span class="bk-stat-note">
                  {system().performanceCores} fast and {system().efficiencyCores} efficient cores
                </span>
              </div>
              <div class="bk-stat">
                <span class="bk-stat-label">Memory</span>
                <span class="bk-stat-value">{memory(system().memoryBytes, 0)}</span>
                <span class="bk-stat-note">{memory(hub.status.modelBudgetBytes)} usable by one model</span>
              </div>
              <div class="bk-stat">
                <span class="bk-stat-label">Disk free</span>
                <span class="bk-stat-value">{bytes(hub.disk().freeBytes)}</span>
                <span class="bk-stat-note">{bytes(hub.status.reserveBytes, 0)} is always kept free</span>
              </div>
            </section>
            <CacheRow />
            <p class="bk-faint">
              Bunker {hub.status.version} on {system().os}. Built on OpenCode, with omlx, llama.cpp and mflux as
              engines.
            </p>
          </section>
        </div>
      </div>
    </>
  )
}
