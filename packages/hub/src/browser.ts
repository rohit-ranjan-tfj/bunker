// The browser: the hub's side of the Browser pane and of the `browser` tool agents use.
//
// @bunker/browser owns Chromium, the rules about where it may go, and the agent loop. This file gives it the
// user's settings, a way to ask the user (a new site, a form, a download), model calls through the gateway, and
// routes for the app: the live view, take-over, and tasks.

import {
  BrowserError,
  createBrowser,
  runTask,
  type Action,
  type ApprovalRequest,
  type LiveFrame,
  type Policy,
  type Session,
  type Step,
  type UserInput,
} from "@bunker/browser"
import { readdir } from "node:fs/promises"
import path from "node:path"
import type {
  BrowserApproval,
  BrowserInfo,
  BrowserSessionInfo,
  BrowserSettings,
  BrowserTask,
  HubEvent,
  LocalModel,
} from "./api"
import type { CompleteCall } from "./complete"
import type { Db } from "./db"
import type { Home } from "./home"
import { HttpError, invalid, type createRouter } from "./router"
import type { HubTool } from "./tools/server"

export type BrowserOptions = {
  readonly home: Home
  readonly db: Db
  readonly router: ReturnType<typeof createRouter>
  readonly emit: (event: HubEvent) => void
  readonly offline: () => boolean
  readonly complete: CompleteCall
  readonly models: () => Promise<LocalModel[]>
  readonly defaultModel: () => Promise<string | undefined> | string | undefined
  /** Show the browser window. For debugging. */
  readonly headed?: boolean
  /** How long a question to the user waits before it counts as a no. */
  readonly approvalTimeoutMs?: number
}

export const defaults: BrowserSettings = { mode: "ask", allow: [], block: [], driver: "auto" }

const MODES: readonly string[] = ["ask", "allow-listed", "open"]
const DRIVERS: readonly string[] = ["auto", "snapshot", "molmoweb"]
/** The live view stops a little after the last time the app asked for a picture. */
const WATCH_MS = 6_000
/** At most this many "new picture" events a second reach the app. */
const FRAME_GAP_MS = 180
const KEPT_TASKS = 20
const TOOL_PAGE_CHARS = 3_500

type Pending = { readonly approval: BrowserApproval; readonly answer: (approved: boolean) => void }
type Watch = { frame?: LiveFrame; stop?: () => void; timer?: ReturnType<typeof setTimeout>; told: number }
type Running = { task: BrowserTask; readonly controller: AbortController }

const patterns = (value: unknown, what: string) => {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
    invalid(`${what} must be a list of site names.`)
  return [...new Set((value as string[]).map((item) => item.trim().toLowerCase()).filter(Boolean))]
}

export function createBrowserRoutes(options: BrowserOptions) {
  const browsers = path.join(options.home.tools, "browsers")
  const settings = options.db.setting<BrowserSettings>("browser", defaults)
  const pending = new Map<string, Pending>()
  const watches = new Map<string, Watch>()
  const labels = new Map<string, string>()
  const tasks: Running[] = []
  const state: { agent?: string } = {}

  const changed = () => options.emit({ type: "browser.updated" })
  const policy = (): Policy => {
    const current = settings.get()
    return { mode: current.mode, allow: current.allow, block: current.block }
  }

  /** Puts a question on the user's screen and waits. Nobody answering is a no. */
  const approve = (request: ApprovalRequest) =>
    new Promise<boolean>((resolve) => {
      const id = crypto.randomUUID()
      const timer = setTimeout(() => answer(false), options.approvalTimeoutMs ?? 5 * 60_000)
      const answer = (approved: boolean) => {
        if (!pending.delete(id)) return
        clearTimeout(timer)
        changed()
        resolve(approved)
      }
      pending.set(id, { approval: { id, request, asked: Date.now() }, answer })
      changed()
    })

  const browser = createBrowser({
    policy,
    approve,
    offline: options.offline,
    userDataDir: path.join(options.home.state, "browser-profile"),
    browsersPath: browsers,
    downloadDir: path.join(options.home.files, "downloads"),
    headless: !options.headed,
    onEvent(event) {
      if (event.type === "closed") {
        watches.get(event.session)?.stop?.()
        watches.delete(event.session)
        labels.delete(event.session)
        if (state.agent === event.session) state.agent = undefined
      }
      if (event.type !== "approval-asked" && event.type !== "approval-answered") changed()
    },
  })

  const safely = <Result>(work: Promise<Result>) =>
    work.catch((cause: unknown) => {
      if (cause instanceof BrowserError)
        throw new HttpError(cause.code === "not_installed" ? 503 : 500, cause.message, cause.code)
      throw cause
    })

  const installed = async () =>
    (await readdir(browsers).catch((): string[] => [])).some((name) => name.startsWith("chromium"))

  const find = (id: unknown) => {
    const session = browser.sessions().find((item) => item.id === id)
    if (!session) throw new HttpError(404, "That browser tab is not open.", "not_found")
    return session
  }

  async function open(label: string, url?: string) {
    if (options.offline()) throw new HttpError(409, "Bunker is offline, so the browser is off.", "offline")
    const session = await safely(browser.open())
    labels.set(session.id, label)
    changed()
    if (url) await session.goto(url)
    return session
  }

  const describe = (session: Session): BrowserSessionInfo => ({
    id: session.id,
    url: session.url(),
    title: session.title(),
    controller: session.controller(),
    label: labels.get(session.id) ?? "Tab",
    task: tasks.find((item) => item.task.session === session.id && item.task.status === "running")?.task.id,
  })

  /** The models each way of driving would use: any chat model reads the page as text; MolmoWeb reads screenshots. */
  async function drivers() {
    const models = (await options.models()).filter((model) => model.role === "chat" && model.engine !== "none")
    const general = models.filter((model) => model.purpose !== "browser")
    const preferred = await options.defaultModel()
    const text = general.find((model) => model.id === preferred) ?? general[0]
    const visual = models.find((model) => model.purpose === "browser")
    return { snapshot: text, molmoweb: visual }
  }

  async function info(): Promise<BrowserInfo> {
    const available = await drivers()
    return {
      installed: await installed(),
      running: browser.running(),
      offline: options.offline(),
      settings: settings.get(),
      sessions: browser.sessions().map(describe),
      approvals: [...pending.values()].map((item) => item.approval),
      tasks: tasks.map((item) => item.task).toReversed(),
      drivers: {
        snapshot: available.snapshot && { id: available.snapshot.id, name: available.snapshot.name },
        molmoweb: available.molmoweb && { id: available.molmoweb.id, name: available.molmoweb.name },
      },
    }
  }

  // The live view. Pictures are made only while the app keeps asking for them.

  function watch(session: Session) {
    const current = watches.get(session.id) ?? { told: 0 }
    watches.set(session.id, current)
    current.stop ??= session.frames((frame) => {
      current.frame = frame
      if (frame.at - current.told < FRAME_GAP_MS) return
      current.told = frame.at
      options.emit({ type: "browser.frame", session: session.id, at: frame.at })
    })
    clearTimeout(current.timer)
    current.timer = setTimeout(() => {
      current.stop?.()
      current.stop = undefined
    }, WATCH_MS)
    return current
  }

  async function frame(session: Session, after: number) {
    const current = watch(session)
    if (current.frame) return current.frame.at > after ? current.frame : undefined
    // Nothing has changed on the page since the watch began: one still picture to start with.
    const still = await session.screenshot({ format: "jpeg", quality: 60 })
    current.frame ??= {
      data: still.data,
      mime: "image/jpeg",
      width: still.width,
      height: still.height,
      url: session.url(),
      title: session.title(),
      at: Date.now(),
    }
    return current.frame
  }

  // Tasks: a goal handed to a model that then operates the tab by itself.

  const brief = (step: Step) => ({
    index: step.index,
    thought: step.thought,
    action: step.action
      ? [
          step.action.action,
          step.action.ref,
          step.action.url,
          step.action.key,
          step.action.direction,
          step.action.text === undefined ? undefined : JSON.stringify(step.action.text.slice(0, 80)),
          step.action.x === undefined ? undefined : `(${Math.round(step.action.x)}, ${Math.round(step.action.y ?? 0)})`,
        ]
          .filter(Boolean)
          .join(" ")
      : undefined,
    ok: step.result.ok,
    message: step.result.message,
    url: step.url,
  })

  async function start(input: { goal: string; session?: string; url?: string; driver?: string; maxSteps?: number }) {
    const available = await drivers()
    const wanted = input.driver ?? settings.get().driver
    const driver = wanted === "auto" ? (available.molmoweb ? "molmoweb" : "snapshot") : wanted
    if (driver !== "snapshot" && driver !== "molmoweb") invalid("driver must be auto, snapshot or molmoweb.")
    const model = available[driver]
    if (!model)
      throw new HttpError(
        409,
        driver === "molmoweb" ? "Install MolmoWeb in Models first." : "Install a chat model in Models first.",
        "no_model",
      )
    const session = input.session ? find(input.session) : await open("Task")
    if (tasks.some((item) => item.task.session === session.id && item.task.status === "running"))
      throw new HttpError(409, "This tab already has a task running.", "busy")
    const running: Running = {
      controller: new AbortController(),
      task: {
        id: crypto.randomUUID(),
        session: session.id,
        goal: input.goal,
        driver,
        model: model.id,
        status: "running",
        steps: [],
        started: Date.now(),
      },
    }
    tasks.push(running)
    tasks.splice(0, Math.max(0, tasks.length - KEPT_TASKS))
    session.control("agent")
    changed()
    const update = (patch: Partial<BrowserTask>) => {
      running.task = { ...running.task, ...patch }
      changed()
    }
    // The first page may need the user's yes, so it is opened as part of the task and not before answering.
    const ready = input.url ? session.goto(input.url).then(() => undefined) : Promise.resolve()
    void ready
      .then(() =>
        runTask({
          session,
          goal: input.goal,
          driver,
          maxSteps: input.maxSteps,
          signal: running.controller.signal,
          complete: (request) =>
            options.complete({
              model: model.id,
              messages: request.messages,
              schema: request.schema,
              maxTokens: request.maxTokens,
              temperature: request.temperature,
              // MolmoWeb's own harness samples with top-p 0.8.
              topP: driver === "molmoweb" ? 0.8 : undefined,
              signal: request.signal,
              agent: "browser",
              kind: `browser:${driver}`,
            }),
          onStep: (step) => update({ steps: [...running.task.steps, brief(step)] }),
        }),
      )
      .then(
        (result) => update({ status: result.status, answer: result.answer, ended: Date.now() }),
        (cause: unknown) =>
          update({
            status: "failed",
            answer: cause instanceof Error ? cause.message : String(cause),
            ended: Date.now(),
          }),
      )
    return running.task
  }

  // The tool agents use: one tab of their own, operated one action at a time.

  async function agentSession() {
    const existing = browser.sessions().find((session) => session.id === state.agent)
    if (existing) return existing
    const session = await open("Agent")
    state.agent = session.id
    return session
  }

  const page = async (session: Session) => {
    const snapshot = await session.snapshot({ limit: TOOL_PAGE_CHARS })
    return [
      `Page: ${snapshot.title || "(no title)"}`,
      `Address: ${snapshot.url}`,
      "",
      snapshot.text,
      snapshot.truncated ? '\n(The page continues. Scroll down, or use action "read" for its text.)' : "",
    ].join("\n")
  }

  const word = (args: Record<string, unknown>, name: string) => {
    const value = args[name]
    return typeof value === "string" ? value.trim() : ""
  }

  /** The session action a tool call asks for, or a sentence saying what the call is missing. */
  function toAction(action: string, args: Record<string, unknown>): Action | string {
    if (action === "open")
      return word(args, "url") ? { type: "navigate", url: word(args, "url") } : "Give the address to open in url."
    if (action === "click")
      return word(args, "ref") ? { type: "click", ref: word(args, "ref") } : "Give the ref of the element to click."
    if (action === "type")
      return {
        type: "type",
        ref: word(args, "ref") || undefined,
        text: word(args, "text"),
        submit: args.submit === true,
      }
    if (action === "press") return { type: "press", key: word(args, "key") || "Enter" }
    if (action === "scroll") return { type: "scroll", direction: args.direction === "up" ? "up" : "down" }
    if (action === "back") return { type: "back" }
    return `There is no action "${action}". Use open, look, click, type, press, scroll, read or back.`
  }

  const tool: HubTool = {
    name: "browser",
    description:
      "Operate a real web browser, one action at a time. Every answer shows the page as text; things you can use carry a ref like [e12]. Use it for pages that need clicking, typing or scrolling. Passwords, codes and card numbers are for the user to type.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["open", "look", "click", "type", "press", "scroll", "read", "back"],
          description:
            "open: go to url. look: show the page again. click: press the element ref. type: put text into ref. press: a key such as Enter. scroll: move the page. read: the page's full text. back: the previous page.",
        },
        url: { type: "string", description: "For open: the address." },
        ref: { type: "string", description: "For click and type: the element, e.g. e12." },
        text: { type: "string", description: "For type: what to type." },
        submit: { type: "boolean", description: "For type: press Enter afterwards." },
        key: { type: "string", description: "For press: the key, e.g. Enter or Escape." },
        direction: { type: "string", enum: ["up", "down"], description: "For scroll. Default down." },
      },
      required: ["action"],
    },
    async run(args) {
      const action = word(args, "action")
      const session = await agentSession()
      if (action === "read") return session.text()
      if (action === "look") return page(session)
      const step = toAction(action, args)
      if (typeof step === "string") return { text: step, failed: true }
      const result = await session.act(step)
      if (!result.ok) return { text: `${result.message}\n\n${await page(session).catch(() => "")}`, failed: true }
      return `${result.message}\n\n${await page(session)}`
    },
  }

  // Routes

  const router = options.router
  router.get("/browser", info)

  router.put("/browser/settings", async ({ body }) => {
    const input = await body<Partial<BrowserSettings>>()
    const current = settings.get()
    if (input.mode !== undefined && !MODES.includes(input.mode)) invalid("mode must be ask, allow-listed or open.")
    if (input.driver !== undefined && !DRIVERS.includes(input.driver))
      invalid("driver must be auto, snapshot or molmoweb.")
    settings.set({
      mode: input.mode ?? current.mode,
      driver: input.driver ?? current.driver,
      allow: input.allow === undefined ? current.allow : patterns(input.allow, "The allow list"),
      block: input.block === undefined ? current.block : patterns(input.block, "The block list"),
    })
    changed()
    return info()
  })

  router.post("/browser/sessions", async ({ body }) => {
    const input = await body<{ url?: string }>()
    return describe(await open("Tab", input.url?.trim() || undefined))
  })

  router.delete("/browser/sessions", async ({ body }) => {
    const { id } = await body<{ id?: string }>()
    const session = find(id)
    tasks.filter((item) => item.task.session === session.id).forEach((item) => item.controller.abort())
    await session.close()
    changed()
    return { ok: true }
  })

  router.post("/browser/navigate", async ({ body }) => {
    const input = await body<{ id?: string; url?: string; to?: "back" | "forward" | "reload" }>()
    const session = find(input.id)
    if (input.to === "back") return session.back()
    if (input.to === "forward") return session.forward()
    if (input.to === "reload") return session.reload()
    const typed = input.url?.trim()
    if (!typed) invalid("Give the address to open.")
    // What people type in an address bar: a bare site name means https.
    return session.goto(/^[a-z][a-z0-9+.-]*:/i.test(typed) ? typed : `https://${typed}`)
  })

  router.post("/browser/control", async ({ body }) => {
    const input = await body<{ id?: string; owner?: string }>()
    if (input.owner !== "user" && input.owner !== "agent") invalid("owner must be user or agent.")
    find(input.id).control(input.owner)
    changed()
    return { ok: true }
  })

  router.post("/browser/input", async ({ body }) => {
    const input = await body<{ id?: string; input?: UserInput }>()
    if (!input.input || typeof input.input.type !== "string") invalid("Give the input to send.")
    await find(input.id).userInput(input.input)
    return { ok: true }
  })

  router.get("/browser/frame", async ({ url }) => {
    const session = find(url.searchParams.get("id"))
    const picture = await frame(session, Number(url.searchParams.get("after") ?? 0))
    if (!picture) return new Response(null, { status: 204 })
    return new Response(new Blob([picture.data as Uint8Array<ArrayBuffer>]), {
      headers: {
        "content-type": picture.mime,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-bunker-frame": JSON.stringify({ at: picture.at, width: picture.width, height: picture.height }),
      },
    })
  })

  router.post("/browser/tasks", async ({ body }) => {
    const input = await body<{ goal?: string; session?: string; url?: string; driver?: string; maxSteps?: number }>()
    const goal = input.goal?.trim()
    if (!goal) invalid("Say what the browser should do.")
    return start({ ...input, goal })
  })

  router.post("/browser/tasks/stop", async ({ body }) => {
    const { id } = await body<{ id?: string }>()
    const running = tasks.find((item) => item.task.id === id)
    if (!running) throw new HttpError(404, "That task was not found.", "not_found")
    running.controller.abort()
    return { ok: true }
  })

  router.post("/browser/approvals", async ({ body }) => {
    const input = await body<{ id?: string; approved?: boolean; remember?: boolean }>()
    const waiting = pending.get(input.id ?? "")
    if (!waiting) throw new HttpError(404, "That question is no longer open.", "not_found")
    const request = waiting.approval.request
    // "Always allow" for a site puts it on the allow list, where it also covers later sessions.
    if (input.approved === true && input.remember === true && request.kind === "navigate") {
      const current = settings.get()
      settings.set({ ...current, allow: [...new Set([...current.allow, request.site])] })
    }
    waiting.answer(input.approved === true)
    return { ok: true }
  })

  return {
    info,
    tool,
    start,
    settings,
    async close() {
      tasks.forEach((item) => item.controller.abort())
      pending.forEach((item) => item.answer(false))
      watches.forEach((item) => (clearTimeout(item.timer), item.stop?.()))
      await browser.close()
    },
  }
}
