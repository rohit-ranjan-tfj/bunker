// What a session is waiting on the user for: permission to do something, or answers to its questions.
// Both sit above the composer so they cannot be missed and never cover the transcript.

import type { FormInfo, PermissionRequest } from "@opencode/client"
import { createEffect, createMemo, createSignal, For, Match, on, Show, Switch } from "solid-js"
import { createStore } from "solid-js/store"
import { describeError } from "@/lib/format"
import { useData } from "@/server/data"
import { Icon } from "@/shell/icons"

const actions: Record<string, string> = {
  edit: "change files",
  write: "write a file",
  read: "read a file",
  shell: "run a command",
  bash: "run a command",
  webfetch: "open a web page",
  websearch: "search the web",
  external_directory: "work outside this folder",
  subagent: "start a helper agent",
  skill: "use a skill",
  browser: "use the browser",
}

type ProposedChange = {
  file: string
  additions: number
  deletions: number
  lines: { sign: "+" | "-" | " "; text: string }[]
  more: number
}

const previewLines = 24

/** The change an edit or write is asking to make, read from the unified patch the tool attaches to its request. */
function proposed(request: PermissionRequest): ProposedChange[] {
  const files = request.metadata?.files
  if (!Array.isArray(files)) return []
  return files.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return []
    const { file, patch, additions, deletions } = item
    if (typeof file !== "string" || typeof patch !== "string") return []
    const body = patch
      .split("\n")
      .filter((line) => /^[+\- ]/.test(line) && !line.startsWith("+++") && !line.startsWith("---"))
      .map((line) => ({ sign: line[0] as "+" | "-" | " ", text: line.slice(1) }))
    return [
      {
        file,
        additions: typeof additions === "number" ? additions : 0,
        deletions: typeof deletions === "number" ? deletions : 0,
        lines: body.slice(0, previewLines),
        more: Math.max(0, body.length - previewLines),
      },
    ]
  })
}

function PermissionCard(props: { request: PermissionRequest }) {
  const data = useData()
  const [busy, setBusy] = createSignal(false)
  const [problem, setProblem] = createSignal<string>()

  function reply(decision: "once" | "always" | "reject") {
    setBusy(true)
    void data.session.permission
      .reply({ sessionID: props.request.sessionID, requestID: props.request.id, decision })
      .catch((cause: unknown) => {
        setProblem(describeError(cause))
        setBusy(false)
      })
  }

  return (
    <div class="bk-dock" role="group" aria-label="Permission request">
      <div class="bk-dock-head">
        <Icon name="warning" />
        <span>
          Bunker wants to <strong>{actions[props.request.action] ?? props.request.action}</strong>
        </span>
      </div>
      <Show when={props.request.message}>
        <p class="bk-dock-text">{props.request.message}</p>
      </Show>
      <For each={proposed(props.request)}>
        {(change) => (
          <figure class="bk-dock-diff">
            <figcaption>
              <span class="bk-truncate">{change.file}</span>
              <span class="bk-plus">+{change.additions}</span>
              <span class="bk-minus">−{change.deletions}</span>
            </figcaption>
            <pre>
              <For each={change.lines}>
                {(line) => (
                  <span data-sign={line.sign}>
                    {line.sign}
                    {line.text}
                    {"\n"}
                  </span>
                )}
              </For>
              <Show when={change.more > 0}>
                <span data-sign="more">{`… ${change.more} more lines\n`}</span>
              </Show>
            </pre>
          </figure>
        )}
      </For>
      <Show when={props.request.resources.length > 0 && proposed(props.request).length === 0}>
        <ul class="bk-dock-resources">
          <For each={props.request.resources.slice(0, 6)}>{(resource) => <li>{resource}</li>}</For>
          <Show when={props.request.resources.length > 6}>
            <li>and {props.request.resources.length - 6} more</li>
          </Show>
        </ul>
      </Show>
      <Show when={problem()}>
        <p class="bk-dock-problem" role="alert">
          {problem()}
        </p>
      </Show>
      <div class="bk-dock-actions">
        <button type="button" class="bk-button" data-variant="quiet" disabled={busy()} onClick={() => reply("reject")}>
          Deny
        </button>
        <span class="bk-grow" />
        <button type="button" class="bk-button" data-variant="quiet" disabled={busy()} onClick={() => reply("always")}>
          Always allow
        </button>
        <button type="button" class="bk-button" disabled={busy()} onClick={() => reply("once")}>
          Allow once
        </button>
      </div>
    </div>
  )
}

type AnswerValue = string | number | boolean | string[]
type Answer = Record<string, AnswerValue>
type Field = FormInfo["fields"][number]

/** A text field that offers fixed choices. */
const asChoice = (field: Field) => (field.type === "string" && field.options?.length ? field : undefined)

function FormCard(props: { form: FormInfo }) {
  const data = useData()
  const initial: Answer = Object.fromEntries(
    props.form.fields.flatMap((field): [string, AnswerValue][] => {
      if (field.type === "external") return []
      if (field.type === "multiselect") return [[field.key, field.default ?? []]]
      if (field.type === "boolean") return [[field.key, field.default ?? false]]
      if (field.type === "number" || field.type === "integer")
        return typeof field.default === "number" ? [[field.key, field.default]] : []
      return [[field.key, field.default ?? ""]]
    }),
  )
  const [answer, setAnswer] = createStore<Answer>(initial)
  const [busy, setBusy] = createSignal(false)
  const [problem, setProblem] = createSignal<string>()

  const visible = () =>
    props.form.fields.filter(
      (field) =>
        field.type === "external" ||
        (!field.hidden &&
          (field.when ?? []).every((rule) =>
            rule.op === "eq" ? answer[rule.key] === rule.value : answer[rule.key] !== rule.value,
          )),
    )

  const settle = (work: Promise<unknown>) => {
    setBusy(true)
    void work.catch((cause: unknown) => {
      setProblem(describeError(cause))
      setBusy(false)
    })
  }

  function toggle(key: string, value: string) {
    const current = (answer[key] as string[] | undefined) ?? []
    setAnswer(key, current.includes(value) ? current.filter((item) => item !== value) : [...current, value])
  }

  return (
    <form
      class="bk-dock"
      aria-label={props.form.title}
      onSubmit={(event) => {
        event.preventDefault()
        settle(
          data.session.form.reply({ sessionID: props.form.sessionID, formID: props.form.id, answer: { ...answer } }),
        )
      }}
    >
      <div class="bk-dock-head">
        <Icon name="info" />
        <span>
          <strong>{props.form.title}</strong>
        </span>
      </div>
      <For each={visible()}>
        {(field) => (
          <Switch>
            <Match when={field.type === "external" && field} keyed>
              {(external) => (
                <a class="bk-dock-link" href={external.url} target="_blank" rel="noreferrer">
                  {external.title ?? external.url} <Icon name="external" size={12} />
                </a>
              )}
            </Match>
            <Match when={asChoice(field)} keyed>
              {(choice) => (
                <fieldset class="bk-field">
                  <legend>{choice.title ?? choice.key}</legend>
                  <Show when={choice.description}>
                    <p class="bk-field-help">{choice.description}</p>
                  </Show>
                  <div class="bk-options">
                    <For each={choice.options}>
                      {(option) => (
                        <button
                          type="button"
                          class="bk-option"
                          aria-pressed={answer[choice.key] === option.value}
                          onClick={() => setAnswer(choice.key, option.value)}
                        >
                          <span>{option.label}</span>
                          <Show when={option.description}>
                            <small>{option.description}</small>
                          </Show>
                        </button>
                      )}
                    </For>
                  </div>
                </fieldset>
              )}
            </Match>
            <Match when={field.type === "multiselect" && field} keyed>
              {(choice) => (
                <fieldset class="bk-field">
                  <legend>{choice.title ?? choice.key}</legend>
                  <div class="bk-options">
                    <For each={choice.options}>
                      {(option) => (
                        <button
                          type="button"
                          class="bk-option"
                          aria-pressed={((answer[choice.key] as string[] | undefined) ?? []).includes(option.value)}
                          onClick={() => toggle(choice.key, option.value)}
                        >
                          <span>{option.label}</span>
                          <Show when={option.description}>
                            <small>{option.description}</small>
                          </Show>
                        </button>
                      )}
                    </For>
                  </div>
                </fieldset>
              )}
            </Match>
            <Match when={field.type === "boolean" && field} keyed>
              {(flag) => (
                <label class="bk-field bk-field-inline">
                  <input
                    type="checkbox"
                    checked={answer[flag.key] === true}
                    onChange={(event) => setAnswer(flag.key, event.currentTarget.checked)}
                  />
                  <span>{flag.title ?? flag.key}</span>
                </label>
              )}
            </Match>
            <Match when={(field.type === "number" || field.type === "integer") && field} keyed>
              {(numeric) => (
                <label class="bk-field">
                  <span>{numeric.title ?? numeric.key}</span>
                  <input
                    type="number"
                    step={numeric.type === "integer" ? 1 : "any"}
                    required={numeric.required}
                    value={(answer[numeric.key] as number | undefined) ?? ""}
                    onInput={(event) => setAnswer(numeric.key, event.currentTarget.valueAsNumber)}
                  />
                </label>
              )}
            </Match>
            <Match when={field.type === "string" && field} keyed>
              {(text) => (
                <label class="bk-field">
                  <span>{text.title ?? text.key}</span>
                  <Show when={text.description}>
                    <small class="bk-field-help">{text.description}</small>
                  </Show>
                  <input
                    type="text"
                    required={text.required}
                    placeholder={text.placeholder}
                    value={(answer[text.key] as string | undefined) ?? ""}
                    onInput={(event) => setAnswer(text.key, event.currentTarget.value)}
                  />
                </label>
              )}
            </Match>
          </Switch>
        )}
      </For>
      <Show when={problem()}>
        <p class="bk-dock-problem" role="alert">
          {problem()}
        </p>
      </Show>
      <div class="bk-dock-actions">
        <button
          type="button"
          class="bk-button"
          data-variant="quiet"
          disabled={busy()}
          onClick={() => settle(data.session.form.cancel({ sessionID: props.form.sessionID, formID: props.form.id }))}
        >
          Skip
        </button>
        <span class="bk-grow" />
        <button type="submit" class="bk-button" disabled={busy()}>
          Answer
        </button>
      </div>
    </form>
  )
}

type Step = { content: string; status: string }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null

const stepsOf = (value: unknown): Step[] | undefined =>
  Array.isArray(value)
    ? value.flatMap((item): Step[] =>
        isRecord(item) && typeof item.content === "string" && typeof item.status === "string"
          ? [{ content: item.content, status: item.status }]
          : [],
      )
    : undefined

const finished = (step: Step) => step.status === "completed" || step.status === "cancelled"

/**
 * The plan the agent keeps for a job with several steps, from its latest call to the plan tool. It stays above
 * the composer while there is work left on it, so the user can see where a long job stands.
 */
function PlanCard(props: { sessionID: string }) {
  const data = useData()
  const steps = createMemo(() => {
    const latest = (data.view.message[props.sessionID] ?? [])
      .flatMap((message) => data.view.part[message.id] ?? [])
      .findLast((part) => part.type === "tool" && part.tool === "todowrite")
    if (!latest || latest.type !== "tool") return []
    const state: unknown = latest.state
    if (!isRecord(state)) return []
    return (
      stepsOf(isRecord(state.metadata) ? state.metadata.todos : undefined) ??
      stepsOf(isRecord(state.input) ? state.input.todos : undefined) ??
      []
    )
  })
  const done = () => steps().filter(finished).length
  const working = () => data.view.session_status[props.sessionID]?.type === "busy"
  return (
    <Show when={steps().length > 0 && (working() || done() < steps().length)}>
      <details class="bk-dock bk-plan" open>
        <summary class="bk-dock-head">
          <Icon name="list" size={15} />
          <strong>Plan</strong>
          <span class="bk-plan-count">
            {done()} of {steps().length} done
          </span>
        </summary>
        <ol class="bk-plan-steps">
          <For each={steps()}>
            {(step) => (
              <li class="bk-plan-step" data-status={step.status}>
                <span class="bk-plan-mark" aria-hidden="true" />
                <span>{step.content}</span>
                <span class="bk-visually-hidden">
                  {step.status === "in_progress" ? "(in progress)" : `(${step.status})`}
                </span>
              </li>
            )}
          </For>
        </ol>
      </details>
    </Show>
  )
}

/** Everything the session is blocked on, oldest first. */
// A new conversation is shown before the server has it. Asking for its approvals in that moment only
// earns a "not found", so the first look waits for the request that creates it.
const creating = new Map<string, Promise<unknown>>()

export function whileCreating(id: string, request: Promise<unknown>) {
  creating.set(
    id,
    request.catch(() => undefined).finally(() => creating.delete(id)),
  )
}

export function Docks(props: { sessionID: string }) {
  const data = useData()
  createEffect(
    on(
      () => props.sessionID,
      (sessionID) => {
        void (creating.get(sessionID) ?? Promise.resolve()).then(() => {
          void data.session.permission.sync(sessionID).catch(() => undefined)
          void data.session.form.sync(sessionID).catch(() => undefined)
        })
      },
    ),
  )
  return (
    <div class="bk-docks">
      <PlanCard sessionID={props.sessionID} />
      <For each={data.session.permission.list(props.sessionID) ?? []}>
        {(request) => <PermissionCard request={request} />}
      </For>
      <For each={data.session.form.list(props.sessionID) ?? []}>{(form) => <FormCard form={form} />}</For>
    </div>
  )
}
