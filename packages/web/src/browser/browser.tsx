// Browser: a separate Chromium that agents operate while you watch. The page is shown live; you can take over
// at any moment (to sign in, say) and hand it back. A task gives a goal to a model that then drives the tab.

import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show } from "solid-js"
import type { BrowserApproval, BrowserInfo, BrowserInput, BrowserSettings, BrowserTask } from "@/hub/client"
import { useHub } from "@/hub/store"
import { describeError } from "@/lib/format"
import { Icon } from "@/shell/icons"
import { navigate } from "@/shell/route"

const question = (approval: BrowserApproval) => {
  const request = approval.request
  if (request.kind === "navigate") return { title: `Open ${request.site}?`, detail: request.url }
  if (request.kind === "submit")
    return { title: `Send this form (${request.control})?`, detail: `It goes to ${request.target}` }
  return { title: `Download ${request.filename}?`, detail: request.url }
}

const modes: { value: BrowserSettings["mode"]; label: string }[] = [
  { value: "ask", label: "Ask before each new site" },
  { value: "allow-listed", label: "Only sites on the allow list" },
  { value: "open", label: "Any public site" },
]

const taskStatus: Record<BrowserTask["status"], string> = {
  running: "Working",
  done: "Done",
  stopped: "Stopped",
  failed: "Could not finish",
  "needs-user": "Needs you",
}

/** What the browser knows, kept current by the hub's events. */
function createBrowserInfo() {
  const hub = useHub()
  const [info, setInfo] = createSignal<BrowserInfo>()
  const [problem, setProblem] = createSignal<string>()
  const refresh = () =>
    hub.api.browser.info().then(
      (next) => (setInfo(next), setProblem(undefined)),
      (cause: unknown) => void setProblem(describeError(cause)),
    )
  onMount(() => void refresh())
  hub.on((event) => {
    if (event.type === "browser.updated" || event.type === "models.updated") void refresh()
  })
  return { info, setInfo, problem, setProblem, refresh }
}

/**
 * The browser's questions, shown on every pane: an agent in Work may be the one browsing, and it waits until
 * somebody answers.
 */
export function BrowserQuestions() {
  const hub = useHub()
  const state = createBrowserInfo()
  const answer = (approval: BrowserApproval, approved: boolean, remember = false) =>
    void hub.api.browser.answer(approval.id, approved, remember).catch(() => state.refresh())
  return (
    <For each={state.info()?.approvals ?? []}>
      {(approval) => (
        <div class="bk-ask" role="alertdialog" aria-label={question(approval).title}>
          <Icon name="browser" size={16} />
          <div class="bk-ask-text">
            <strong>{question(approval).title}</strong>
            <span class="bk-truncate" title={question(approval).detail}>
              {question(approval).detail}
            </span>
          </div>
          <button type="button" class="bk-button" data-variant="quiet" onClick={() => answer(approval, false)}>
            Deny
          </button>
          <Show when={approval.request.kind === "navigate"}>
            <button type="button" class="bk-button" data-variant="quiet" onClick={() => answer(approval, true, true)}>
              Always allow
            </button>
          </Show>
          <button type="button" class="bk-button" onClick={() => answer(approval, true)}>
            Allow once
          </button>
        </div>
      )}
    </For>
  )
}

export function BrowserPane(props: { onToggleSidebar: () => void }) {
  const hub = useHub()
  const api = hub.api.browser
  const state = createBrowserInfo()
  const [selected, setSelected] = createSignal<string>()
  const [address, setAddress] = createSignal("")
  const [picture, setPicture] = createSignal<{ url: string; width: number; height: number }>()
  const [goal, setGoal] = createSignal("")
  const [settingsOpen, setSettingsOpen] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  let view: HTMLDivElement | undefined
  let addressBox: HTMLInputElement | undefined

  const guard = <Result,>(work: Promise<Result>) => {
    state.setProblem(undefined)
    return work.catch((cause: unknown) => {
      state.setProblem(describeError(cause))
      return undefined
    })
  }

  const sessions = () => state.info()?.sessions ?? []
  const session = createMemo(() => sessions().find((item) => item.id === selected()) ?? sessions()[0])
  const task = createMemo(() => {
    const current = session()
    return current && (state.info()?.tasks ?? []).find((item) => item.session === current.id)
  })
  const mine = () => session()?.controller === "user"

  // The address bar follows the page, except while it is being typed in.
  createEffect(() => {
    const url = session()?.url ?? ""
    if (document.activeElement !== addressBox) setAddress(url === "about:blank" ? "" : url)
  })

  // The live view: a picture is fetched when the hub says there is a newer one, and every few seconds anyway,
  // which also tells the hub that somebody is still watching.
  const live = { after: 0, loading: false, again: false }
  async function pull() {
    const id = session()?.id
    if (!id || document.hidden) return
    if (live.loading) return void (live.again = true)
    live.loading = true
    const frame = await api.frame(id, live.after).catch(() => undefined)
    live.loading = false
    if (frame && id === session()?.id) {
      live.after = frame.at
      const previous = picture()
      setPicture({ url: URL.createObjectURL(frame.blob), width: frame.width, height: frame.height })
      if (previous) URL.revokeObjectURL(previous.url)
    }
    if (!live.again) return
    live.again = false
    void pull()
  }
  createEffect(
    on(
      () => session()?.id,
      () => {
        live.after = 0
        const previous = picture()
        setPicture(undefined)
        if (previous) URL.revokeObjectURL(previous.url)
        void pull()
      },
    ),
  )
  hub.on((event) => {
    if (event.type === "browser.frame" && event.session === session()?.id) void pull()
  })
  const keepWatching = setInterval(() => void pull(), 2500)
  onCleanup(() => {
    clearInterval(keepWatching)
    const current = picture()
    if (current) URL.revokeObjectURL(current.url)
  })

  async function newTab(url?: string) {
    setBusy(true)
    const opened = await guard(api.open(url))
    setBusy(false)
    if (!opened) return
    await state.refresh()
    setSelected(opened.id)
    if (!url) addressBox?.focus()
  }

  async function go() {
    const typed = address().trim()
    if (!typed) return
    addressBox?.blur()
    const current = session()
    if (!current) return newTab(/^[a-z][a-z0-9+.-]*:/i.test(typed) ? typed : `https://${typed}`)
    const result = await guard(api.go(current.id, typed))
    if (result && !result.ok) state.setProblem(result.message)
  }

  async function startTask() {
    const text = goal().trim()
    if (!text || busy()) return
    setBusy(true)
    const started = await guard(api.start({ goal: text, session: session()?.id }))
    setBusy(false)
    if (!started) return
    setGoal("")
    await state.refresh()
    setSelected(started.session)
  }

  // Take-over: what you do on the picture is sent to the page at the matching point.
  // One at a time and in order: keys that overtook each other would arrive as a different word.
  const queue = { last: Promise.resolve() as Promise<unknown> }
  const send = (input: BrowserInput) => {
    const id = session()?.id
    if (!id || !mine()) return
    queue.last = queue.last.then(() => api.input(id, input).catch(() => undefined))
  }
  const point = (event: MouseEvent) => {
    const shown = picture()
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect()
    return {
      x: Math.round(((event.clientX - box.left) / box.width) * (shown?.width ?? 1280)),
      y: Math.round(((event.clientY - box.top) / box.height) * (shown?.height ?? 720)),
    }
  }
  const wheel = { deltaX: 0, deltaY: 0, x: 0, y: 0, timer: undefined as ReturnType<typeof setTimeout> | undefined }
  function onWheel(event: WheelEvent) {
    if (!mine()) return
    event.preventDefault()
    Object.assign(wheel, point(event), { deltaX: wheel.deltaX + event.deltaX, deltaY: wheel.deltaY + event.deltaY })
    wheel.timer ??= setTimeout(() => {
      send({ type: "wheel", x: wheel.x, y: wheel.y, deltaX: wheel.deltaX, deltaY: wheel.deltaY })
      Object.assign(wheel, { deltaX: 0, deltaY: 0, timer: undefined })
    }, 60)
  }
  function onKey(event: KeyboardEvent) {
    if (!mine() || event.isComposing) return
    // Copy, paste and the like stay with this app; paste arrives through the paste event below.
    if ((event.metaKey || event.ctrlKey) && ["c", "v", "x", "r", "l", "t", "w"].includes(event.key.toLowerCase()))
      return
    event.preventDefault()
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey)
      return send({ type: "text", text: event.key })
    if (["Shift", "Control", "Alt", "Meta"].includes(event.key)) return
    const chord = [
      event.ctrlKey && "Control",
      event.altKey && "Alt",
      event.metaKey && "Meta",
      event.shiftKey && "Shift",
    ]
      .filter(Boolean)
      .concat(event.key)
      .join("+")
    send({ type: "key", key: chord })
  }

  const setControl = (owner: "user" | "agent") => {
    const id = session()?.id
    if (!id) return
    void guard(api.control(id, owner)).then(() => owner === "user" && view?.focus())
  }

  const patch = (change: Partial<BrowserSettings>) =>
    void guard(api.settings(change)).then((next) => next && state.setInfo(next))
  const list = (text: string) =>
    text
      .split(/[\s,]+/)
      .map((item) => item.trim())
      .filter(Boolean)

  return (
    <>
      <header class="bk-header">
        <button type="button" class="bk-icon-button" aria-label="Toggle sidebar" onClick={props.onToggleSidebar}>
          <Icon name="sidebar" />
        </button>
        <h1 class="bk-header-title">Browser</h1>
        <div class="bk-browser-tabs" role="tablist" aria-label="Tabs">
          <For each={sessions()}>
            {(item) => (
              <div class="bk-browser-tab" data-current={item.id === session()?.id ? "" : undefined}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={item.id === session()?.id}
                  class="bk-truncate"
                  title={item.url}
                  onClick={() => setSelected(item.id)}
                >
                  <Show when={item.task}>
                    <span class="bk-dot" data-status="running" aria-hidden="true" />
                  </Show>
                  {item.title || item.label}
                </button>
                <button
                  type="button"
                  aria-label={`Close ${item.title || item.label}`}
                  onClick={() => void guard(api.close(item.id)).then(state.refresh)}
                >
                  <Icon name="close" size={12} />
                </button>
              </div>
            )}
          </For>
          <button
            type="button"
            class="bk-icon-button"
            aria-label="New tab"
            title="New tab"
            disabled={busy() || hub.offline()}
            onClick={() => void newTab()}
          >
            <Icon name="plus" size={14} />
          </button>
        </div>
        <button
          type="button"
          class="bk-button"
          data-variant="quiet"
          aria-expanded={settingsOpen()}
          onClick={() => setSettingsOpen((open) => !open)}
        >
          Site rules
        </button>
      </header>

      <div class="bk-browser">
        <Show when={state.problem()}>
          <div class="bk-error" role="alert">
            <span>{state.problem()}</span>
            <button
              type="button"
              class="bk-icon-button"
              aria-label="Dismiss"
              onClick={() => state.setProblem(undefined)}
            >
              <Icon name="close" size={14} />
            </button>
          </div>
        </Show>

        <Show when={settingsOpen() && state.info()}>
          {(info) => (
            <section class="bk-browser-rules" aria-label="Site rules">
              <label class="bk-swarm-field">
                <span>Where the browser may go</span>
                <select
                  class="bk-select"
                  value={info().settings.mode}
                  onChange={(event) => patch({ mode: event.currentTarget.value as BrowserSettings["mode"] })}
                >
                  <For each={modes}>{(mode) => <option value={mode.value}>{mode.label}</option>}</For>
                </select>
              </label>
              <label class="bk-swarm-field">
                <span>Always allowed</span>
                <textarea
                  rows={2}
                  placeholder="wikipedia.org, *.example.org"
                  value={info().settings.allow.join(", ")}
                  onChange={(event) => patch({ allow: list(event.currentTarget.value) })}
                />
              </label>
              <label class="bk-swarm-field">
                <span>Never allowed</span>
                <textarea
                  rows={2}
                  placeholder="example.com"
                  value={info().settings.block.join(", ")}
                  onChange={(event) => patch({ block: list(event.currentTarget.value) })}
                />
              </label>
              <label class="bk-swarm-field">
                <span>Tasks are driven by</span>
                <select
                  class="bk-select"
                  value={info().settings.driver}
                  onChange={(event) => patch({ driver: event.currentTarget.value as BrowserSettings["driver"] })}
                >
                  <option value="auto">The best one installed</option>
                  <option value="molmoweb" disabled={!info().drivers.molmoweb}>
                    {info().drivers.molmoweb?.name ?? "MolmoWeb (not installed)"}, looking at the screen
                  </option>
                  <option value="snapshot" disabled={!info().drivers.snapshot}>
                    {info().drivers.snapshot?.name ?? "A chat model (none installed)"}, reading the page as text
                  </option>
                </select>
              </label>
              <small class="bk-faint">
                Addresses on your own network and on this Mac are always refused unless you list them. The agent never
                types passwords, codes or card numbers: take over and type them yourself.
              </small>
            </section>
          )}
        </Show>

        <Show when={state.info() && !state.info()?.installed}>
          <div class="bk-empty">
            <div class="bk-empty-icon">
              <Icon name="browser" size={22} />
            </div>
            <h2>The browser is not installed</h2>
            <p>Bunker drives its own copy of Chromium, which was not found in its tools folder.</p>
          </div>
        </Show>

        <Show when={state.info()?.installed}>
          <div class="bk-browser-bar">
            <button
              type="button"
              class="bk-icon-button"
              aria-label="Back"
              disabled={!session()}
              onClick={() => session() && void guard(api.move(session()!.id, "back"))}
            >
              <Icon name="back" size={16} />
            </button>
            <button
              type="button"
              class="bk-icon-button"
              aria-label="Forward"
              disabled={!session()}
              onClick={() => session() && void guard(api.move(session()!.id, "forward"))}
            >
              <Icon name="forward" size={16} />
            </button>
            <button
              type="button"
              class="bk-icon-button"
              aria-label="Reload"
              disabled={!session()}
              onClick={() => session() && void guard(api.move(session()!.id, "reload"))}
            >
              <Icon name="refresh" size={15} />
            </button>
            <form
              class="bk-browser-address"
              onSubmit={(event) => {
                event.preventDefault()
                void go()
              }}
            >
              <input
                ref={addressBox}
                type="text"
                inputMode="url"
                autocomplete="off"
                autocapitalize="off"
                spellcheck={false}
                aria-label="Address"
                placeholder={hub.offline() ? "Bunker is offline, so the browser is off" : "Type an address"}
                disabled={hub.offline()}
                value={address()}
                onInput={(event) => setAddress(event.currentTarget.value)}
                onFocus={(event) => event.currentTarget.select()}
              />
            </form>
            <Show when={session()}>
              <Show
                when={mine()}
                fallback={
                  <button
                    type="button"
                    class="bk-button"
                    data-variant="quiet"
                    title="Use the page yourself; the agent waits until you hand it back"
                    onClick={() => setControl("user")}
                  >
                    Take over
                  </button>
                }
              >
                <button type="button" class="bk-button" onClick={() => setControl("agent")}>
                  Hand back
                </button>
              </Show>
            </Show>
          </div>

          <div class="bk-browser-body">
            <div
              ref={view}
              class="bk-browser-view"
              data-mine={mine() ? "" : undefined}
              tabIndex={0}
              role="application"
              aria-label={mine() ? "The page. You are in control." : "The page, shown live."}
              onKeyDown={onKey}
              onPaste={(event) => {
                const text = event.clipboardData?.getData("text/plain")
                if (!mine() || !text) return
                event.preventDefault()
                send({ type: "text", text })
              }}
            >
              <Show
                when={picture()}
                fallback={
                  <div class="bk-empty">
                    <div class="bk-empty-icon">
                      <Icon name="browser" size={22} />
                    </div>
                    <h2>{session() ? "Loading the page" : hub.offline() ? "The browser is off" : "No tab open"}</h2>
                    <Show when={!session() && hub.offline()}>
                      <p>The offline lock is on. Turn it off in Settings to use the browser.</p>
                    </Show>
                    <Show when={!session() && !hub.offline()}>
                      <p>
                        Type an address above, or give the browser a task. It is a separate browser with its own
                        sign-ins, not your everyday one.
                      </p>
                    </Show>
                  </div>
                }
              >
                {(shown) => (
                  <img
                    src={shown().url}
                    alt=""
                    draggable={false}
                    style={{ "aspect-ratio": `${shown().width} / ${shown().height}` }}
                    onClick={(event) => {
                      view?.focus()
                      send({ type: "click", ...point(event), count: Math.max(1, event.detail) })
                    }}
                    onContextMenu={(event) => {
                      if (!mine()) return
                      event.preventDefault()
                      send({ type: "click", ...point(event), button: "right" })
                    }}
                    onWheel={onWheel}
                  />
                )}
              </Show>
              <Show when={session() && !mine()}>
                <span class="bk-browser-badge">Watching. Take over to use the page yourself.</span>
              </Show>
            </div>

            <aside class="bk-browser-task" aria-label="Task">
              <form
                onSubmit={(event) => {
                  event.preventDefault()
                  void startTask()
                }}
              >
                <textarea
                  rows={3}
                  placeholder="Give the browser a job, e.g. find the opening hours of the city library"
                  value={goal()}
                  disabled={hub.offline()}
                  onInput={(event) => setGoal(event.currentTarget.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return
                    event.preventDefault()
                    void startTask()
                  }}
                />
                <div class="bk-browser-task-foot">
                  <span class="bk-faint bk-truncate">
                    <Show
                      when={state.info()?.drivers.molmoweb ?? state.info()?.drivers.snapshot}
                      fallback={
                        <button type="button" class="bk-link" onClick={() => navigate({ pane: "library" })}>
                          Install a model first
                        </button>
                      }
                    >
                      {(model) => `Driven by ${model().name}`}
                    </Show>
                  </span>
                  <Show
                    when={task()?.status === "running"}
                    fallback={
                      <button type="submit" class="bk-button" disabled={!goal().trim() || busy() || hub.offline()}>
                        Start
                      </button>
                    }
                  >
                    <button
                      type="button"
                      class="bk-button"
                      data-variant="danger"
                      onClick={() => task() && void guard(api.stop(task()!.id))}
                    >
                      Stop
                    </button>
                  </Show>
                </div>
              </form>

              <Show when={task()}>
                {(current) => (
                  <div class="bk-browser-steps" aria-live="polite">
                    <p class="bk-browser-goal">
                      <span
                        class="bk-dot"
                        data-status={current().status === "needs-user" ? "interrupted" : current().status}
                      />
                      <strong>{taskStatus[current().status]}</strong>
                      <span class="bk-faint bk-truncate" title={current().goal}>
                        {current().goal}
                      </span>
                    </p>
                    <Show when={current().answer}>
                      <p class="bk-browser-answer" data-status={current().status}>
                        {current().answer}
                      </p>
                    </Show>
                    <ol>
                      <For each={current().steps.toReversed()}>
                        {(step) => (
                          <li data-failed={step.ok ? undefined : ""}>
                            <span class="bk-browser-step-action">{step.action ?? "no action"}</span>
                            <Show when={step.thought}>
                              <span class="bk-browser-step-thought">{step.thought}</span>
                            </Show>
                            <Show when={!step.ok}>
                              <span class="bk-browser-step-problem">{step.message}</span>
                            </Show>
                          </li>
                        )}
                      </For>
                    </ol>
                  </div>
                )}
              </Show>
            </aside>
          </div>
        </Show>
      </div>
    </>
  )
}
