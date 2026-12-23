// The swarm runner.
//
// A run is one template at work. The template asks for agents through the tools made here, and this file keeps
// the run's board true while they work. Four rules shape it:
//   - At most `limit()` calls are in flight per run. The limit is read again whenever a slot frees.
//   - The run is saved after every agent finishes, so a crash costs only the calls that were in flight.
//   - A template always runs from its first line. In a resumed run, an agent that already finished with the
//     same prompt hands back its saved output at once, so only unfinished work reaches the model.
//   - One failed agent does not end the run. The template decides, through `quorum`, how many it needs.

import { estimateTokens, promptBudget, replyTokens, truncateMiddle } from "./budget"
import type { AgentRequest, AgentResult, RunResult, Template, TemplateInfo, Tools } from "./define"
import { isRecord, parseReply } from "./json"
import { retryUser } from "./prompts"
import { templates } from "./templates"
import { SwarmError } from "./types"
import type {
  AgentState,
  Complete,
  Json,
  JsonSchema,
  Message,
  Run,
  RunSession,
  Stage,
  StageStatus,
  Store,
  SwarmEvent,
} from "./types"

export type SwarmOptions = {
  /** One model call through the gateway. */
  readonly complete: Complete
  /** One full agent session. Without it, templates that need sessions cannot be started. */
  readonly runSession?: RunSession
  readonly store: Store
  /** Parallel calls allowed right now. Read every time a slot frees, so a changed setting applies mid-run. */
  readonly limit: () => number
  /** The context of one call, in tokens. */
  readonly contextTokens: () => number
  readonly now?: () => number
  /** Makes the id of a new run. */
  readonly id?: () => string
  /** Receives every change. The runs in events are copies; treat them as read-only. */
  readonly emit?: (event: SwarmEvent) => void
  /** The host's names for the agents that sessions run as. Defaults: "explore" and "build". */
  readonly agents?: { readonly explore?: string; readonly build?: string }
  /** Replaces the built-in templates. */
  readonly templates?: readonly Template[]
}

export type StartInput = {
  /** A template's `name`. */
  readonly template: string
  /** The template's input, as its `fields` describe it. It is checked here and defaults are filled in. */
  readonly input: unknown
  readonly model: string
  /** Shown on the board. Defaults to the start of the question or task. */
  readonly title?: string
}

export type Swarm = ReturnType<typeof createSwarm>

/** Smallest room for the variable part of a prompt, in tokens, at which a step is still worth running. */
const MIN_ROOM = 64
/** How much of an invalid reply is shown back to the model in the retry, in tokens. */
const ECHO = 150
const PREVIEW = 200
/**
 * A reasoning model's thinking, when the engine leaves it in front of the answer instead of splitting it off.
 * It is not part of the reply. Thinking that never closes means the model ran out of tokens before it
 * answered, so nothing is left and the reply counts as empty.
 */
const THINKING = /^\s*<think>[\s\S]*?(?:<\/think>\s*|$)/

type Reply = { ok: true; text: string; data?: Json; sessionID?: string } | { ok: false; error: string }

/** A run that is executing in this process. */
type Active = {
  readonly run: Run
  readonly template: Template
  readonly controller: AbortController
  /** Rejects when the run stops, so a call the host cannot interrupt still lets go at once. */
  readonly aborted: Promise<never>
  /** How often each agent id was asked for in this execution, to keep the ids of same-named agents apart. */
  readonly asked: Map<string, number>
  /** Agents and stages this execution used. A resumed run drops what an earlier attempt left and this one skipped. */
  readonly touched: Set<string>
  readonly stages: Set<string>
  /** Every agent started in this execution, so the run can wait for stragglers before it closes. */
  readonly tasks: Promise<unknown>[]
  /** Agents waiting for a slot, oldest first. Called with false when the run stops before they get one. */
  readonly waiting: ((granted: boolean) => void)[]
  readonly finished: Promise<Run>
  inFlight: number
  cancelled: boolean
  /** The process is shutting down: the run is put down as it stands, to be resumed, and not ended. */
  leaving: boolean
  /** The tail of this run's writes to the store. Each write waits for the one before, so none lands out of order. */
  saving: Promise<unknown>
}

export function createSwarm(options: SwarmOptions) {
  const now = options.now ?? Date.now
  const registry = options.templates ?? templates
  const info: readonly TemplateInfo[] = registry
  const runs = new Map<string, Active>()

  function templateNamed(name: string) {
    const found = registry.find((template) => template.name === name)
    if (!found) throw new SwarmError(`There is no swarm template named "${name}".`, "unknown_template")
    return found
  }

  const missing = (id: string) => new SwarmError(`There is no swarm run with the id "${id}".`, "not_found")

  /** Tells the host about a change and, with `save`, writes the run to the store. */
  function publish(active: Active, save: boolean, changed?: { stage: Stage; agent: AgentState }) {
    const run = active.run
    const agents = run.stages.flatMap((stage) => stage.agents)
    run.updatedAt = now()
    run.tokens = {
      prompt: agents.reduce((sum, agent) => sum + agent.promptTokens, 0),
      completion: agents.reduce((sum, agent) => sum + agent.completionTokens, 0),
    }
    if (changed)
      options.emit?.({
        type: "agent.updated",
        runID: run.id,
        stage: changed.stage.name,
        agent: structuredClone(changed.agent),
      })
    const copy = structuredClone(run)
    options.emit?.({ type: "run.updated", run: copy })
    if (!save) return
    // A store that fails must not take the run down with it; the host hears about it and the run goes on.
    active.saving = active.saving
      .then(() => options.store.save(copy))
      .catch((cause: unknown) => options.emit?.({ type: "store.failed", runID: run.id, message: describe(cause) }))
  }

  /** Hands free slots to waiting agents. The limit is read on every pass, because the user can change it mid-run. */
  function pump(active: Active) {
    const allowed = () => {
      const limit = Math.floor(options.limit())
      return limit >= 1 ? limit : 1
    }
    while (active.waiting.length > 0 && active.inFlight < allowed()) {
      active.inFlight += 1
      active.waiting.shift()?.(true)
    }
  }

  function release(active: Active) {
    active.inFlight -= 1
    pump(active)
  }

  function stageOf(active: Active, name: string) {
    active.stages.add(name)
    const existing = active.run.stages.find((stage) => stage.name === name)
    if (existing) return existing
    const stage: Stage = { name, status: "queued", agents: [] }
    active.run.stages.push(stage)
    return stage
  }

  /**
   * Runs one agent and keeps its card on the board true while it does. Resolves with the outcome, failed or
   * not. Rejects only when the run stops under it.
   */
  async function tracked<Data>(
    active: Active,
    stageName: string,
    role: string,
    kind: AgentState["kind"],
    fingerprint: string,
    work: (agent: AgentState, changed: () => void) => Promise<Reply>,
  ): Promise<AgentResult<Data>> {
    if (active.controller.signal.aborted) throw stopped()
    const stage = stageOf(active, stageName)
    const base = `${slug(stageName)}/${slug(role)}`
    const count = (active.asked.get(base) ?? 0) + 1
    active.asked.set(base, count)
    const id = count === 1 ? base : `${base}#${count}`
    active.touched.add(id)

    const existing = stage.agents.find((agent) => agent.id === id)
    if (existing?.status === "done" && existing.fingerprint === fingerprint) {
      stage.status = stageStatus(stage)
      // Finished in an earlier attempt, with the same prompt: the saved output stands. The cast holds because
      // `data` was checked against the schema before it was saved, and the fingerprint covers the schema.
      return {
        ok: true,
        id,
        role,
        text: existing.output ?? "",
        data: existing.data as Data,
        sessionID: existing.sessionID,
      }
    }

    // What an earlier attempt spent on this agent stays on its card: tokens used are tokens used.
    const agent: AgentState = {
      id,
      role,
      kind,
      status: "queued",
      attempts: existing?.attempts ?? 0,
      promptTokens: existing?.promptTokens ?? 0,
      completionTokens: existing?.completionTokens ?? 0,
      fingerprint,
    }
    stage.agents.splice(existing ? stage.agents.indexOf(existing) : stage.agents.length, existing ? 1 : 0, agent)
    const changed = (save = false) => {
      stage.status = stageStatus(stage)
      publish(active, save, { stage, agent })
    }
    const skip = () => {
      agent.status = "skipped"
      agent.endedAt = now()
      changed()
      return stopped()
    }

    changed()
    const granted = await new Promise<boolean>((resolve) => {
      active.waiting.push(resolve)
      pump(active)
    })
    if (!granted) throw skip()
    if (active.controller.signal.aborted) {
      release(active)
      throw skip()
    }

    agent.status = "running"
    agent.startedAt = now()
    agent.attempts += 1
    changed()
    const reply = await work(agent, changed).catch((cause: unknown): Reply => ({ ok: false, error: describe(cause) }))
    // A call cut short because the run stopped has not failed. It never got to finish.
    if (!reply.ok && active.controller.signal.aborted) {
      release(active)
      throw skip()
    }

    agent.endedAt = now()
    agent.status = reply.ok ? "done" : "failed"
    if (!reply.ok) agent.error = reply.error
    if (reply.ok) {
      agent.output = reply.text
      // A structured reply is previewed as the JSON that was read out of it, without the fences and prose around it.
      agent.preview = (reply.data === undefined ? reply.text : JSON.stringify(reply.data))
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, PREVIEW)
      agent.data = reply.data
      agent.sessionID = reply.sessionID
    }
    changed(true)
    release(active)
    if (!reply.ok) return { ok: false, id, role, error: reply.error }
    return { ok: true, id, role, text: reply.text, data: reply.data as Data, sessionID: reply.sessionID }
  }

  /** One model call, with one more try when the reply is empty or does not fit the schema. */
  function converse(active: Active, agent: AgentState, changed: () => void, request: AgentRequest) {
    const first: Message[] = [
      { role: "system", content: request.system },
      { role: "user", content: request.user },
    ]
    const size = (messages: Message[]) => estimateTokens(messages.map((message) => message.content).join(""))

    const send = async (messages: Message[], last: boolean): Promise<Reply> => {
      const budget = promptBudget(options.contextTokens(), request.maxTokens)
      // The hard stop behind the templates' own fitting: a prompt that is too large is never sent.
      if (size(messages) > budget)
        return {
          ok: false,
          error: `The prompt needs about ${size(messages)} tokens and only ${budget} fit the model's context.`,
        }
      const result = await Promise.race([
        options.complete({
          model: active.run.model,
          messages,
          schema: request.schema,
          maxTokens: request.maxTokens,
          temperature: request.temperature,
          signal: active.controller.signal,
          label: `swarm:${request.label}`,
        }),
        active.aborted,
      ])
      agent.promptTokens += result.promptTokens ?? size(messages)
      agent.completionTokens += result.completionTokens ?? estimateTokens(result.text)
      const text = result.text.replace(THINKING, "")
      const checked = check(text, request.schema)
      if (checked.ok) return { ok: true, text, data: checked.data }
      if (last) return checked

      agent.attempts += 1
      changed()
      const corrected: Message[] = [
        ...first,
        { role: "assistant", content: truncateMiddle(text, ECHO) },
        { role: "user", content: retryUser(checked.error) },
      ]
      // An empty reply has nothing to correct, and a correction that no longer fits cannot be sent. Asking
      // again as before is still worth it: a second sample often comes out right.
      const correctable = request.schema !== undefined && text.trim() !== "" && size(corrected) <= budget
      return send(correctable ? corrected : first, true)
    }
    return send(first, false)
  }

  function tools(active: Active): Tools {
    const keep = <Result>(task: Promise<Result>) => {
      // The template awaits `task` itself. This copy only lets the run wait for stragglers, and must not turn
      // an agent that stopped with the run into an unhandled rejection.
      active.tasks.push(task.catch(() => undefined))
      return task
    }
    return {
      model: active.run.model,
      agents: { explore: options.agents?.explore ?? "explore", build: options.agents?.build ?? "build" },

      stages(names) {
        names.forEach((name) => stageOf(active, name))
        publish(active, false)
      },

      agent<Data>(stage: string, role: string, request: AgentRequest) {
        return keep(
          tracked<Data>(
            active,
            stage,
            role,
            "call",
            // The reply size and the temperature are left out: changing them does not make a saved answer wrong.
            hash([request.system, request.user, request.schema]),
            (agent, changed) => converse(active, agent, changed, request),
          ),
        )
      },

      async session(stage, role, request) {
        const runSession = options.runSession
        if (!runSession) throw new SwarmError(NO_SESSIONS, "no_sessions")
        return keep(
          tracked(
            active,
            stage,
            role,
            "session",
            hash([request.agent, request.prompt, request.directory]),
            async () => {
              const result = await Promise.race([
                runSession({ ...request, model: active.run.model, signal: active.controller.signal }),
                active.aborted,
              ])
              return { ok: true, text: result.text, sessionID: result.sessionID }
            },
          ),
        )
      },

      parallel: (items, work) => Promise.all(items.map(work)),

      quorum(stageName, results, needed) {
        const done = results.filter((result) => result.ok)
        if (done.length >= needed) return done
        stageOf(active, stageName).status = "failed"
        const failed = results.find((result) => !result.ok)
        const detail = failed ? ` ${failed.role}: ${failed.error}` : ""
        throw new SwarmError(
          results.length === 1
            ? `The ${stageName} step failed.${detail}`
            : `The ${stageName} step needs ${needed} of its ${results.length} agents, and only ${done.length} answered.${detail}`,
          "quorum",
        )
      },

      replyTokens: (preferred) => replyTokens(preferred, options.contextTokens()),

      room(maxTokens, fixed) {
        const room = promptBudget(options.contextTokens(), maxTokens) - estimateTokens(fixed)
        if (room < MIN_ROOM)
          throw new SwarmError(
            `The model's context of ${options.contextTokens()} tokens is too small for this step.`,
            "budget",
          )
        return room
      },
    }
  }

  async function execute(active: Active) {
    const run = active.run
    run.status = "running"
    publish(active, true)
    const outcome = await Promise.resolve()
      .then(() => active.template.run(tools(active), run.input))
      .then(
        (result) => ({ result }),
        (cause: unknown) => ({ cause }),
      )
    // Whatever is still in flight belongs to a branch whose result nobody will read.
    active.controller.abort()
    active.waiting.splice(0).forEach((resolve) => resolve(false))
    await Promise.all(active.tasks)
    conclude(active, outcome)
    publish(active, true)
    await active.saving
    return structuredClone(run)
  }

  function conclude(active: Active, outcome: { result: RunResult } | { cause: unknown }) {
    const run = active.run
    if ("cause" in outcome && active.leaving) return setDown(run)
    if ("cause" in outcome)
      return close(
        run,
        active.cancelled ? "cancelled" : "failed",
        active.cancelled ? undefined : describe(outcome.cause),
        now(),
      )
    // What this execution never asked for was left by an earlier attempt that took another path.
    run.stages = run.stages.filter((stage) => active.stages.has(stage.name))
    run.stages.forEach((stage) => {
      stage.agents = stage.agents.filter((agent) => active.touched.has(agent.id))
      stage.status = stage.agents.length === 0 ? "skipped" : stageStatus(stage)
    })
    run.status = "done"
    run.result = outcome.result
    run.error = undefined
    run.finishedAt = now()
  }

  function launch(run: Run, template: Template) {
    const controller = new AbortController()
    const aborted = new Promise<never>((_, reject) =>
      controller.signal.addEventListener("abort", () => reject(stopped()), { once: true }),
    )
    // When the run stops with no call in flight, nothing listens to this. That is not an error.
    aborted.catch(() => undefined)
    const finished = Promise.withResolvers<Run>()
    finished.promise.catch(() => undefined)
    const active: Active = {
      run,
      template,
      controller,
      aborted,
      asked: new Map(),
      touched: new Set(),
      stages: new Set(),
      tasks: [],
      waiting: [],
      finished: finished.promise,
      inFlight: 0,
      cancelled: false,
      leaving: false,
      saving: Promise.resolve(),
    }
    runs.set(run.id, active)
    publish(active, true)
    // Started on the next tick, so the caller has the run in hand, as "queued", before anything in it moves.
    void Promise.resolve()
      .then(() => execute(active))
      .finally(() => runs.delete(run.id))
      .then(finished.resolve, finished.reject)
    return structuredClone(run)
  }

  /**
   * Checks the input, puts a new run on the board as "queued" and starts it. Throws `SwarmError` for an
   * unknown template, an invalid input, or a template that needs sessions the host cannot run.
   */
  function start(input: StartInput) {
    const template = templateNamed(input.template)
    if (template.needsSessions && !options.runSession) throw new SwarmError(NO_SESSIONS, "no_sessions")
    const parsed = template.parse(input.input)
    const at = now()
    return launch(
      {
        id: options.id?.() ?? crypto.randomUUID(),
        template: template.name,
        title: input.title?.trim() || subject(template, parsed),
        input: parsed,
        model: input.model,
        status: "queued",
        stages: [],
        createdAt: at,
        updatedAt: at,
        tokens: { prompt: 0, completion: 0 },
      },
      template,
    )
  }

  /**
   * Picks a stored run up again: one that failed, was cancelled, or was cut off when the process died. Agents
   * that are done keep their output; the rest run again. A run that is done, or already running, is returned
   * as it is.
   */
  async function resume(id: string) {
    const running = runs.get(id)
    if (running) return structuredClone(running.run)
    const run = await options.store.load(id)
    if (!run) throw missing(id)
    if (run.status === "done") return run
    // Another resume of the same run may have started while the store was read.
    const raced = runs.get(id)
    if (raced) return structuredClone(raced.run)
    const template = templateNamed(run.template)
    run.status = "queued"
    run.error = undefined
    run.result = undefined
    run.finishedAt = undefined
    run.stages.forEach((stage) => {
      stage.agents
        .filter((agent) => agent.status !== "done")
        .forEach((agent) => {
          agent.status = "queued"
          agent.error = undefined
          agent.startedAt = undefined
          agent.endedAt = undefined
        })
      stage.status =
        stage.agents.length > 0 && stage.agents.every((agent) => agent.status === "done") ? "done" : "queued"
    })
    return launch(run, template)
  }

  /**
   * Stops a run: calls in flight are aborted and everything not finished is marked skipped. Resolves with the
   * run once it has come to rest. A run that already ended is returned as it is.
   */
  async function cancel(id: string) {
    const running = runs.get(id)
    if (running) {
      running.cancelled = true
      running.controller.abort()
      running.waiting.splice(0).forEach((resolve) => resolve(false))
      return running.finished
    }
    const run = await options.store.load(id)
    if (!run) throw missing(id)
    if (run.status !== "queued" && run.status !== "running") return run
    // Left behind by a process that died: nothing is in flight, so only the record changes.
    close(run, "cancelled", undefined, now())
    run.updatedAt = now()
    await options.store.save(run)
    options.emit?.({ type: "run.updated", run })
    return run
  }

  /**
   * Stops every run for a shutdown. Unlike `cancel`, a run is left in the store as "running" with its finished
   * agents kept, which is how a run cut off by a restart looks: the next process offers to resume it.
   */
  async function shutdown() {
    const all = [...runs.values()]
    all.forEach((active) => {
      active.leaving = true
      active.controller.abort()
      active.waiting.splice(0).forEach((resolve) => resolve(false))
    })
    await Promise.all(all.map((active) => active.finished.catch(() => undefined)))
  }

  /** Resolves with the run once it has ended. A run that is not executing resolves at once, as stored. */
  async function wait(id: string) {
    const run = await (runs.get(id)?.finished ?? options.store.load(id))
    if (!run) throw missing(id)
    return run
  }

  async function get(id: string) {
    const running = runs.get(id)
    return running ? structuredClone(running.run) : options.store.load(id)
  }

  /** Every run, newest first. Runs executing here are shown as they are now, not as last saved. */
  async function list() {
    const stored = await options.store.list()
    return [
      ...[...runs.values()].map((active) => structuredClone(active.run)),
      ...stored.filter((run) => !runs.has(run.id)),
    ].toSorted((a, b) => b.createdAt - a.createdAt)
  }

  /** Deletes a run, cancelling it first when it is executing. */
  async function remove(id: string) {
    if (runs.has(id)) await cancel(id)
    await options.store.remove(id)
    options.emit?.({ type: "run.removed", runID: id })
  }

  return {
    start,
    resume,
    cancel,
    wait,
    get,
    list,
    remove,
    shutdown,
    /**
     * Ids of the runs executing in this process. A stored run with status "queued" or "running" that is not
     * among them was cut off by a restart: `resume` or `cancel` it.
     */
    active: () => [...runs.keys()],
    templates: info,
  }
}

const NO_SESSIONS =
  "This template runs agent sessions, and this host has not provided a way to run them (the `runSession` option)."

const stopped = () => new SwarmError("The run was stopped.", "cancelled")

const describe = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

const hash = (parts: unknown) => Bun.hash(JSON.stringify(parts)).toString(36)

const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-|-$/g, "")

function check(text: string, schema: JsonSchema | undefined): { ok: true; data?: Json } | { ok: false; error: string } {
  if (schema) return parseReply(text, schema)
  return text.trim() === "" ? { ok: false, error: "The reply was empty." } : { ok: true }
}

function stageStatus(stage: Stage): StageStatus {
  const has = (status: AgentState["status"]) => stage.agents.some((agent) => agent.status === status)
  if (stage.agents.length === 0) return "queued"
  if (has("queued") || has("running")) return "running"
  // An agent that was skipped means the stage was cut short, whatever the others did.
  if (has("skipped")) return "skipped"
  return has("done") ? "done" : "failed"
}

/** Puts a run down for a shutdown: what is done stays done, and the rest waits to be resumed. */
function setDown(run: Run) {
  run.stages.forEach((stage) => {
    stage.agents
      .filter((agent) => agent.status !== "done")
      .forEach((agent) => {
        agent.status = "queued"
        agent.error = undefined
        agent.startedAt = undefined
        agent.endedAt = undefined
      })
    if (stage.status !== "done") stage.status = "queued"
  })
  run.status = "running"
  run.error = undefined
}

/** Ends a run that did not finish: nothing in it is left waiting or running. */
function close(run: Run, status: "failed" | "cancelled", error: string | undefined, at: number) {
  run.stages.forEach((stage) => {
    stage.agents
      .filter((agent) => agent.status === "queued" || agent.status === "running")
      .forEach((agent) => {
        agent.status = "skipped"
        agent.endedAt = at
      })
    if (stage.status === "queued" || stage.status === "running") stage.status = "skipped"
  })
  run.status = status
  run.error = error
  run.finishedAt = at
}

/** The title of a run that was not given one: the start of its question or task. */
function subject(template: Template, input: Json) {
  const text = template.fields.flatMap((field) => {
    const value = isRecord(input) ? input[field.name] : undefined
    return (field.type === "text" || field.type === "longtext") && typeof value === "string" ? [value] : []
  })[0]
  return (text ?? template.title).replace(/\s+/g, " ").trim().slice(0, 80)
}
