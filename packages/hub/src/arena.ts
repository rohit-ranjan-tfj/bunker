// The arena: one question put to several models, one after another, with the answers kept side by side.
//
// Only one model fits in memory at a time, so the models take turns: the one already loaded goes first, and each
// of the others is loaded when its turn comes. The reader can mark the answer they liked best; the tally of those
// marks is this Mac's own ranking of its models.

import { randomUUID } from "node:crypto"
import type { ArenaAnswer, ArenaInfo, ArenaInput, ArenaRun, HubEvent } from "./api"
import type { StreamCall } from "./complete"
import type { Db } from "./db"
import { HttpError, invalid, notFound, type createRouter } from "./router"

const MOST_MODELS = 4
const KEEP = 60
const PUBLISH_MS = 200

export type ArenaOptions = {
  readonly db: Db
  readonly router: ReturnType<typeof createRouter>
  readonly emit: (event: HubEvent) => void
  readonly stream: StreamCall
  /** The chat models that can run, by id. */
  readonly models: () => Promise<readonly { readonly id: string; readonly name: string; readonly quant?: string }[]>
  /** The model in memory right now, if any. */
  readonly loaded: () => string | undefined
  readonly now?: () => number
}

export function createArena(options: ArenaOptions) {
  const now = options.now ?? Date.now
  const runs = options.db.records<ArenaRun>("arena")
  const state: { run?: ArenaRun; stop?: AbortController; timer?: ReturnType<typeof setTimeout>; work?: Promise<void> } =
    {}

  // A run cut short by a restart is shown as stopped.
  runs
    .list()
    .filter((run) => run.status === "running")
    .forEach((run) =>
      runs.put(run.id, {
        ...run,
        status: "stopped",
        answers: run.answers.map((answer) =>
          answer.status === "done" || answer.status === "failed" ? answer : { ...answer, status: "stopped" },
        ),
      }),
    )

  const list = () => runs.list().toSorted((a, b) => b.at - a.at)

  function info(): ArenaInfo {
    const all = list()
    const tally = new Map<string, { model: string; name: string; picked: number; shown: number }>()
    all
      .filter((run) => run.picked)
      .forEach((run) =>
        run.answers.forEach((answer) => {
          const entry = tally.get(answer.model) ?? { model: answer.model, name: answer.name, picked: 0, shown: 0 }
          tally.set(answer.model, {
            ...entry,
            name: answer.name,
            shown: entry.shown + 1,
            picked: entry.picked + (run.picked === answer.model ? 1 : 0),
          })
        }),
      )
    return {
      runs: all.map((run) => ({
        id: run.id,
        at: run.at,
        prompt: run.prompt,
        status: run.status,
        picked: run.picked,
        models: run.answers.map((answer) => answer.name),
      })),
      running: state.run?.id,
      tally: Array.from(tally.values()).toSorted((a, b) => b.picked - a.picked || b.shown - a.shown),
    }
  }

  const current = (id: string) => (state.run?.id === id ? state.run : runs.get(id))

  /** Saves the run in progress and tells the pages, at most a few times a second while words arrive. */
  function publish(immediate = false) {
    const send = () => {
      state.timer = undefined
      if (!state.run) return
      runs.put(state.run.id, state.run)
      options.emit({ type: "arena.updated", id: state.run.id })
    }
    if (immediate) {
      clearTimeout(state.timer)
      return send()
    }
    state.timer ??= setTimeout(send, PUBLISH_MS)
  }

  function change(model: string, patch: (answer: ArenaAnswer) => ArenaAnswer) {
    if (!state.run) return
    state.run = {
      ...state.run,
      answers: state.run.answers.map((answer) => (answer.model === model ? patch(answer) : answer)),
    }
  }

  async function ask(run: ArenaRun, model: string, signal: AbortSignal) {
    change(model, (answer) => ({ ...answer, status: "loading" }))
    publish(true)
    const result = await options
      .stream({
        model,
        agent: "arena",
        messages: [{ role: "user", content: run.prompt }],
        maxTokens: run.maxTokens,
        thinking: run.thinking,
        signal,
        onText(piece, kind) {
          change(model, (answer) =>
            kind === "answer"
              ? { ...answer, status: "writing", text: answer.text + piece }
              : { ...answer, status: "writing", thinking: (answer.thinking ?? "") + piece },
          )
          publish()
        },
      })
      .catch((cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause))))
    if (result instanceof Error) {
      change(model, (answer) =>
        signal.aborted ? { ...answer, status: "stopped" } : { ...answer, status: "failed", error: result.message },
      )
      return publish(true)
    }
    change(model, (answer) => ({
      ...answer,
      status: "done",
      text: result.text,
      thinking: result.thinking || undefined,
      firstMs: result.firstMs,
      seconds: Math.round(result.durationMs / 100) / 10,
      tokens: result.completionTokens,
      tokensPerSecond:
        result.completionTokens && result.writingMs > 0
          ? Math.round((result.completionTokens / result.writingMs) * 10_000) / 10
          : undefined,
    }))
    publish(true)
  }

  async function work(order: readonly string[], signal: AbortSignal) {
    for (const model of order) {
      if (signal.aborted) break
      const run = state.run
      if (!run) break
      await ask(run, model, signal)
    }
    if (!state.run) return
    state.run = {
      ...state.run,
      status: signal.aborted ? "stopped" : "done",
      answers: state.run.answers.map((answer) =>
        answer.status === "waiting" || answer.status === "loading" || answer.status === "writing"
          ? { ...answer, status: "stopped" }
          : answer,
      ),
    }
    publish(true)
    state.run = undefined
    state.stop = undefined
    // Only the newest comparisons are kept.
    list()
      .slice(KEEP)
      .forEach((old) => runs.remove(old.id))
    options.emit({ type: "arena.updated", id: order[0] ?? "" })
  }

  async function start(input: Partial<Record<keyof ArenaInput, unknown>>) {
    if (state.run) throw new HttpError(409, "A comparison is already running. Wait for it or stop it.", "busy")
    const prompt = typeof input.prompt === "string" ? input.prompt.trim() : ""
    if (!prompt) return invalid("Write the question to ask.")
    const wanted = Array.isArray(input.models)
      ? [...new Set(input.models.filter((item): item is string => typeof item === "string"))]
      : []
    if (wanted.length < 2) return invalid("Choose at least two models to compare.")
    if (wanted.length > MOST_MODELS) return invalid(`Choose at most ${MOST_MODELS} models.`)
    const known = await options.models()
    const chosen = wanted.map((id) => known.find((model) => model.id === id))
    if (chosen.some((model) => !model)) return invalid("One of the chosen models is not installed.")
    const maxTokens =
      typeof input.maxTokens === "number" && Number.isFinite(input.maxTokens)
        ? Math.max(64, Math.min(4000, Math.round(input.maxTokens)))
        : 1200
    const run: ArenaRun = {
      id: randomUUID(),
      at: now(),
      prompt,
      thinking: input.thinking === true,
      maxTokens,
      status: "running",
      answers: chosen.flatMap((model) =>
        model
          ? [
              {
                model: model.id,
                name: [model.name, model.quant].filter(Boolean).join(" "),
                status: "waiting" as const,
                text: "",
              },
            ]
          : [],
      ),
    }
    state.run = run
    const stop = new AbortController()
    state.stop = stop
    publish(true)
    // The model already in memory answers first, which saves loading it again later.
    const loaded = options.loaded()
    const order = [...wanted].sort((a, b) => Number(b === loaded) - Number(a === loaded))
    state.work = work(order, stop.signal)
    return run
  }

  const router = options.router
  router.get("/arena", info)
  router.get("/arena/run", ({ url }) => current(url.searchParams.get("id") ?? "") ?? notFound("That comparison"))
  router.post("/arena", async ({ body }) => start(await body<Partial<Record<keyof ArenaInput, unknown>>>()))
  router.post("/arena/stop", () => {
    state.stop?.abort()
    return info()
  })
  router.post("/arena/pick", async ({ body }) => {
    const { id, model } = await body<{ id?: string; model?: string }>()
    const run = current(id ?? "") ?? notFound("That comparison")
    if (model !== undefined && !run.answers.some((answer) => answer.model === model))
      return invalid("That model did not answer in this comparison.")
    const next = { ...run, picked: model }
    if (state.run?.id === run.id) state.run = next
    runs.put(run.id, next)
    options.emit({ type: "arena.updated", id: run.id })
    return next
  })
  router.delete("/arena", async ({ body }) => {
    const { id } = await body<{ id?: string }>()
    if (id && state.run?.id === id) state.stop?.abort()
    if (id) runs.remove(id)
    options.emit({ type: "arena.updated", id: id ?? "" })
    return info()
  })

  return {
    info,
    start,
    /** Resolves when the run in progress has ended. */
    idle: () => state.work ?? Promise.resolve(),
    close() {
      state.stop?.abort()
      clearTimeout(state.timer)
    },
  }
}
