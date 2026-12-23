// The agent loop: look at the page, ask the model for one action, do it, repeat.
//
// Two drivers share the loop. `snapshot` shows any text model the page as text with refs. `molmoweb` shows
// MolmoWeb 2 a screenshot and gets back coordinates. The loop itself only waits for the user's hand-back, stops a
// model that repeats itself, and maps what the model decided onto session actions; the session enforces the rules.

import { MolmoWeb } from "./driver-molmoweb"
import type { Turn } from "./driver-molmoweb"
import { SnapshotDriver } from "./driver-snapshot"
import type { Past } from "./driver-snapshot"
import type { Complete, Message, Parsed, StepAction } from "./model"
import type { ActionResult, Screenshot, Session } from "./types"

export type Step = {
  /** Counted from 0. */
  readonly index: number
  readonly thought: string
  /** Missing when the model's reply held no usable action; `result.message` then says what was wrong with it. */
  readonly action?: StepAction
  readonly result: ActionResult
  /** The address after the action. */
  readonly url: string
  /** What the model was shown (MolmoWeb driver only). */
  readonly screenshot?: Screenshot
}

export type TaskOptions = {
  readonly session: Session
  readonly goal: string
  readonly driver: "snapshot" | "molmoweb"
  readonly complete: Complete
  /** Default 25. */
  readonly maxSteps?: number
  readonly signal?: AbortSignal
  readonly onStep?: (step: Step) => void
}

export type TaskResult = {
  /**
   * `done`: the model finished; `answer` is its result. `needs-user`: the user has to act or answer; `answer` says
   * what for. `stopped`: the signal was aborted. `failed`: no result; `answer` says why.
   */
  readonly status: "done" | "stopped" | "failed" | "needs-user"
  readonly answer?: string
  readonly steps: readonly Step[]
}

/** One look at the page and the model's decision about it. */
type Move = {
  readonly parsed: Parsed
  /** Identifies what the model saw, to notice when it repeats an action on an unchanged page. */
  readonly page: string
  readonly screenshot?: Screenshot
  /** An unusable reply ends the task: this driver has already asked the model again. */
  readonly fatal?: boolean
}

type Driver = {
  readonly next: () => Promise<Move>
  /** Tells the driver what a step did, for its next request. `reading` is the page text a `read` fetched. */
  readonly record: (action: StepAction | undefined, result: ActionResult, reading?: string) => void
  /** A refused password, code or card field ends the task, for a model that has no way to ask the user. */
  readonly stopsOnSecret: boolean
}

const REPEAT_LIMIT = 3
const NUDGE =
  "Not done: you chose this same action 3 times and the page did not change. Choose a different action, or finish with what you have."
const WAIT_MS = 1_500

export async function runTask(options: TaskOptions): Promise<TaskResult> {
  const session = options.session
  const maxSteps = options.maxSteps ?? 25
  const driver = options.driver === "molmoweb" ? molmoweb(options) : snapshot(options)
  const steps: Step[] = []
  const repeats = new Map<string, number>()
  const guard = { nudged: false }
  const finish = (status: TaskResult["status"], answer?: string): TaskResult => ({ status, answer, steps })
  const aborted = new Promise<"aborted">((resolve) => {
    if (options.signal?.aborted) return resolve("aborted")
    options.signal?.addEventListener("abort", () => resolve("aborted"), { once: true })
  })

  while (steps.length < maxSteps) {
    // The user may be driving. Their hand-back, not a timer, lets the agent look at the page again.
    if ((await Promise.race([session.agentTurn(), aborted])) === "aborted") return finish("stopped")
    if (session.closed()) return finish("failed", "The browser session was closed.")
    const move = await Promise.race([driver.next().catch(asError), aborted])
    if (move === "aborted" || options.signal?.aborted) return finish("stopped")
    if (move instanceof Error) return finish("failed", `The step could not be completed: ${move.message}`)
    const parsed = move.parsed
    if (move.fatal && !parsed.ok) return finish("failed", `The model did not give a usable action: ${parsed.error}`)

    const key = `${move.page}\n${parsed.ok ? JSON.stringify(parsed.action) : "unusable reply"}`
    const count = (repeats.get(key) ?? 0) + 1
    repeats.set(key, count)
    const repeated = count >= REPEAT_LIMIT
    if (repeated && guard.nudged)
      return finish("failed", "Stopped: the model kept repeating the same action on a page that did not change.")
    if (repeated) guard.nudged = true

    // A repeated action is not done a third time; the model is told so instead, once.
    const done = repeated || !parsed.ok ? undefined : await Promise.race([perform(session, parsed.action), aborted])
    if (done === "aborted") return finish("stopped")
    const result: ActionResult = done?.result ?? {
      ok: false,
      message: repeated ? NUDGE : parsed.ok ? "" : parsed.error,
      urlChanged: false,
      code: "error",
    }
    const action = parsed.ok ? parsed.action : undefined
    driver.record(action, result, done?.reading)
    const step: Step = {
      index: steps.length,
      thought: parsed.thought,
      action,
      result,
      url: session.url(),
      screenshot: move.screenshot,
    }
    steps.push(step)
    options.onStep?.(step)

    if (repeated || !parsed.ok) continue
    if (parsed.action.action === "done") return finish("done", parsed.action.answer ?? "")
    if (parsed.action.action === "ask_user") return finish("needs-user", parsed.action.text ?? "")
    if (result.code === "needs-user" && driver.stopsOnSecret) return finish("needs-user", result.message)
  }
  return finish("failed", `No result after ${maxSteps} steps.`)
}

/** Does what the model decided. The page text a `read` fetched comes back beside the result. */
async function perform(session: Session, action: StepAction): Promise<{ result: ActionResult; reading?: string }> {
  const told = (message: string): ActionResult => ({ ok: true, message, urlChanged: false })
  if (action.action === "done") return { result: told("Finished.") }
  if (action.action === "ask_user") return { result: told("Asked the user.") }
  if (action.action === "read") {
    const reading = await session.text().catch(() => undefined)
    if (reading === undefined)
      return { result: { ok: false, message: "The page text could not be read.", urlChanged: false, code: "error" } }
    return { result: told("Read the full text of the page."), reading }
  }
  if (action.action === "click") {
    if (action.ref) return { result: await session.act({ type: "click", ref: action.ref, count: action.count }) }
    return { result: await session.act({ type: "click", x: action.x ?? 0, y: action.y ?? 0, count: action.count }) }
  }
  if (action.action === "type")
    return {
      result: await session.act({ type: "type", ref: action.ref, text: action.text ?? "", submit: action.submit }),
    }
  if (action.action === "press") return { result: await session.act({ type: "press", key: action.key ?? "" }) }
  if (action.action === "scroll")
    return {
      result: await session.act({ type: "scroll", direction: action.direction ?? "down", amount: action.amount }),
    }
  if (action.action === "navigate") return { result: await session.act({ type: "navigate", url: action.url ?? "" }) }
  if (action.action === "back") return { result: await session.act({ type: "back" }) }
  return { result: await session.act({ type: "wait", ms: action.ms ?? WAIT_MS }) }
}

function snapshot(options: TaskOptions): Driver {
  const history: Past[] = []
  const carry: { reading?: string } = {}
  const ask = async (messages: Message[]) => {
    const reply = await options.complete({
      messages,
      schema: SnapshotDriver.SCHEMA,
      maxTokens: SnapshotDriver.MAX_TOKENS,
      temperature: SnapshotDriver.TEMPERATURE,
      signal: options.signal,
    })
    return reply.text
  }
  return {
    stopsOnSecret: false,
    async next() {
      const page = await options.session.snapshot()
      const messages = SnapshotDriver.request({
        goal: options.goal,
        url: page.url,
        title: page.title,
        page: page.text,
        history,
        reading: carry.reading,
      })
      const fingerprint = `${page.url}\n${Bun.hash(page.text)}`
      const first = await ask(messages)
      const parsed = SnapshotDriver.parse(first)
      if (parsed.ok) return { parsed, page: fingerprint }
      // One more try, with the reason the first reply could not be used.
      const second = await ask(SnapshotDriver.retry(messages, first, parsed.error))
      return { parsed: SnapshotDriver.parse(second), page: fingerprint, fatal: true }
    },
    record(action, result, reading) {
      if (action) history.push({ action, result })
      carry.reading = reading
    },
  }
}

function molmoweb(options: TaskOptions): Driver {
  const turns: Turn[] = []
  const last = { observation: "" }
  return {
    stopsOnSecret: true,
    async next() {
      // PNG, as in Ai2's harness: the model reads small text, which JPEG smears.
      const screenshot = await options.session.screenshot({ format: "png" })
      const url = options.session.url()
      turns.push({
        role: "user",
        text: MolmoWeb.userText({ first: turns.length === 0, goal: options.goal, url, observation: last.observation }),
      })
      const reply = await options.complete({
        messages: MolmoWeb.request(turns, screenshot),
        maxTokens: MolmoWeb.MAX_TOKENS,
        temperature: MolmoWeb.TEMPERATURE,
        signal: options.signal,
      })
      turns.push({ role: "assistant", text: reply.text })
      return {
        parsed: MolmoWeb.parse(reply.text, screenshot),
        page: `${url}\n${Bun.hash(screenshot.data)}`,
        screenshot,
      }
    },
    record(action, result) {
      // After a success the model hears the sentence it was trained on; when the browser refused, it hears why.
      last.observation = action && result.ok ? MolmoWeb.observe(action) : result.message
    },
  }
}

const asError = (error: unknown) => (error instanceof Error ? error : new Error(String(error)))
