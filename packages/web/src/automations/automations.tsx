// Automations: reminders, and tasks an agent does by itself at a time, once or on a schedule. What they
// produce arrives in the Inbox. Times are typed the way they are said ("tomorrow 9am"), and the line under the
// form says what Bunker understood before anything is saved.

import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js"
import type { Automation, AutomationInput, AutomationPreview, AutomationsInfo } from "@/hub/client"
import { useHub } from "@/hub/store"
import { describeError, folderName, tildePath } from "@/lib/format"
import { FolderPicker } from "@/session/folder-picker"
import { Icon } from "@/shell/icons"
import { navigate } from "@/shell/route"

type Kind = "remind" | "prompt"
type Agent = "chat" | "work" | "code"

const repeats = [
  { id: "", label: "Does not repeat" },
  { id: "hourly", label: "Every hour" },
  { id: "daily", label: "Every day" },
  { id: "weekdays", label: "Every weekday" },
  { id: "weekly", label: "Every week" },
  { id: "monthly", label: "Every month" },
  { id: "custom", label: "Something else…" },
] as const

const quick = ["in 10 minutes", "in 1 hour", "tonight", "tomorrow 9am", "monday 9am"]

const agents: { id: Agent; label: string; help: string }[] = [
  { id: "chat", label: "Chat", help: "Answers from what it knows and, if allowed, the web. No files." },
  { id: "work", label: "Work", help: "Reads the files in a folder. Changing them needs a yes, so it will not." },
  { id: "code", label: "Code", help: "Reads a project. Edits and commands need a yes, so it will not make them." },
]

/** "Fri, Dec 25, 9:00 AM" */
const moment = (time: number) =>
  new Date(time).toLocaleString([], {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  })

/** "in 3 hours", "in 2 days", "any moment" */
export function until(time: number, now: number) {
  const gap = time - now
  const count = (size: number, name: string) => {
    const value = Math.round(gap / size)
    return `in ${value} ${name}${value === 1 ? "" : "s"}`
  }
  if (gap < 45_000) return "any moment"
  if (gap < 90 * 60_000) return count(60_000, "minute")
  if (gap < 36 * 3_600_000) return count(3_600_000, "hour")
  return count(86_400_000, "day")
}

const kindLabel = (item: Automation) =>
  item.action.type === "remind"
    ? "Reminder"
    : item.action.type === "swarm"
      ? "Swarm"
      : `${agents.find((agent) => agent.id === (item.action.type === "prompt" ? item.action.agent : ""))?.label} task`

export function AutomationsPane(props: { onToggleSidebar: () => void }) {
  const hub = useHub()
  const api = hub.api.automations
  const home = () => hub.status.home.replace(/\/Bunker$/, "")
  const [info, setInfo] = createSignal<AutomationsInfo>()
  const [problem, setProblem] = createSignal<string>()
  const [now, setNow] = createSignal(Date.now())
  const clock = setInterval(() => setNow(Date.now()), 20_000)
  onCleanup(() => clearInterval(clock))

  const load = () =>
    api
      .info()
      .then((value) => {
        setInfo(value)
        setNow(Date.now())
      })
      .catch((cause: unknown) => setProblem(describeError(cause)))
  createEffect(on(hub.automationsTick, () => void load()))

  // The form.
  const [kind, setKind] = createSignal<Kind>("remind")
  const [text, setText] = createSignal("")
  const [agent, setAgent] = createSignal<Agent>("chat")
  const [directory, setDirectory] = createSignal("")
  const [model, setModel] = createSignal("")
  const [when, setWhen] = createSignal("")
  const [repeat, setRepeat] = createSignal<(typeof repeats)[number]["id"]>("")
  const [custom, setCustom] = createSignal("")
  const [editing, setEditing] = createSignal<Automation>()
  const [picking, setPicking] = createSignal(false)
  const [saving, setSaving] = createSignal(false)
  const [preview, setPreview] = createSignal<AutomationPreview>()
  const [unclear, setUnclear] = createSignal<string>()

  const repeatText = () => (repeat() === "custom" ? custom().trim() : repeat())
  const needsFolder = () => kind() === "prompt" && agent() !== "chat"

  // Says what the typed time means, a moment after the typing stops.
  createEffect(
    on([when, repeatText], ([whenText, repeatValue]) => {
      setPreview(undefined)
      setUnclear(undefined)
      if (!whenText.trim() && !repeatValue) return
      const timer = setTimeout(() => {
        api
          .preview({ when: whenText, repeat: repeatValue })
          .then(setPreview)
          .catch((cause: unknown) => setUnclear(describeError(cause)))
      }, 250)
      onCleanup(() => clearTimeout(timer))
    }),
  )

  const ready = () =>
    text().trim().length > 0 && preview() !== undefined && (agent() !== "code" || kind() !== "prompt" || directory())

  function reset() {
    setEditing(undefined)
    setText("")
    setWhen("")
    setRepeat("")
    setCustom("")
  }

  function edit(item: Automation) {
    if (item.action.type === "swarm") return
    setEditing(item)
    setKind(item.action.type)
    setText(item.action.type === "remind" ? item.action.text : item.action.prompt)
    if (item.action.type === "prompt") {
      setAgent(item.action.agent)
      setDirectory(item.action.directory ?? "")
      setModel(item.action.model ?? "")
    }
    setWhen(item.asked.when)
    const known = repeats.find((choice) => choice.id === item.asked.repeat && choice.id !== "custom")
    setRepeat(known ? known.id : "custom")
    setCustom(known ? "" : item.asked.repeat)
    document.querySelector(".bk-page")?.scrollTo({ top: 0, behavior: "smooth" })
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault()
    if (!ready() || saving()) return
    const input: AutomationInput = {
      when: when().trim(),
      repeat: repeatText(),
      action:
        kind() === "remind"
          ? { type: "remind", text: text().trim() }
          : {
              type: "prompt",
              agent: agent(),
              prompt: text().trim(),
              ...(needsFolder() && directory() ? { directory: directory() } : {}),
              ...(model() ? { model: model() } : {}),
            },
    }
    setSaving(true)
    setProblem(undefined)
    const current = editing()
    await (current ? api.update(current.id, input) : api.create(input))
      .then(reset)
      .catch((cause: unknown) => setProblem(describeError(cause)))
    setSaving(false)
    void load()
  }

  const act = (work: Promise<unknown>) =>
    work.then(() => load()).catch((cause: unknown) => setProblem(describeError(cause)))

  const running = (id: string) => info()?.running.includes(id) ?? false
  const upcoming = createMemo(() => (info()?.automations ?? []).filter((item) => item.status !== "done"))
  const finished = createMemo(() => (info()?.automations ?? []).filter((item) => item.status === "done"))

  const Row = (row: { item: Automation }) => (
    <li class="bk-auto-row" data-status={row.item.status}>
      <span
        class="bk-dot"
        data-status={
          running(row.item.id)
            ? "running"
            : row.item.status === "active"
              ? "done"
              : row.item.status === "paused"
                ? "cancelled"
                : undefined
        }
      />
      <div class="bk-auto-main">
        <span class="bk-auto-name bk-truncate">{row.item.name}</span>
        <span class="bk-auto-sub bk-truncate">
          {kindLabel(row.item)}
          {" · "}
          {row.item.scheduleText}
          <Show when={row.item.last}>
            {(last) => (
              <>
                {" · "}
                <span data-outcome={last().outcome}>
                  {last().outcome === "failed"
                    ? "last run failed"
                    : `ran ${row.item.runs} time${row.item.runs === 1 ? "" : "s"}`}
                </span>
              </>
            )}
          </Show>
        </span>
      </div>
      <span class="bk-auto-when">
        <Show when={!running(row.item.id)} fallback={<span class="bk-auto-running">Working now</span>}>
          <Show when={row.item.status === "paused"}>Paused</Show>
          <Show when={row.item.status === "active" && row.item.nextDue}>
            {(due) => (
              <>
                {moment(due())}
                <small>{until(due(), now())}</small>
              </>
            )}
          </Show>
          <Show when={row.item.status === "done" && row.item.last}>{(last) => <>{moment(last().at)}</>}</Show>
        </Show>
      </span>
      <span class="bk-auto-actions">
        <Show when={row.item.status !== "done"}>
          <button
            type="button"
            class="bk-icon-button"
            title="Run now"
            aria-label={`Run ${row.item.name} now`}
            disabled={running(row.item.id)}
            onClick={() => void act(api.run(row.item.id))}
          >
            <Icon name="play" size={14} />
          </button>
          <button
            type="button"
            class="bk-icon-button"
            title={row.item.status === "paused" ? "Resume" : "Pause"}
            aria-label={`${row.item.status === "paused" ? "Resume" : "Pause"} ${row.item.name}`}
            onClick={() => void act(row.item.status === "paused" ? api.resume(row.item.id) : api.pause(row.item.id))}
          >
            <Icon name={row.item.status === "paused" ? "forward" : "pause"} size={14} />
          </button>
        </Show>
        <Show when={row.item.action.type !== "swarm"}>
          <button
            type="button"
            class="bk-icon-button"
            title="Change"
            aria-label={`Change ${row.item.name}`}
            onClick={() => edit(row.item)}
          >
            <Icon name="edit" size={14} />
          </button>
        </Show>
        <button
          type="button"
          class="bk-icon-button"
          title="Delete"
          aria-label={`Delete ${row.item.name}`}
          onClick={() => void act(api.remove(row.item.id))}
        >
          <Icon name="trash" size={14} />
        </button>
      </span>
    </li>
  )

  return (
    <>
      <header class="bk-header">
        <button type="button" class="bk-icon-button" aria-label="Toggle sidebar" onClick={props.onToggleSidebar}>
          <Icon name="sidebar" />
        </button>
        <h1 class="bk-header-title">Automations</h1>
        <span class="bk-header-spacer" />
        <button type="button" class="bk-chip" data-quiet="" onClick={() => navigate({ pane: "inbox" })}>
          <Icon name="inbox" size={13} />
          Inbox
          <Show when={hub.inbox().unread > 0}>
            <span class="bk-pill-count">{hub.inbox().unread}</span>
          </Show>
        </button>
      </header>

      <div class="bk-page">
        <div class="bk-page-inner bk-autos">
          <Show when={problem()}>
            <div class="bk-error" role="alert">
              <span>{problem()}</span>
              <button type="button" class="bk-icon-button" aria-label="Dismiss" onClick={() => setProblem(undefined)}>
                <Icon name="close" size={14} />
              </button>
            </div>
          </Show>

          <form class="bk-swarm-form" onSubmit={(event) => void submit(event)}>
            <div class="bk-auto-top">
              <div class="bk-tabs" role="radiogroup" aria-label="What happens">
                <button
                  type="button"
                  role="radio"
                  aria-checked={kind() === "remind"}
                  aria-selected={kind() === "remind"}
                  onClick={() => setKind("remind")}
                >
                  Reminder
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={kind() === "prompt"}
                  aria-selected={kind() === "prompt"}
                  onClick={() => setKind("prompt")}
                >
                  Task for an agent
                </button>
              </div>
              <Show when={editing()}>
                {(item) => (
                  <span class="bk-auto-editing">
                    Changing “{item().name}”
                    <button type="button" class="bk-link" onClick={reset}>
                      Cancel
                    </button>
                  </span>
                )}
              </Show>
            </div>

            <label class="bk-swarm-field">
              <span>{kind() === "remind" ? "Remind me to" : "What should it do?"}</span>
              <textarea
                rows={kind() === "remind" ? 1 : 3}
                value={text()}
                placeholder={
                  kind() === "remind"
                    ? "Call the dentist"
                    : "Look through my notes folder and list what changed since yesterday"
                }
                onInput={(event) => setText(event.currentTarget.value)}
              />
            </label>

            <Show when={kind() === "prompt"}>
              <div class="bk-auto-who">
                <div class="bk-swarm-field">
                  <span>Who does it</span>
                  <div class="bk-tabs" role="radiogroup" aria-label="Who does it">
                    <For each={agents}>
                      {(item) => (
                        <button
                          type="button"
                          role="radio"
                          aria-checked={agent() === item.id}
                          aria-selected={agent() === item.id}
                          onClick={() => setAgent(item.id)}
                        >
                          {item.label}
                        </button>
                      )}
                    </For>
                  </div>
                </div>
                <label class="bk-swarm-field">
                  <span>Model</span>
                  <select class="bk-select" value={model()} onChange={(event) => setModel(event.currentTarget.value)}>
                    <option value="">The usual one</option>
                    <For each={hub.chatModels()}>{(item) => <option value={item.id}>{item.name}</option>}</For>
                  </select>
                </label>
                <Show when={needsFolder()}>
                  <div class="bk-swarm-field">
                    <span>
                      Folder{" "}
                      <Show when={agent() === "work"}>
                        <em>optional</em>
                      </Show>
                    </span>
                    <div class="bk-swarm-folder">
                      <button type="button" class="bk-button" data-variant="quiet" onClick={() => setPicking(true)}>
                        <Icon name="folder" size={14} />
                        {directory() ? folderName(directory()) : "Choose a folder"}
                      </button>
                      <Show when={directory()}>
                        <span class="bk-truncate bk-faint" title={directory()}>
                          {tildePath(directory(), home())}
                        </span>
                      </Show>
                    </div>
                  </div>
                </Show>
              </div>
              <p class="bk-auto-note">
                {agents.find((item) => item.id === agent())?.help} It runs with nobody watching: anything it would ask
                permission for is refused, and the Inbox says what it asked.
              </p>
            </Show>

            <div class="bk-auto-time">
              <label class="bk-swarm-field">
                <span>When</span>
                <input
                  type="text"
                  value={when()}
                  placeholder="tomorrow 9am"
                  autocomplete="off"
                  spellcheck={false}
                  onInput={(event) => setWhen(event.currentTarget.value)}
                />
              </label>
              <label class="bk-swarm-field">
                <span>Repeat</span>
                <select
                  class="bk-select"
                  value={repeat()}
                  onChange={(event) => setRepeat(event.currentTarget.value as (typeof repeats)[number]["id"])}
                >
                  <For each={repeats}>{(item) => <option value={item.id}>{item.label}</option>}</For>
                </select>
              </label>
              <Show when={repeat() === "custom"}>
                <label class="bk-swarm-field">
                  <span>How often</span>
                  <input
                    type="text"
                    value={custom()}
                    placeholder="every 2 hours"
                    autocomplete="off"
                    spellcheck={false}
                    onInput={(event) => setCustom(event.currentTarget.value)}
                  />
                </label>
              </Show>
            </div>
            <div class="bk-auto-quick">
              <For each={quick}>
                {(phrase) => (
                  <button type="button" class="bk-chip" data-quiet="" onClick={() => setWhen(phrase)}>
                    {phrase}
                  </button>
                )}
              </For>
            </div>

            <div class="bk-auto-foot">
              <p class="bk-auto-preview" data-unclear={unclear() ? "" : undefined} aria-live="polite">
                <Show when={unclear()}>{unclear()}</Show>
                <Show when={preview()}>
                  {(plan) => (
                    <>
                      <Icon name="clock" size={13} />
                      <span>
                        {moment(plan().first)} <em>({until(plan().first, now())})</em>
                        <Show when={plan().scheduleText !== "Once"}>
                          {", then "}
                          {plan().scheduleText.toLowerCase()}
                        </Show>
                      </span>
                    </>
                  )}
                </Show>
                <Show when={!unclear() && !preview()}>
                  Type a time the way you would say it: “in 20 minutes”, “friday 17:30”, “25 dec at 10am”.
                </Show>
              </p>
              <button type="submit" class="bk-button" disabled={!ready() || saving()}>
                {editing() ? "Save changes" : kind() === "remind" ? "Set reminder" : "Schedule task"}
              </button>
            </div>
          </form>

          <Show when={info() && upcoming().length === 0 && finished().length === 0}>
            <div class="bk-empty">
              <Icon name="automations" size={22} />
              <p>Nothing is scheduled.</p>
              <p class="bk-faint">
                Set a reminder above, or say “remind me tomorrow at 9 to call the dentist” in any chat.
              </p>
            </div>
          </Show>

          <Show when={upcoming().length > 0}>
            <section>
              <h2 class="bk-section-title">Coming up</h2>
              <ul class="bk-auto-list">
                <For each={upcoming()}>{(item) => <Row item={item} />}</For>
              </ul>
            </section>
          </Show>

          <Show when={finished().length > 0}>
            <section>
              <h2 class="bk-section-title">Finished</h2>
              <ul class="bk-auto-list">
                <For each={finished()}>{(item) => <Row item={item} />}</For>
              </ul>
            </section>
          </Show>

          <Show when={info()}>
            {(value) => <p class="bk-faint bk-auto-zone">Times are in this Mac's time zone, {value().zone}.</p>}
          </Show>
        </div>
      </div>

      <Show when={picking()}>
        <FolderPicker
          current={directory() || hub.status.folders.work}
          onPick={(folder) => {
            setDirectory(folder)
            setPicking(false)
          }}
          onClose={() => setPicking(false)}
        />
      </Show>
    </>
  )
}
