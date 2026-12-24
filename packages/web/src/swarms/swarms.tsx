// Swarms: many small agents on one job. Pick a way of working, fill in its form, and watch the board: every
// agent is one request to the same model, as many at once as the model has parallel slots.

import { Markdown } from "@bunker/session-ui/markdown"
// What a result may hold besides words: diagrams, charts and pictures are drawn by these.
import "@/session/embeds"
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import type {
  SwarmAgent,
  SwarmDocument,
  SwarmEstimate,
  SwarmField,
  SwarmRun,
  SwarmRunSummary,
  SwarmsInfo,
  SwarmTemplate,
} from "@/hub/client"
import { useHub } from "@/hub/store"
import { describeError, shortDate, tildePath, tokens } from "@/lib/format"
import { FolderPicker } from "@/session/folder-picker"
import { Icon } from "@/shell/icons"
import { navigate, route } from "@/shell/route"

type Values = Record<string, string>
type Folder = { readonly path: string; readonly documents: SwarmDocument[]; readonly skipped: number }

const statusLabel: Record<string, string> = {
  queued: "Waiting",
  running: "Running",
  done: "Done",
  failed: "Failed",
  cancelled: "Stopped",
  skipped: "Skipped",
  interrupted: "Interrupted",
}

const elapsed = (from: number, to: number) => {
  const whole = Math.max(0, Math.round((to - from) / 1000))
  return whole < 60 ? `${whole} s` : `${Math.floor(whole / 60)} min ${whole % 60} s`
}

/** One value of a structured reply as people would write it. */
const plain = (value: unknown): string => {
  if (Array.isArray(value)) return value.map(plain).join(", ")
  if (value && typeof value === "object")
    return Object.entries(value)
      .map(([key, item]) => `${key}: ${plain(item)}`)
      .join("; ")
  return String(value)
}

/**
 * What an agent said, for its card. A structured reply is shown as its fields, the answer first, and not as the
 * JSON the model wrote.
 */
function readable(agent: SwarmAgent, whole: boolean) {
  const data = agent.data
  if (!data || typeof data !== "object" || Array.isArray(data))
    return whole ? (agent.output ?? agent.preview) : agent.preview
  const entries = Object.entries(data).filter(([, value]) => value !== null && value !== "")
  if (!whole) return entries.map(([, value]) => plain(value)).join(" · ")
  return entries.map(([key, value]) => `${key}: ${plain(value)}`).join("\n")
}

/** A run's name in the list: the start of the question, cut at a word. */
function titleOf(values: Record<string, string>, fields: readonly SwarmField[]) {
  const first = fields.find((field) => field.type === "longtext" || field.type === "text")
  const text = (first ? (values[first.name] ?? "") : "").replace(/\s+/g, " ").trim()
  if (text.length <= 80) return text || undefined
  const cut = text.slice(0, 80)
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), 40))}…`
}

const lines = (value: string) =>
  value
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)

export function SwarmsPane(props: { onToggleSidebar: () => void }) {
  const hub = useHub()
  const api = hub.api.swarms
  const [info, setInfo] = createSignal<SwarmsInfo>()
  const [problem, setProblem] = createSignal<string>()
  const [chosen, setChosen] = createSignal<string>()
  const [values, setValues] = createStore<Values>({})
  const [folders, setFolders] = createStore<Record<string, Folder | undefined>>({})
  const [picking, setPicking] = createSignal<string>()
  const [estimate, setEstimate] = createSignal<SwarmEstimate>()
  const [starting, setStarting] = createSignal(false)
  const [later, setLater] = createSignal(false)
  const [laterWhen, setLaterWhen] = createSignal("")
  const [laterRepeat, setLaterRepeat] = createSignal("")
  const [scheduled, setScheduled] = createSignal<string>()
  const [run, setRun] = createStore<{ current?: SwarmRun }>({})
  const [expanded, setExpanded] = createSignal<string>()
  const [now, setNow] = createSignal(Date.now())
  const home = () => hub.status.userHome

  const guard = <Result,>(work: Promise<Result>) => {
    setProblem(undefined)
    return work.catch((cause: unknown) => {
      setProblem(describeError(cause))
      return undefined
    })
  }

  const refresh = () => api.info().then(setInfo)
  onMount(() => void guard(refresh()))

  const runID = () => (route().pane === "swarms" ? route().id : undefined)
  createEffect(
    on(runID, (id) => {
      setExpanded(undefined)
      if (!id) return setRun("current", undefined)
      void guard(api.run(id)).then((found) => found && setRun("current", reconcile(found)))
    }),
  )

  hub.on((event) => {
    if (event.type !== "swarms.updated") return
    const update = event.event
    if (update.type === "run.removed") return void refresh().catch(() => undefined)
    if (update.type !== "run.updated") return
    if (update.run.id === runID()) setRun("current", reconcile(update.run))
    // The list shows counts and status, which change with every agent.
    setInfo((current) => {
      if (!current) return current
      const agents = update.run.stages.flatMap((stage) => stage.agents)
      const row: SwarmRunSummary = {
        id: update.run.id,
        template: update.run.template,
        title: update.run.title,
        model: update.run.model,
        status: update.run.status,
        createdAt: update.run.createdAt,
        updatedAt: update.run.updatedAt,
        finishedAt: update.run.finishedAt,
        tokens: update.run.tokens,
        agents: agents.length,
        finished: agents.filter((agent) => agent.status === "done").length,
        error: update.run.error,
      }
      const known = current.runs.some((item) => item.id === row.id)
      const running = update.run.status === "running" || update.run.status === "queued"
      return {
        ...current,
        runs: known ? current.runs.map((item) => (item.id === row.id ? row : item)) : [row, ...current.runs],
        active: running ? [...new Set([...current.active, row.id])] : current.active.filter((id) => id !== row.id),
      }
    })
  })

  const ticking = setInterval(() => {
    if (run.current?.status === "running") setNow(Date.now())
  }, 1000)
  onCleanup(() => clearInterval(ticking))

  const templates = createMemo(() => info()?.templates ?? [])
  const template = createMemo<SwarmTemplate | undefined>(
    () => templates().find((item) => item.name === chosen()) ?? templates().find((item) => !item.needsSessions),
  )
  // Empty means the model a new chat would start with.
  const [model, setModel] = createSignal("")

  /** The form as the template wants it: numbers as numbers, lists as lists, a folder as its documents. */
  function input(fields: readonly SwarmField[]) {
    return Object.fromEntries(
      fields.flatMap((field): [string, unknown][] => {
        const raw = (values[field.name] ?? "").trim()
        if (field.type === "documents") {
          const folder = folders[field.name]
          return folder ? [[field.name, folder.documents]] : []
        }
        if (!raw) return []
        if (field.type === "integer") return [[field.name, Number.parseInt(raw, 10)]]
        if (field.type === "strings") return [[field.name, lines(raw)]]
        return [[field.name, raw]]
      }),
    )
  }

  const missing = createMemo(() =>
    (template()?.fields ?? []).filter(
      (field) =>
        field.required && (field.type === "documents" ? !folders[field.name] : !(values[field.name] ?? "").trim()),
    ),
  )

  // The size of the run is worked out by the hub as the form changes, a moment after typing stops.
  createEffect(() => {
    const current = template()
    if (!current) return
    const body = { template: current.name, input: input(current.fields), model: model() || undefined }
    const timer = setTimeout(() => void api.estimate(body).then(setEstimate, () => setEstimate(undefined)), 250)
    onCleanup(() => clearTimeout(timer))
  })

  async function readFolder(field: string, folder: string) {
    setPicking(undefined)
    if (template()?.fields.find((item) => item.name === field)?.type === "directory") return setValues(field, folder)
    const read = await guard(api.documents(folder))
    if (!read) return
    setFolders(field, { path: read.folder, documents: read.documents, skipped: read.skipped })
  }

  async function start() {
    const current = template()
    if (!current || starting() || missing().length > 0) return
    setStarting(true)
    const started = await guard(
      api.start({
        template: current.name,
        input: input(current.fields),
        model: model() || undefined,
        title: titleOf(values, current.fields),
      }),
    )
    setStarting(false)
    if (!started) return
    navigate({ pane: "swarms", id: started.id })
  }

  /** The same run, at a time: saved as an automation. Folders of documents are read again when it runs. */
  async function schedule() {
    const current = template()
    if (!current || missing().length > 0) return
    const fromFolders = Object.fromEntries(
      current.fields.flatMap((field) => {
        const folder = field.type === "documents" ? folders[field.name] : undefined
        return folder ? [[field.name, folder.path] as const] : []
      }),
    )
    const whole = input(current.fields) as Record<string, unknown>
    const light = Object.fromEntries(Object.entries(whole).filter(([name]) => !(name in fromFolders)))
    const made = await guard(
      hub.api.automations.create({
        name: titleOf(values, current.fields),
        when: laterWhen().trim(),
        repeat: laterRepeat().trim(),
        action: {
          type: "swarm",
          template: current.name,
          input: light,
          ...(model() ? { model: model() } : {}),
          ...(Object.keys(fromFolders).length > 0 ? { folders: fromFolders } : {}),
        },
      }),
    )
    if (!made) return
    setLater(false)
    setScheduled(
      new Date(made.nextDue ?? Date.now()).toLocaleString([], {
        weekday: "short",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      }),
    )
  }

  const interrupted = (id: string, status: string) =>
    (status === "running" || status === "queued") && !(info()?.active ?? []).includes(id)
  const shown = (id: string, status: string) => (interrupted(id, status) ? "interrupted" : status)

  async function remove(id: string) {
    const done = await guard(api.remove(id))
    if (!done) return
    setInfo((current) => (current ? { ...current, runs: current.runs.filter((item) => item.id !== id) } : current))
    if (runID() === id) navigate({ pane: "swarms" }, { replace: true })
  }

  const agentKey = (stage: string, agent: SwarmAgent) => `${stage}/${agent.id}`

  return (
    <>
      <header class="bk-header">
        <button type="button" class="bk-icon-button" aria-label="Toggle sidebar" onClick={props.onToggleSidebar}>
          <Icon name="sidebar" />
        </button>
        <Show when={run.current} fallback={<h1 class="bk-header-title">Swarms</h1>}>
          <button type="button" class="bk-chip" data-quiet="" onClick={() => navigate({ pane: "swarms" })}>
            <Icon name="back" size={12} />
            Swarms
          </button>
        </Show>
      </header>

      <div class="bk-page">
        <div class="bk-page-inner bk-swarms">
          <Show when={problem()}>
            <div class="bk-error" role="alert">
              <span>{problem()}</span>
              <button type="button" class="bk-icon-button" aria-label="Dismiss" onClick={() => setProblem(undefined)}>
                <Icon name="close" size={14} />
              </button>
            </div>
          </Show>

          <Show
            when={run.current}
            fallback={
              <>
                <Show when={hub.chatModels().length === 0}>
                  <div class="bk-empty">
                    <div class="bk-empty-icon">
                      <Icon name="swarms" size={22} />
                    </div>
                    <h2>A swarm needs a chat model</h2>
                    <p>Install one in Models. A small model is the right choice: it answers many agents at once.</p>
                    <button type="button" class="bk-button" onClick={() => navigate({ pane: "library" })}>
                      Open Models
                    </button>
                  </div>
                </Show>

                <Show when={hub.chatModels().length > 0 && template()}>
                  {(current) => (
                    <section aria-labelledby="swarm-new">
                      <h2 id="swarm-new" class="bk-section-title">
                        Start a swarm
                      </h2>
                      <div class="bk-swarm-templates" role="radiogroup" aria-label="Way of working">
                        <For each={templates()}>
                          {(item) => (
                            <button
                              type="button"
                              role="radio"
                              class="bk-swarm-template"
                              aria-checked={current().name === item.name}
                              onClick={() => setChosen(item.name)}
                            >
                              <strong>{item.title}</strong>
                              <span>{item.description}</span>
                            </button>
                          )}
                        </For>
                      </div>

                      <form
                        class="bk-swarm-form"
                        onSubmit={(event) => {
                          event.preventDefault()
                          void start()
                        }}
                      >
                        <For each={current().fields}>
                          {(field) => (
                            <label class="bk-swarm-field">
                              <span>
                                {field.label}
                                <Show when={!field.required}>
                                  <em> optional</em>
                                </Show>
                              </span>
                              <Show when={field.type === "longtext" || field.type === "strings"}>
                                <textarea
                                  rows={field.type === "strings" ? 3 : 4}
                                  placeholder={field.type === "strings" ? "One per line" : undefined}
                                  value={values[field.name] ?? ""}
                                  onInput={(event) => setValues(field.name, event.currentTarget.value)}
                                />
                              </Show>
                              <Show when={field.type === "directory"}>
                                <div class="bk-swarm-folder">
                                  <button
                                    type="button"
                                    class="bk-button"
                                    data-variant="quiet"
                                    onClick={() => setPicking(field.name)}
                                  >
                                    <Icon name="folder" size={14} />
                                    {values[field.name] ? "Choose another folder" : "Choose a folder"}
                                  </button>
                                  <Show when={values[field.name]}>
                                    <span class="bk-truncate" title={values[field.name]}>
                                      {tildePath(values[field.name] ?? "", home())}
                                    </span>
                                  </Show>
                                </div>
                              </Show>
                              <Show when={field.type === "text"}>
                                <input
                                  type="text"
                                  value={values[field.name] ?? ""}
                                  onInput={(event) => setValues(field.name, event.currentTarget.value)}
                                />
                              </Show>
                              <Show when={field.type === "integer"}>
                                <input
                                  type="number"
                                  inputMode="numeric"
                                  min={field.min}
                                  max={field.max}
                                  placeholder={field.default === undefined ? undefined : String(field.default)}
                                  value={values[field.name] ?? ""}
                                  onInput={(event) => setValues(field.name, event.currentTarget.value)}
                                />
                              </Show>
                              <Show when={field.type === "documents"}>
                                <div class="bk-swarm-folder">
                                  <button
                                    type="button"
                                    class="bk-button"
                                    data-variant="quiet"
                                    onClick={() => setPicking(field.name)}
                                  >
                                    <Icon name="folder" size={14} />
                                    {folders[field.name] ? "Choose another folder" : "Choose a folder"}
                                  </button>
                                  <Show when={folders[field.name]}>
                                    {(folder) => (
                                      <span class="bk-truncate" title={folder().path}>
                                        {tildePath(folder().path, home())}: {folder().documents.length} text files
                                        <Show when={folder().skipped > 0}>, {folder().skipped} left out</Show>
                                      </span>
                                    )}
                                  </Show>
                                </div>
                              </Show>
                              <Show when={field.help}>
                                <small>{field.help}</small>
                              </Show>
                            </label>
                          )}
                        </For>
                        <div class="bk-swarm-start">
                          <select
                            class="bk-select"
                            aria-label="Model"
                            value={model()}
                            onChange={(event) => setModel(event.currentTarget.value)}
                          >
                            <option value="">{estimate()?.model.name ?? "The usual chat model"}</option>
                            <For each={hub.chatModels().filter((item) => item.id !== estimate()?.model.id)}>
                              {(item) => <option value={item.id}>{item.name}</option>}
                            </For>
                          </select>
                          <span class="bk-faint bk-swarm-size">
                            <Show when={estimate()} fallback="Fill in the form to see how big the run is.">
                              {(size) => (
                                <>
                                  About {size().agents} agents in {size().waves} rounds, {size().slots} at once.
                                  <Show when={size().slots < 4}>
                                    {" "}
                                    <button type="button" class="bk-link" onClick={() => navigate({ pane: "library" })}>
                                      The Team preset in Models runs more at once.
                                    </button>
                                  </Show>
                                </>
                              )}
                            </Show>
                          </span>
                          <button
                            type="button"
                            class="bk-button"
                            data-variant="quiet"
                            aria-expanded={later()}
                            onClick={() => setLater((value) => !value)}
                          >
                            Later…
                          </button>
                          <button type="submit" class="bk-button" disabled={starting() || missing().length > 0}>
                            Start
                          </button>
                        </div>
                        <Show when={later()}>
                          <div class="bk-swarm-later">
                            <label class="bk-swarm-field">
                              <span>When</span>
                              <input
                                type="text"
                                value={laterWhen()}
                                placeholder="tonight, or tomorrow 7am"
                                autocomplete="off"
                                onInput={(event) => setLaterWhen(event.currentTarget.value)}
                              />
                            </label>
                            <label class="bk-swarm-field">
                              <span>
                                Repeat <em>optional</em>
                              </span>
                              <input
                                type="text"
                                value={laterRepeat()}
                                placeholder="daily, weekdays, every 6 hours"
                                autocomplete="off"
                                onInput={(event) => setLaterRepeat(event.currentTarget.value)}
                              />
                            </label>
                            <button
                              type="button"
                              class="bk-button"
                              disabled={!laterWhen().trim() || missing().length > 0}
                              onClick={() => void schedule()}
                            >
                              Schedule
                            </button>
                          </div>
                        </Show>
                        <Show when={scheduled()}>
                          {(time) => (
                            <p class="bk-faint bk-swarm-scheduled">
                              Scheduled for {time()}. The result will arrive in the Inbox.{" "}
                              <button type="button" class="bk-link" onClick={() => navigate({ pane: "automations" })}>
                                See it in Automations
                              </button>
                            </p>
                          )}
                        </Show>
                      </form>
                    </section>
                  )}
                </Show>

                <Show when={(info()?.runs.length ?? 0) > 0}>
                  <section aria-labelledby="swarm-runs">
                    <h2 id="swarm-runs" class="bk-section-title">
                      Runs <span class="bk-faint">{info()?.runs.length}</span>
                    </h2>
                    <ul class="bk-swarm-runs">
                      <For each={info()?.runs ?? []}>
                        {(item) => (
                          <li>
                            <button
                              type="button"
                              class="bk-swarm-run"
                              onClick={() => navigate({ pane: "swarms", id: item.id })}
                            >
                              <span class="bk-dot" data-status={shown(item.id, item.status)} aria-hidden="true" />
                              <span class="bk-swarm-run-title bk-truncate">{item.title}</span>
                              <span class="bk-faint">
                                {templates().find((entry) => entry.name === item.template)?.title ?? item.template}
                              </span>
                              <span class="bk-faint">
                                {item.finished} of {item.agents} agents
                              </span>
                              <span class="bk-faint">{statusLabel[shown(item.id, item.status)]}</span>
                              <span class="bk-faint">{shortDate(item.createdAt)}</span>
                            </button>
                            <button
                              type="button"
                              class="bk-icon-button"
                              aria-label={`Delete ${item.title}`}
                              title="Delete"
                              onClick={() => void remove(item.id)}
                            >
                              <Icon name="close" size={14} />
                            </button>
                          </li>
                        )}
                      </For>
                    </ul>
                  </section>
                </Show>
              </>
            }
          >
            {(current) => (
              <article class="bk-swarm-board" aria-label={current().title}>
                <header class="bk-swarm-board-head">
                  <div>
                    <h2>{current().title}</h2>
                    <p class="bk-faint">
                      <span class="bk-dot" data-status={shown(current().id, current().status)} aria-hidden="true" />{" "}
                      {statusLabel[shown(current().id, current().status)]}
                      {" · "}
                      {templates().find((entry) => entry.name === current().template)?.title ?? current().template}
                      {" · "}
                      {elapsed(current().createdAt, current().finishedAt ?? now())}
                      {" · "}
                      {tokens(current().tokens.prompt)} read, {tokens(current().tokens.completion)} written
                    </p>
                  </div>
                  <div class="bk-swarm-board-actions">
                    <Show when={(info()?.active ?? []).includes(current().id)}>
                      <button
                        type="button"
                        class="bk-button"
                        data-variant="quiet"
                        onClick={() => void guard(api.cancel(current().id))}
                      >
                        Stop
                      </button>
                    </Show>
                    <Show
                      when={
                        !(info()?.active ?? []).includes(current().id) &&
                        (current().status !== "done" || interrupted(current().id, current().status))
                      }
                    >
                      <button
                        type="button"
                        class="bk-button"
                        title="Runs the agents that did not finish; finished ones are kept"
                        onClick={() => void guard(api.resume(current().id).then(refresh))}
                      >
                        Resume
                      </button>
                    </Show>
                    <button
                      type="button"
                      class="bk-button"
                      data-variant="danger"
                      onClick={() => void remove(current().id)}
                    >
                      Delete
                    </button>
                  </div>
                </header>

                <Show when={current().error}>
                  <div class="bk-error" role="alert">
                    <span>{current().error}</span>
                  </div>
                </Show>

                <Show when={current().result}>
                  {(result) => (
                    <section class="bk-swarm-result" aria-label="Result">
                      <Markdown text={result().text} />
                    </section>
                  )}
                </Show>

                <For each={current().stages}>
                  {(stage) => (
                    <section class="bk-swarm-stage" aria-label={stage.name}>
                      <h3>
                        {stage.name}
                        <span class="bk-faint">
                          {stage.agents.filter((agent) => agent.status === "done").length} of {stage.agents.length}
                        </span>
                      </h3>
                      <div class="bk-swarm-agents">
                        <For each={stage.agents}>
                          {(agent) => (
                            <button
                              type="button"
                              class="bk-swarm-agent"
                              data-status={agent.status}
                              aria-expanded={expanded() === agentKey(stage.name, agent)}
                              onClick={() =>
                                setExpanded((open) =>
                                  open === agentKey(stage.name, agent) ? undefined : agentKey(stage.name, agent),
                                )
                              }
                            >
                              <span class="bk-swarm-agent-head">
                                <span class="bk-dot" data-status={agent.status} aria-hidden="true" />
                                <strong class="bk-truncate">{agent.role}</strong>
                                <Show when={agent.endedAt && agent.startedAt}>
                                  <span class="bk-faint">{elapsed(agent.startedAt ?? 0, agent.endedAt ?? 0)}</span>
                                </Show>
                              </span>
                              <Show
                                when={
                                  agent.kind === "session" &&
                                  agent.role.startsWith("implement") &&
                                  (agent.status === "running" || agent.sessionID)
                                }
                              >
                                <span
                                  class="bk-link"
                                  role="link"
                                  tabIndex={0}
                                  onClick={(event) => {
                                    event.stopPropagation()
                                    navigate({ pane: "code", id: agent.sessionID })
                                  }}
                                >
                                  Open in Code to follow it and answer its questions
                                </span>
                              </Show>
                              <span class="bk-swarm-agent-text">
                                {agent.error ??
                                  readable(agent, expanded() === agentKey(stage.name, agent)) ??
                                  statusLabel[agent.status]}
                              </span>
                            </button>
                          )}
                        </For>
                      </div>
                    </section>
                  )}
                </For>
              </article>
            )}
          </Show>
        </div>
      </div>

      <Show when={picking()}>
        {(field) => (
          <FolderPicker
            current={folders[field()]?.path ?? (values[field()] || hub.status.folders.work)}
            onPick={(folder) => void readFolder(field(), folder)}
            onClose={() => setPicking(undefined)}
          />
        )}
      </Show>
    </>
  )
}
