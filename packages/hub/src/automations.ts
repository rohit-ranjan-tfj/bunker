// Things that happen at a time: reminders, and tasks an agent or a swarm does by itself, once or on a schedule.
//
// The harness has a scheduler of its own, built for an agent that wants to wake its own conversation later. It
// cannot start a fresh conversation for each run without a parent, its runs wait for permission answers with
// nobody there to give them, and it does not keep what the agent said. So Bunker keeps its own small schedule
// here: each task runs in a new, ordinary conversation, every question it would ask is answered no, and what it
// said lands in the inbox. Times and repeats are read by `when.ts`, with the same cron reader the harness uses.

import { randomUUID } from "node:crypto"
import { stat } from "node:fs/promises"
import path from "node:path"
import type { Automation, AutomationAction, AutomationPreview, AutomationRun, AutomationsInfo, HubEvent } from "./api"
import type { Db } from "./db"
import type { Home } from "./home"
import type { Inbox } from "./inbox"
import { invalid, notFound, type createRouter } from "./router"
import type { Sessions } from "./sessions"
import type { HubTool } from "./tools/server"
import { describeSchedule, distance, localZone, nextDue, parseRepeat, parseWhen, stamp, type Schedule } from "./when"

type Stored = Omit<Automation, "scheduleText">

export type SwarmOutcome = {
  readonly id: string
  readonly status: string
  readonly text?: string
  readonly error?: string
}

export type AutomationsOptions = {
  readonly home: Home
  readonly db: Db
  readonly router: ReturnType<typeof createRouter>
  readonly emit: (event: HubEvent) => void
  readonly inbox: Inbox
  readonly sessions: Pick<Sessions, "run">
  readonly defaultModel: () => Promise<string | undefined> | string | undefined
  /** Starts a swarm and waits until it has ended. */
  readonly swarm?: (input: {
    template: string
    input: unknown
    model?: string
    title: string
    /** Form fields that are folders of documents, by field name: to be read when the run starts. */
    folders?: Readonly<Record<string, string>>
  }) => Promise<SwarmOutcome>
  /** The names of the swarm templates that exist. */
  readonly templates?: () => readonly string[]
  readonly now?: () => number
  /** The longest one task may take. Default 30 minutes. */
  readonly taskTimeoutMs?: number
}

/** Later than this and the inbox says so. */
const LATE_MS = 60_000
/** The timer never sleeps longer than this, so a changed clock or a long sleep of the Mac is noticed. */
const LONGEST_SLEEP_MS = 30_000
const MOST = 200
/** The longest time limit one task can be given: a night. */
const MOST_MINUTES = 12 * 60
const AGENTS = ["chat", "work", "code"] as const

const cut = (text: string, length: number) => {
  const line = text.trim().split("\n")[0]
  return line.length <= length ? line : `${line.slice(0, length - 1).replace(/\s+\S*$/, "")}…`
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "")

export function createAutomations(options: AutomationsOptions) {
  const records = options.db.records<Stored>("automations")
  const now = options.now ?? Date.now
  const running = new Set<string>()
  const state: { timer?: ReturnType<typeof setTimeout>; started: boolean; closed: boolean; heavy: Promise<unknown> } = {
    started: false,
    closed: false,
    heavy: Promise.resolve(),
  }

  const view = (stored: Stored): Automation => ({ ...stored, scheduleText: describeSchedule(stored.schedule) })
  const order = { active: 0, paused: 1, done: 2 }
  const list = () =>
    records
      .list()
      .toSorted(
        (a, b) =>
          order[a.status] - order[b.status] ||
          (a.status === "done" ? (b.last?.at ?? 0) - (a.last?.at ?? 0) : (a.nextDue ?? 0) - (b.nextDue ?? 0)),
      )
  const info = (): AutomationsInfo => ({ automations: list().map(view), running: [...running], zone: localZone() })
  const changed = () => options.emit({ type: "automations.updated" })
  const save = (stored: Stored) => {
    records.put(stored.id, stored)
    changed()
    return stored
  }
  const find = (id: unknown) => records.get(typeof id === "string" ? id : "") ?? notFound("That automation")

  /** Reads "when" and "how often" into a schedule and its first time. */
  function plan(input: { when?: unknown; repeat?: unknown }, at: number): { schedule: Schedule; first: number } {
    const when = text(input.when)
    const repeat = text(input.repeat)
    if (!when) {
      // "every 2 hours" and a cron line say enough by themselves; "daily" does not say at what time.
      const loose = repeat ? parseRepeat(repeat, at) : invalid("Say when it should happen.")
      if (!loose.ok) return invalid(loose.error)
      if (loose.value.type === "every") {
        const first = at + loose.value.everyMs
        return { schedule: { ...loose.value, from: first }, first }
      }
      const first = repeat.split(/\s+/).length === 5 ? nextDue(loose.value, at) : undefined
      if (first === undefined) return invalid('Say when it should first happen, for example "tomorrow 9am".')
      return { schedule: loose.value, first }
    }
    const first = parseWhen(when, at)
    if (!first.ok) return invalid(first.error)
    const schedule = parseRepeat(repeat, first.value)
    if (!schedule.ok) return invalid(schedule.error)
    // "tomorrow 9am, every monday" starts on the first Monday from tomorrow, at nine.
    const start = schedule.value.type === "cron" ? nextDue(schedule.value, first.value - 1) : first.value
    if (start === undefined) return invalid("That schedule never happens.")
    return { schedule: schedule.value, first: start }
  }

  async function readAction(raw: unknown): Promise<AutomationAction> {
    if (!isRecord(raw)) return invalid("Say what should happen.")
    if (raw.type === "remind") {
      const words = text(raw.text)
      if (!words) return invalid("Say what the reminder is about.")
      return { type: "remind", text: words.slice(0, 500) }
    }
    if (raw.type === "prompt") {
      const prompt = text(raw.prompt)
      const agent = AGENTS.find((name) => name === raw.agent)
      if (!prompt) return invalid("Write what the agent should do.")
      if (!agent) return invalid("Choose who does it: chat, work or code.")
      const directory = text(raw.directory)
      if (agent === "code" && !directory) return invalid("Choose the project folder the Code agent works in.")
      if (directory) {
        if (!path.isAbsolute(directory)) return invalid("The folder must be a full path.")
        const found = await stat(directory).catch(() => undefined)
        if (!found?.isDirectory()) return invalid(`There is no folder at ${directory}.`)
      }
      const model = text(raw.model)
      const minutes = raw.minutes === undefined || raw.minutes === null ? undefined : Number(raw.minutes)
      if (minutes !== undefined && !(Number.isInteger(minutes) && minutes >= 1 && minutes <= MOST_MINUTES))
        return invalid(`The time limit is a whole number of minutes, at most ${MOST_MINUTES}.`)
      return {
        type: "prompt",
        agent,
        prompt: prompt.slice(0, 8000),
        ...(directory ? { directory } : {}),
        ...(model ? { model } : {}),
        ...(minutes ? { minutes } : {}),
      }
    }
    if (raw.type === "swarm") {
      const template = text(raw.template)
      if (!options.swarm) return invalid("Swarms are not available here.")
      if (!template || (options.templates && !options.templates().includes(template)))
        return invalid("Choose a swarm template.")
      const model = text(raw.model)
      const folders = Object.fromEntries(
        Object.entries(isRecord(raw.folders) ? raw.folders : {}).flatMap(([field, folder]) =>
          text(folder) ? [[field, text(folder)] as const] : [],
        ),
      )
      return {
        type: "swarm",
        template,
        input: raw.input ?? {},
        ...(model ? { model } : {}),
        ...(Object.keys(folders).length > 0 ? { folders } : {}),
      }
    }
    return invalid("Say what should happen: a reminder, a task for an agent, or a swarm.")
  }

  const nameOf = (action: AutomationAction) =>
    action.type === "remind"
      ? cut(action.text, 60)
      : action.type === "prompt"
        ? cut(action.prompt, 60)
        : `Swarm: ${action.template}`

  async function create(input: Record<string, unknown>, by: Automation["by"]) {
    if (records.list().length >= MOST) invalid(`There are already ${MOST} automations. Delete some first.`)
    const at = now()
    const { schedule, first } = plan(input, at)
    const action = await readAction(input.action)
    const stored: Stored = {
      id: randomUUID(),
      name: text(input.name).slice(0, 120) || nameOf(action),
      schedule,
      asked: { when: text(input.when), repeat: text(input.repeat) },
      action,
      status: "active",
      nextDue: first,
      runs: 0,
      created: at,
      by,
    }
    save(stored)
    arm()
    return view(stored)
  }

  /** What one run does. Answers with how it went; never throws. */
  async function act(automation: Stored, late: number): Promise<AutomationRun> {
    const at = now()
    const about = { automation: { id: automation.id, name: automation.name } }
    const lateness = late > LATE_MS ? { late } : {}
    const action = automation.action
    if (action.type === "remind") {
      options.inbox.add({ kind: "reminder", title: action.text, ...about, ...lateness })
      return { at, outcome: "done" }
    }
    const started = Date.now()
    const seconds = () => Math.round((Date.now() - started) / 1000)
    const failed = (message: string, extra: { session?: { id: string; agent: string }; swarm?: string } = {}) => {
      options.inbox.add({ kind: "failure", title: automation.name, body: message, ...about, ...lateness, ...extra })
      return { at, outcome: "failed" as const, note: cut(message, 160), seconds: seconds() }
    }
    if (action.type === "swarm") {
      const swarm = options.swarm
      if (!swarm) return failed("Swarms are not available here.")
      const done = await swarm({
        template: action.template,
        input: action.input,
        model: action.model,
        title: automation.name,
        folders: action.folders,
      }).catch((cause: unknown) => ({ id: "", status: "failed", error: describe(cause), text: undefined }))
      if (done.status !== "done")
        return failed(done.error ?? "The swarm did not finish.", done.id ? { swarm: done.id } : {})
      options.inbox.add({
        kind: "result",
        title: automation.name,
        body: done.text ?? "The swarm finished without a written result.",
        swarm: done.id,
        ...about,
        ...lateness,
      })
      return { at, outcome: "done", seconds: seconds() }
    }
    const model = action.model ?? (await options.defaultModel())
    if (!model) return failed("No model is installed to do this with. Get one in Models.")
    const directory =
      action.directory ??
      (action.agent === "chat" ? options.home.chat : action.agent === "work" ? options.home.work : "")
    const done = await options.sessions
      .run({
        agent: action.agent,
        directory,
        model,
        prompt: action.prompt,
        // Nobody is there to say yes, so the answer to every question is no, and the inbox says what was asked.
        asks: "reject",
        timeoutMs: action.minutes ? action.minutes * 60_000 : options.taskTimeoutMs,
      })
      .catch((cause: unknown) => describe(cause))
    if (typeof done === "string") return failed(done)
    options.inbox.add({
      kind: "result",
      title: automation.name,
      body: done.text || "The agent finished without a written answer.",
      session: { id: done.sessionID, agent: action.agent },
      ...(done.rejected.length > 0 ? { refused: done.rejected } : {}),
      ...about,
      ...lateness,
    })
    return {
      at,
      outcome: "done",
      seconds: done.seconds,
      ...(done.rejected.length > 0
        ? { note: `${done.rejected.length} requests refused: nobody was there to allow them.` }
        : {}),
    }
  }

  /** Starts one run. The schedule moves on first, so a crash in the middle cannot make it happen twice. */
  function fire(automation: Stored, input: { late: number; manual?: boolean }) {
    const at = now()
    const next = input.manual ? automation.nextDue : nextDue(automation.schedule, at)
    const moved: Stored = input.manual
      ? automation
      : { ...automation, nextDue: next, status: next === undefined ? "done" : automation.status }
    running.add(automation.id)
    save(moved)
    // Reminders happen at once. Anything that needs a model waits its turn: one heavy task at a time.
    const work = automation.action.type === "remind" ? act(moved, input.late) : queue(() => act(moved, input.late))
    return work
      .catch((cause: unknown): AutomationRun => ({ at, outcome: "failed", note: cut(describe(cause), 160) }))
      .then((last) => {
        running.delete(automation.id)
        // It may have been edited, paused or deleted while it ran: keep what is there now.
        const current = records.get(automation.id)
        if (!current) return changed()
        // A repeating task that ran past its next time skips to the one after, rather than running back to back.
        const passed =
          current.status === "active" &&
          current.schedule.type !== "once" &&
          current.nextDue !== undefined &&
          current.nextDue <= now()
        save({
          ...current,
          runs: current.runs + 1,
          last,
          ...(passed ? { nextDue: nextDue(current.schedule, now()) } : {}),
        })
        arm()
      })
  }

  function queue<Result>(work: () => Promise<Result>): Promise<Result> {
    const next = state.heavy.then(work, work)
    state.heavy = next.catch(() => undefined)
    return next
  }

  /** Runs everything that is due, then sets the timer for what comes next. Resolves when those runs have ended. */
  async function check() {
    if (state.closed) return
    const at = now()
    const due = records
      .list()
      .filter((item) => item.status === "active" && item.nextDue !== undefined && item.nextDue <= at)
      .filter((item) => !running.has(item.id))
    const work = due.map((item) => fire(item, { late: at - (item.nextDue ?? at) }))
    arm()
    await Promise.all(work)
  }

  function arm() {
    clearTimeout(state.timer)
    if (!state.started || state.closed) return
    const due = records
      .list()
      .filter((item) => item.status === "active" && item.nextDue !== undefined && !running.has(item.id))
      .map((item) => item.nextDue ?? 0)
    if (due.length === 0) return
    const wait = Math.min(Math.max(Math.min(...due) - now(), 0) + 25, LONGEST_SLEEP_MS)
    state.timer = setTimeout(() => void check().catch(() => undefined), wait)
  }

  const router = options.router
  router.get("/automations", info)

  router.post("/automations", async ({ body }) => create(await body<Record<string, unknown>>(), "user"))

  router.post("/automations/preview", async ({ body }): Promise<AutomationPreview> => {
    const { schedule, first } = plan(await body<Record<string, unknown>>(), now())
    const times = Array.from({ length: 3 }).reduce<number[]>((found) => {
      const next = found.length === 0 ? first : nextDue(schedule, found[found.length - 1])
      return next === undefined || found.includes(next) ? found : [...found, next]
    }, [])
    return { first, scheduleText: describeSchedule(schedule), times }
  })

  router.put("/automations", async ({ body }) => {
    const input = await body<Record<string, unknown>>()
    const current = find(input.id)
    const at = now()
    const { schedule, first } = plan(input, at)
    const action = await readAction(input.action)
    const stored: Stored = {
      ...current,
      name: text(input.name).slice(0, 120) || nameOf(action),
      schedule,
      asked: { when: text(input.when), repeat: text(input.repeat) },
      action,
      // A new time brings back one that was done; a paused one stays paused.
      status: current.status === "paused" ? "paused" : "active",
      nextDue: first,
    }
    save(stored)
    arm()
    return view(stored)
  })

  router.post("/automations/pause", async ({ body }) => {
    const current = find((await body<{ id?: string }>()).id)
    if (current.status !== "active") return view(current)
    const stored = save({ ...current, status: "paused" })
    arm()
    return view(stored)
  })

  router.post("/automations/resume", async ({ body }) => {
    const current = find((await body<{ id?: string }>()).id)
    if (current.status !== "paused") return view(current)
    const at = now()
    // A one-off that was missed while paused happens now; a repeating one waits for its next time.
    const next =
      current.schedule.type === "once" || (current.nextDue ?? 0) > at ? current.nextDue : nextDue(current.schedule, at)
    const stored = save({ ...current, status: next === undefined ? "done" : "active", nextDue: next })
    void check().catch(() => undefined)
    return view(stored)
  })

  router.post("/automations/run", async ({ body }) => {
    const current = find((await body<{ id?: string }>()).id)
    if (running.has(current.id)) invalid("It is already running.")
    void fire(current, { late: 0, manual: true })
    return view(current)
  })

  router.delete("/automations", async ({ body }) => {
    const current = find((await body<{ id?: string }>()).id)
    records.remove(current.id)
    changed()
    arm()
    return { ok: true }
  })

  const reminders = () => list().filter((item) => item.action.type === "remind" && item.status !== "done")
  const short = (id: string) => id.slice(0, 8)
  const line = (item: Stored) =>
    `${short(item.id)}: "${item.action.type === "remind" ? item.action.text : item.name}", ${
      item.status === "paused" ? "paused" : item.nextDue ? stamp(item.nextDue) : "no time"
    }${item.schedule.type === "once" ? "" : `, ${describeSchedule(item.schedule).toLowerCase()}`}`

  /** For agents: "remind me to ..." in any conversation. */
  const tool: HubTool = {
    name: "remind",
    description:
      "Set a reminder for the user: at that time it appears as a notification on the Mac and in the Inbox. Also lists and cancels reminders.",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "What to remind the user of, in a few words." },
        when: {
          type: "string",
          description: 'When, such as "in 20 minutes", "tomorrow 9am", "friday 17:30" or "2026-12-25 09:00".',
        },
        repeat: {
          type: "string",
          description: 'Only if it repeats: "daily", "weekdays", "weekly" or "every 2 hours".',
        },
        action: { type: "string", enum: ["set", "list", "cancel"], description: "Default set." },
        id: { type: "string", description: "For cancel: the id that list shows." },
      },
    },
    async run(args) {
      const action = text(args.action) || "set"
      if (action === "list") {
        const all = reminders()
        return all.length === 0 ? "There are no reminders." : `It is now ${stamp(now())}.\n${all.map(line).join("\n")}`
      }
      if (action === "cancel") {
        const id = text(args.id)
        const found = id ? reminders().filter((item) => item.id.startsWith(id)) : []
        if (found.length !== 1)
          return { text: "Give the id of one reminder. Use action list to see the ids.", failed: true }
        records.remove(found[0].id)
        changed()
        arm()
        return `Cancelled the reminder "${found[0].name}".`
      }
      if (reminders().filter((item) => item.by === "agent").length >= 50)
        return { text: "There are already 50 reminders set from conversations. Cancel some first.", failed: true }
      const made = await create(
        { when: args.when, repeat: args.repeat, action: { type: "remind", text: args.text } },
        "agent",
      ).catch((cause: unknown) => describe(cause))
      if (typeof made === "string") return { text: made, failed: true }
      const first = made.nextDue ?? now()
      const again = made.schedule.type === "once" ? "" : `, then ${made.scheduleText.toLowerCase()}`
      return `Reminder set for ${stamp(first)} (${distance(first, now())})${again}: "${made.name}". Its id is ${short(made.id)}.`
    },
  }

  return {
    info,
    create,
    check,
    tool,
    /** Starts the clock. Anything that came due while Bunker was not running happens now, once. */
    start() {
      state.started = true
      void check().catch(() => undefined)
    },
    close() {
      state.closed = true
      clearTimeout(state.timer)
    },
  }
}

const describe = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

export type Automations = ReturnType<typeof createAutomations>
