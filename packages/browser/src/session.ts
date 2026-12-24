// One browser session: the tab an agent operates, plus the tabs that tab opens.
//
// Everything the safety policy promises is enforced here and not left to the model: which addresses load, the
// approval before a form is submitted or a file is downloaded, and the rule that only the user types passwords,
// one-time codes and card details. The user can watch through `frames` and take over with `control("user")`;
// while they hold control, agent actions wait.

import { mkdir } from "node:fs/promises"
import path from "node:path"
import type { Download, Frame, Locator, Page, Request, Route } from "playwright-core"
import { probe, readable, scrollPosition } from "./page"
import type { Probe } from "./page"
import { check } from "./policy"
import type { RequestKind } from "./policy"
import { fieldRefs, label, render } from "./snapshot"
import type { AriaNode } from "./snapshot"
import type {
  Action,
  ActionResult,
  ApprovalRequest,
  Approve,
  BrowserEvent,
  FieldKind,
  LiveFrame,
  Policy,
  Screenshot,
  Session,
  Snapshot,
  SnapshotElement,
  Target,
  UserInput,
  Viewport,
} from "./types"

export type SessionOptions = {
  readonly id: string
  readonly page: Page
  readonly viewport: Viewport
  readonly policy: () => Policy
  readonly offline: () => boolean
  readonly approve: Approve
  /** Approved downloads are saved here. Without it every download is cancelled. */
  readonly downloadDir?: string
  readonly snapshotLimit: number
  readonly textLimit: number
  readonly actionTimeoutMs: number
  readonly navigationTimeoutMs: number
  readonly frameQuality: number
  /** True when this address was held back from a new tab until its session could decide. Answers true once. */
  readonly release: (url: string) => boolean
  readonly onEvent?: (event: BrowserEvent) => void
  readonly onClose: () => void
}

/** What an action did, before the session adds what happened to the page around it. */
type Outcome = { readonly ok: boolean; readonly message: string; readonly code?: ActionResult["code"] }
type Located = { readonly name: string; readonly info?: Probe } & (
  | { readonly locator: Locator }
  | { readonly point: { readonly x: number; readonly y: number } }
  | { readonly focus: true }
)
type Admission =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string; readonly code: "blocked" | "denied" }
type Loading = {
  readonly request?: Request
  readonly done: Promise<void>
  readonly arm: () => void
  readonly finish: () => void
}
type Position = ReturnType<typeof scrollPosition>

/** How long a click or a key needs to start what it starts: a navigation, a download, a new tab. */
const QUIET_MS = 60
/** Looking an element up is local and fast; when it takes longer the element is gone. */
const LOOKUP_MS = 2_000
/** A new tab shows up within milliseconds of its first request. Past this, it was some other session's. */
const TAB_WAIT_MS = 2_000
const MAX_WAIT_MS = 30_000
/** How long a form that was just sent is given to start loading its next page. A busy Mac can need this. */
const SUBMIT_WAIT_MS = 1_000

const KEYS: Record<string, string> = {
  enter: "Enter",
  return: "Enter",
  esc: "Escape",
  escape: "Escape",
  tab: "Tab",
  space: "Space",
  spacebar: "Space",
  backspace: "Backspace",
  delete: "Delete",
  del: "Delete",
  insert: "Insert",
  up: "ArrowUp",
  down: "ArrowDown",
  left: "ArrowLeft",
  right: "ArrowRight",
  arrowup: "ArrowUp",
  arrowdown: "ArrowDown",
  arrowleft: "ArrowLeft",
  arrowright: "ArrowRight",
  pageup: "PageUp",
  pagedown: "PageDown",
  home: "Home",
  end: "End",
  // Models write "Control+a" for select-all wherever they run; on a Mac that shortcut is Command.
  ctrl: "ControlOrMeta",
  control: "ControlOrMeta",
  cmd: "Meta",
  command: "Meta",
  meta: "Meta",
  super: "Meta",
  win: "Meta",
  alt: "Alt",
  option: "Alt",
  shift: "Shift",
}

/** Why a page did not load, in words a model can act on. Keys are the DevTools protocol's error reasons. */
const NETWORK_ERRORS: Record<string, string> = {
  NameNotResolved: "there is no site with that name",
  InternetDisconnected: "there is no internet connection",
  TimedOut: "the site did not answer in time",
  ConnectionRefused: "the site refused the connection",
  ConnectionClosed: "the site closed the connection",
  ConnectionReset: "the site closed the connection",
  ConnectionFailed: "the site could not be reached",
  AddressUnreachable: "the site could not be reached",
}
/** A load that was called off, by a newer one or by the policy, is not a failure to report. */
const QUIET_ERRORS = ["Aborted", "BlockedByClient", "BlockedByResponse"]

const SECRETS: Record<FieldKind, string> = {
  password: "a password",
  "one-time-code": "a one-time code",
  "payment-card": "payment card details",
}

export function createSession(options: SessionOptions) {
  const id = options.id
  const state: {
    /** The first tab and the tabs opened from it, oldest first. The last one is the current page. */
    pages: Page[]
    control: "user" | "agent"
    /** Pending while the user has control. */
    handback?: PromiseWithResolvers<void>
    /** Agent actions run one at a time. */
    queue: Promise<unknown>
    title: string
    /** Elements of the latest snapshot, to name them in messages. */
    elements: Map<string, SnapshotElement>
    /** The user's answer for each site asked about, so each is asked once. */
    sites: Map<string, Promise<boolean>>
    /** Work an action must wait for before it reports: questions to the user, policy checks, downloads. */
    pending: Set<Promise<unknown>>
    /** Resolvers of the waits for a new tab that is known to be on its way. */
    arrivals: (() => void)[]
    /** New tabs that show a placeholder while their first address waits for a decision. */
    holding: Set<Page>
    /** Per tab, whether the watch on its redirects is on. Requests wait for the answer. */
    guards: Map<Page, Promise<boolean>>
    loading?: Loading
    /** What happened around the running action that the model should hear about. */
    notes: string[]
    refusal?: { readonly url: string; readonly reason: string; readonly code: "blocked" | "denied" }
    /** A page load failed during the running action. The note about it says why. */
    failed: boolean
    bounces: number
    frameListeners: Set<(frame: LiveFrame) => void>
    eventListeners: Set<(event: BrowserEvent) => void>
    cast?: { readonly page: Page; readonly stop: () => Promise<void> }
    casting: Promise<void>
    frame?: LiveFrame
    closed: boolean
  } = {
    pages: [options.page],
    control: "agent",
    queue: Promise.resolve(),
    title: "",
    elements: new Map(),
    sites: new Map(),
    pending: new Set(),
    arrivals: [],
    holding: new Set(),
    guards: new Map(),
    notes: [],
    failed: false,
    bounces: 0,
    frameListeners: new Set(),
    eventListeners: new Set(),
    casting: Promise.resolve(),
    closed: false,
  }

  const current = () => state.pages[state.pages.length - 1]

  const emit = (event: BrowserEvent) => {
    options.onEvent?.(event)
    state.eventListeners.forEach((listener) => listener(event))
  }

  const track = <T>(work: Promise<T>) => {
    state.pending.add(work)
    void work.then(noop, noop).then(() => state.pending.delete(work))
    return work
  }

  const ask = (request: ApprovalRequest) => {
    emit({ type: "approval-asked", session: id, request })
    return track(
      Promise.resolve()
        .then(() => options.approve(request))
        .then(
          (answer) => answer === true,
          () => false,
        )
        .then((approved) => {
          emit({ type: "approval-answered", session: id, request, approved })
          return approved
        }),
    )
  }

  /** Decides whether an address may load, asking the user where the policy says so. */
  const admit = async (url: string, kind: RequestKind): Promise<Admission> => {
    const verdict = check({ url, kind, policy: options.policy(), offline: options.offline() })
    if (verdict.action === "allow") return { allowed: true }
    if (verdict.action === "refuse") return { allowed: false, reason: verdict.reason, code: "blocked" }
    // Where the user goes during a take-over is theirs to decide, and stays approved afterwards.
    if (state.control === "user") state.sites.set(verdict.site, Promise.resolve(true))
    const answer = state.sites.get(verdict.site) ?? ask({ kind: "navigate", session: id, url, site: verdict.site })
    state.sites.set(verdict.site, answer)
    if (await answer) return { allowed: true }
    return { allowed: false, reason: `the user did not approve visiting ${verdict.site}`, code: "denied" }
  }

  const refuse = (url: string, reason: string, code: "blocked" | "denied") => {
    state.refusal = { url, reason, code }
    emit({ type: "navigation-blocked", session: id, url, reason })
  }

  /** Marks a page load as under way, so an action reports only after it finished or was given up on. */
  const begin = (request?: Request) => {
    state.loading?.finish()
    const gate = Promise.withResolvers<void>()
    const timer: { id?: ReturnType<typeof setTimeout> } = {}
    const loading: Loading = {
      request,
      done: gate.promise,
      // The clock starts when the request leaves, not while the user is still deciding whether it may.
      arm: () => {
        timer.id = setTimeout(loading.finish, options.navigationTimeoutMs)
      },
      finish: () => {
        clearTimeout(timer.id)
        gate.resolve()
        if (state.loading === loading) state.loading = undefined
      },
    }
    state.loading = loading
    return loading
  }

  /** The policy check on every request of this session's tabs. Called by the browser's route handler. */
  const handle = async (route: Route, request: Request) => {
    const frame = frameOf(request)
    const kind: RequestKind = !request.isNavigationRequest() ? "resource" : frame?.parentFrame() ? "frame" : "page"
    const loading = kind === "page" ? begin(request) : undefined
    const page = frame?.page()
    // Nothing leaves a tab before its redirects are watched, and nothing at all when they cannot be.
    const watched = !page || (await state.guards.get(page)) !== false
    const result: Admission = watched
      ? await admit(request.url(), kind)
      : { allowed: false, reason: "the browser could not watch this tab's redirects", code: "blocked" }
    if (result.allowed) {
      loading?.arm()
      return route.continue().catch(noop)
    }
    if (kind === "resource") return route.abort("blockedbyclient").catch(noop)
    if (kind === "page") refuse(request.url(), result.reason, result.code)
    // "204 No Content" leaves the tab on the page it shows. An aborted request would replace it with an error page.
    await route.fulfill({ status: 204, body: "" }).catch(noop)
    loading?.finish()
    // A new tab whose first address was refused has nothing to show.
    if (kind === "page" && page && page !== state.pages[0] && ["", "about:blank"].includes(page.url()))
      await page.close().catch(noop)
  }

  /** Takes a tab off an address it should not be on: back to the page that led there, or else to a blank page. */
  const retreat = async (page: Page, from: string) => {
    state.bounces += 1
    // A page that sends the tab forward again each time would loop, so only the first bounce goes back.
    if (state.bounces < 2) await page.goBack({ waitUntil: "commit" }).catch(noop)
    if (page.url() === from) await page.goto("about:blank").catch(noop)
  }

  /**
   * Runs when a tab has moved to a new address. Requests and redirects are checked before they leave; this is the
   * second look, at where the tab in fact ended up, for whatever got there without a request that was seen.
   */
  const committed = async (page: Page) => {
    if (state.holding.has(page)) return
    const url = page.url()
    if (url.startsWith("chrome-error:")) {
      // Chromium's own error page: a load failed. Nothing was refused, but the tab should not stay there.
      state.notes.push("The page could not be loaded, so the browser went back.")
      return retreat(page, url)
    }
    const result = await admit(url, "page")
    if (!result.allowed) {
      refuse(url, result.reason, result.code)
      return retreat(page, url)
    }
    await page.waitForLoadState("domcontentloaded").catch(noop)
    if (state.closed || page !== current() || page.url() !== url) return
    const title = await page.title().catch(() => "")
    state.title = title
    emit({ type: "navigation", session: id, url, title })
    // A picture of the new page that came before its title goes out once more, under the right one.
    const frame = state.frame
    if (!frame || frame.url !== url || frame.title === title) return
    const renamed = { ...frame, title, at: Date.now() }
    state.frame = renamed
    state.frameListeners.forEach((listener) => listener(renamed))
  }

  const downloaded = async (download: Download) => {
    const url = download.url()
    const filename = path.basename(download.suggestedFilename()) || "download"
    const folder = options.downloadDir
    const reason = !folder
      ? "no download folder is set"
      : state.control === "user" || (await ask({ kind: "download", session: id, url, filename }))
        ? undefined
        : "the user did not approve it"
    const saved =
      folder && !reason
        ? await mkdir(folder, { recursive: true })
            .then(async () => {
              const taken = await Bun.file(path.join(folder, filename)).exists()
              const parsed = path.parse(filename)
              const target = path.join(folder, taken ? `${parsed.name}-${Date.now()}${parsed.ext}` : filename)
              await download.saveAs(target)
              return target
            })
            .catch(() => undefined)
        : undefined
    if (!saved) {
      await download.cancel().catch(noop)
      state.notes.push(`The download of "${filename}" was cancelled: ${reason ?? "it could not be saved"}.`)
      emit({ type: "download-blocked", session: id, url, filename, reason: reason ?? "it could not be saved" })
      return
    }
    state.notes.push(`Downloaded "${filename}".`)
    emit({ type: "download-saved", session: id, url, filename, path: saved })
  }

  /**
   * Playwright's routing shows a request once, not the hops of a redirect, so a public address could send the
   * browser on to a private or blocked one. A second listener on the tab's DevTools connection sees every hop
   * before it leaves, and holds it to the same rules. It also sees a page load fail, and calls that load off so
   * that the tab keeps the page it shows instead of Chromium's error page.
   */
  const guard = async (page: Page) => {
    const cdp = await page.context().newCDPSession(page)
    // A tab's id is also the id of its top frame.
    const main = (await cdp.send("Target.getTargetInfo")).targetInfo.targetId
    cdp.on("Fetch.requestPaused", async (event) => {
      const pass = () => cdp.send("Fetch.continueRequest", { requestId: event.requestId }).catch(noop)
      // Playwright hears nothing more of a request that was ended here, so the wait for it ends here too.
      const ended = () => {
        if (state.loading?.request?.url() === event.request.url) state.loading.finish()
      }
      // Paused a second time, when the answer has come or has failed to come.
      if (event.responseStatusCode) return pass()
      if (event.responseErrorReason) {
        if (event.frameId !== main || QUIET_ERRORS.includes(event.responseErrorReason)) return pass()
        state.failed = true
        state.notes.push(
          `Could not open ${event.request.url}: ${NETWORK_ERRORS[event.responseErrorReason] ?? "the page failed to load"}.`,
        )
        // A load that fails puts Chromium's error page in the tab; one that is called off leaves the tab as it is.
        await cdp.send("Fetch.failRequest", { requestId: event.requestId, errorReason: "Aborted" }).catch(noop)
        return ended()
      }
      // What is not a redirect was checked by the route handler.
      if (!event.redirectedRequestId) return pass()
      const document = event.resourceType === "Document"
      const top = document && event.frameId === main
      const result = await admit(event.request.url, top ? "page" : document ? "frame" : "resource")
      if (result.allowed) return pass()
      if (!document)
        return cdp.send("Fetch.failRequest", { requestId: event.requestId, errorReason: "BlockedByClient" }).catch(noop)
      if (top) refuse(event.request.url, result.reason, result.code)
      // "204 No Content" leaves the tab on the page it shows.
      await cdp.send("Fetch.fulfillRequest", { requestId: event.requestId, responseCode: 204 }).catch(noop)
      ended()
    })
    await cdp.send("Fetch.enable", {
      patterns: [{ urlPattern: "*" }, { urlPattern: "*", resourceType: "Document", requestStage: "Response" }],
    })
  }

  const wire = (page: Page) => {
    state.guards.set(
      page,
      guard(page).then(
        () => true,
        () => false,
      ),
    )
    page.on("popup", (popup) => void track(adopt(popup)))
    page.on("download", (download) => void track(downloaded(download)))
    page.on("dialog", (dialog) => {
      state.notes.push(`The page showed a message: "${clip(dialog.message())}".`)
      void dialog.dismiss().catch(noop)
    })
    page.on("request", (request) => {
      // A hop the guard has just refused is over already.
      if (request.redirectedFrom() && isTop(request) && state.refusal?.url !== request.url()) begin(request).arm()
    })
    page.on("requestfailed", (request) => {
      if (state.loading?.request === request) state.loading.finish()
    })
    page.on("requestfinished", (request) => {
      if (state.loading?.request === request) state.loading.finish()
    })
    page.on("framenavigated", (frame) => {
      if (frame.parentFrame()) return
      state.loading?.finish()
      void track(committed(page))
    })
    page.on("close", () => {
      state.guards.delete(page)
      state.holding.delete(page)
      gone(page)
    })
  }

  /**
   * Called when some tab's first request went out. The tab itself appears a moment later; if it is one of ours, the
   * action that opened it waits for it here instead of reporting on the page behind it.
   */
  const expectTab = () => {
    const arrival = Promise.withResolvers<void>()
    state.arrivals.push(arrival.resolve)
    void track(Promise.race([arrival.promise, Bun.sleep(TAB_WAIT_MS)]))
  }

  /**
   * Follows a tab opened from one of this session's tabs: it becomes the current page, under the same rules. The
   * browser kept the tab's first address back, because a tab asks for its first page before anyone can tell whose
   * it is. Here the session decides about that address and loads it, or closes the tab.
   */
  const adopt = async (popup: Page) => {
    if (state.pages.includes(popup)) return
    if (state.closed) return void popup.close().catch(noop)
    state.pages.push(popup)
    state.holding.add(popup)
    wire(popup)
    state.arrivals.splice(0).forEach((arrived) => arrived())
    await popup.setViewportSize(options.viewport).catch(noop)
    // The placeholder shows up under the address that was asked for. A tab opened empty stays on "about:blank".
    if (popup.url() === "about:blank")
      await popup.waitForURL((url) => url.href !== "about:blank", { timeout: 500 }).catch(noop)
    const url = popup.url()
    state.holding.delete(popup)
    if (!options.release(url)) {
      void cast()
      return committed(popup)
    }
    const result = await admit(url, "page")
    if (!result.allowed) {
      refuse(url, result.reason, result.code)
      // Awaited, so that the action which opened the tab reports after the tab is gone.
      await popup.close().catch(noop)
      return
    }
    const loaded = await popup.goto(url, { waitUntil: "domcontentloaded", timeout: options.navigationTimeoutMs }).then(
      () => true,
      () => false,
    )
    // A tab whose first page did not load has nothing to show.
    if (!loaded) await popup.close().catch(noop)
    void cast()
  }

  const gone = (page: Page) => {
    const front = page === current()
    state.pages = state.pages.filter((other) => other !== page)
    if (state.pages.length === 0) return end()
    if (!front || state.closed) return
    void cast()
    void track(committed(current()))
  }

  const end = () => {
    if (state.closed) return
    state.closed = true
    state.handback?.resolve()
    state.loading?.finish()
    void cast()
    emit({ type: "closed", session: id })
    options.onClose()
  }

  /** Waits until what an action set off has played out: page loads, policy checks, questions to the user. */
  const settle = async () => {
    await Bun.sleep(QUIET_MS)
    while (!state.closed && (state.pending.size > 0 || state.loading)) {
      await Promise.allSettled([...state.pending, ...(state.loading ? [state.loading.done] : [])])
      // A redirect or a download shows up just after the request before it has ended.
      await Bun.sleep(QUIET_MS)
    }
    if (state.closed) return
    await current().waitForLoadState("domcontentloaded", { timeout: options.navigationTimeoutMs }).catch(noop)
    state.title = await current()
      .title()
      .catch(() => state.title)
  }

  /** The element drawn at a point, looking into embedded pages. */
  const probeAt = async (frame: Frame, x: number, y: number): Promise<Probe | undefined> => {
    const root = frame.locator(":root")
    const info = await root.evaluate(probe, { x, y }, { timeout: LOOKUP_MS }).catch(() => undefined)
    if (!info?.frame) return info
    const inner = await root
      .evaluateHandle((_, at) => document.elementFromPoint(at.x, at.y), { x, y })
      .then((handle) => handle.asElement()?.contentFrame() ?? null)
      .catch(() => null)
    return inner ? probeAt(inner, x - info.frame.left, y - info.frame.top) : info
  }

  /** The focused element, whether it is in the page itself or in a page embedded in it. */
  const focused = async () => {
    const probes = await Promise.all(
      current()
        .frames()
        .map((frame) =>
          frame
            .locator(":root")
            .evaluate(probe, "focus" as const, { timeout: LOOKUP_MS })
            .catch(() => undefined),
        ),
    )
    const found = probes.flatMap((info) => (info && !info.frame ? [info] : []))
    return found.find((info) => info.kind) ?? found.find((info) => info.editable) ?? found[0]
  }

  const locate = async (target: Target): Promise<Located | Outcome> => {
    const page = current()
    if ("ref" in target) {
      const ref = target.ref.trim().replace(/^\[?(?:ref=)?|\]$/g, "")
      const locator = page.getByRef(ref)
      // Counting does not wait: a ref that is not on the page is known to be missing at once.
      const there = /^(?:f\d+)?e\d+$/.test(ref) && (await locator.count().catch(() => 0)) > 0
      const info = there
        ? await locator.evaluate(probe, undefined, { timeout: LOOKUP_MS }).catch(() => undefined)
        : undefined
      if (!info) return failure(`There is no element ${ref} on the page now. Choose a ref from the latest page.`)
      const known = state.elements.get(ref)
      const name = known ? label(known) : info.label
      if (info.disabled) return failure(`${name} is disabled, so it cannot be used now.`)
      return { name, info, locator }
    }
    const viewport = page.viewportSize() ?? options.viewport
    const inside = target.x >= 0 && target.y >= 0 && target.x <= viewport.width && target.y <= viewport.height
    if (!inside)
      return failure(
        `The point (${target.x}, ${target.y}) is outside the page, which is ${viewport.width} by ${viewport.height} pixels.`,
      )
    const info = await probeAt(page.mainFrame(), target.x, target.y)
    const point = `(${Math.round(target.x)}, ${Math.round(target.y)})`
    return { name: info ? `${info.label} at ${point}` : `the point ${point}`, info, point: target }
  }

  const confirm = async (target: Located): Promise<Outcome | undefined> => {
    const request: ApprovalRequest = {
      kind: "submit",
      session: id,
      url: current().url(),
      control: target.name,
      target: target.info?.target ?? "",
    }
    if (await ask(request)) return undefined
    return {
      ok: false,
      code: "denied",
      message: `The user did not approve submitting the form with ${target.name}, so nothing was sent. Do not try again; tell the user.`,
    }
  }

  const navigate = async (input: string): Promise<Outcome> => {
    const typed = input.trim()
    // "example.org" and "localhost:3000" are addresses without a scheme; "file:///x" and "about:blank" have one.
    const url = /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(typed) ? typed : `https://${typed}`
    const result = await admit(url, "page")
    if (!result.allowed) {
      refuse(url, result.reason, result.code)
      return { ok: false, message: "" }
    }
    const error = await current()
      .goto(url, { waitUntil: "domcontentloaded", timeout: options.navigationTimeoutMs })
      .then(
        () => undefined,
        (error: Error) => error,
      )
    if (!error) return { ok: true, message: "Opened the address." }
    // The refusal or the failed load is reported with its reason by whoever saw it.
    if (state.refusal) return { ok: false, message: "" }
    if (state.failed) return failure("")
    if (error.message.includes("Download is starting")) return { ok: true, message: "The address started a download." }
    return failure(`Could not open ${url}: ${explain(error)}.`)
  }

  const history = async (direction: "back" | "forward"): Promise<Outcome> => {
    const page = current()
    const before = page.url()
    const wait = { waitUntil: "domcontentloaded" as const, timeout: options.navigationTimeoutMs }
    await (direction === "back" ? page.goBack(wait) : page.goForward(wait)).catch(noop)
    if (page.url() !== before) return { ok: true, message: direction === "back" ? "Went back." : "Went forward." }
    if (direction === "forward") return failure("There is no later page to go forward to.")
    if (state.pages.length === 1) return failure("There is no earlier page to go back to.")
    // A tab opened by a link has no history of its own: going back means closing it.
    await page.close().catch(noop)
    return { ok: true, message: "Closed the tab and returned to the one before it." }
  }

  const click = async (action: Extract<Action, { type: "click" }>): Promise<Outcome> => {
    const target = await locate(action)
    if ("ok" in target) return target
    const denied = target.info?.submits ? await confirm(target) : undefined
    if (denied) return denied
    const clickCount = action.count ?? 1
    if ("locator" in target) await target.locator.click({ clickCount, timeout: options.actionTimeoutMs })
    if ("point" in target) await current().mouse.click(target.point.x, target.point.y, { clickCount })
    return { ok: true, message: `Clicked ${target.name}.` }
  }

  /**
   * After Enter in a field that sends its form: waits until the next page starts to load. Without this the
   * short pause in `settle` can end first on a slow or busy machine, and the step reports the old page.
   */
  const sent = async (before: string) => {
    const until = Date.now() + SUBMIT_WAIT_MS
    while (!state.closed && Date.now() < until) {
      if (state.pending.size > 0 || state.loading || current().url() !== before) return
      await Bun.sleep(20)
    }
  }

  const type = async (action: Extract<Action, { type: "type" }>): Promise<Outcome> => {
    const page = current()
    const info = action.ref ? undefined : await focused()
    const target: Located | Outcome = action.ref
      ? await locate({ ref: action.ref })
      : info?.editable
        ? { name: info.label, info, focus: true }
        : failure("No text field is focused. Click a text field first, then type.")
    if ("ok" in target) return target
    if (target.info?.kind) return secret(target.name, target.info.kind)
    const denied = action.submit && target.info?.enterSubmits ? await confirm(target) : undefined
    if (denied) return denied
    if ("locator" in target) {
      const locator = target.locator
      // `fill` replaces what the field holds. What it cannot fill (a custom widget) gets clicked and typed into.
      await locator.fill(action.text, { timeout: options.actionTimeoutMs }).catch(async () => {
        await locator.click({ timeout: options.actionTimeoutMs })
        await page.keyboard.type(action.text)
      })
    }
    if ("focus" in target) await page.keyboard.type(action.text)
    if (action.submit) {
      const before = page.url()
      await page.keyboard.press("Enter")
      if (target.info?.enterSubmits) await sent(before)
    }
    return {
      ok: true,
      message: `Typed "${clip(action.text)}" into ${target.name}${action.submit ? " and pressed Enter" : ""}.`,
    }
  }

  const press = async (action: Extract<Action, { type: "press" }>): Promise<Outcome> => {
    const key = keyName(action.key)
    const enter = key === "Enter" || key === "NumpadEnter"
    const letter = key.length === 1
    const info = enter || letter ? await focused() : undefined
    // Typing a secret one key at a time is still typing it.
    if (letter && info?.kind) return secret(info.label, info.kind)
    const denied = enter && info?.enterSubmits ? await confirm({ name: info.label, info, focus: true }) : undefined
    if (denied) return denied
    const before = current().url()
    await current().keyboard.press(key)
    if (enter && info?.enterSubmits) await sent(before)
    return { ok: true, message: `Pressed ${key}.` }
  }

  const scroll = async (action: Extract<Action, { type: "scroll" }>): Promise<Outcome> => {
    const page = current()
    const viewport = page.viewportSize() ?? options.viewport
    const vertical = action.direction === "up" || action.direction === "down"
    const amount = Math.round(action.amount ?? (vertical ? viewport.height : viewport.width) * 0.8)
    const delta = action.direction === "up" || action.direction === "left" ? -amount : amount
    const start = await page.evaluate(scrollPosition)
    // The wheel scrolls whatever is under the pointer, which also moves lists that scroll inside the page.
    await page.mouse.move(viewport.width / 2, viewport.height / 2)
    await page.mouse.wheel(vertical ? 0 : delta, vertical ? delta : 0)
    // A wheel scroll is animated; read the position once it has stopped changing.
    const rest = async (last: Position, polls: number): Promise<Position> => {
      await Bun.sleep(50)
      const now = await page.evaluate(scrollPosition)
      const still = now.x === last.x && now.y === last.y
      const moved = now.x !== start.x || now.y !== start.y
      return polls >= 12 || (still && (moved || polls >= 3)) ? now : rest(now, polls + 1)
    }
    const end = await rest(start, 0)
    const moved = Math.abs(vertical ? end.y - start.y : end.x - start.x)
    if (moved === 0)
      return {
        ok: true,
        message: `Scrolled ${action.direction}, but the page did not move: this is as far as it goes.`,
      }
    return {
      ok: true,
      message: vertical
        ? `Scrolled ${action.direction} ${moved} pixels, to ${end.y} of ${Math.max(end.height - viewport.height, 0)}.`
        : `Scrolled ${action.direction} ${moved} pixels.`,
    }
  }

  const select = async (action: Extract<Action, { type: "select" }>): Promise<Outcome> => {
    const target = await locate({ ref: action.ref })
    if ("ok" in target) return target
    const choices = target.info?.options
    if (!("locator" in target) || !choices)
      return failure(`${target.name} is not a list of options. Click it, then click the choice that appears.`)
    const wanted = action.value.trim().toLowerCase()
    const choice =
      choices.find((option) => option.label.toLowerCase() === wanted) ??
      choices.find((option) => option.value.toLowerCase() === wanted)
    if (!choice)
      return failure(
        `${target.name} has no option "${clip(action.value)}". Its options are: ${choices.map((option) => option.label).join(", ")}.`,
      )
    await target.locator.selectOption({ value: choice.value }, { timeout: options.actionTimeoutMs })
    return { ok: true, message: `Chose "${choice.label}" in ${target.name}.` }
  }

  const hover = async (action: Extract<Action, { type: "hover" }>): Promise<Outcome> => {
    const target = await locate(action)
    if ("ok" in target) return target
    if ("locator" in target) await target.locator.hover({ timeout: options.actionTimeoutMs })
    if ("point" in target) await current().mouse.move(target.point.x, target.point.y)
    return { ok: true, message: `Moved the pointer over ${target.name}.` }
  }

  const execute = async (action: Action): Promise<Outcome> => {
    if (action.type === "click") return click(action)
    if (action.type === "type") return type(action)
    if (action.type === "press") return press(action)
    if (action.type === "scroll") return scroll(action)
    if (action.type === "select") return select(action)
    if (action.type === "hover") return hover(action)
    if (action.type === "navigate") return navigate(action.url)
    if (action.type === "back" || action.type === "forward") return history(action.type)
    if (action.type === "reload") {
      await current().reload({ waitUntil: "domcontentloaded", timeout: options.navigationTimeoutMs })
      return { ok: true, message: "Reloaded the page." }
    }
    const ms = Math.min(Math.max(action.ms, 0), MAX_WAIT_MS)
    await Bun.sleep(ms)
    return { ok: true, message: `Waited ${ms} ms.` }
  }

  /** Forgets what happened around the action before, so this one reports only its own. */
  const fresh = () => {
    state.notes = []
    state.refusal = undefined
    state.failed = false
    state.bounces = 0
  }

  const perform = async (action: Action): Promise<ActionResult> => {
    if (state.closed) return closedResult
    fresh()
    const page = current()
    const before = page.url()
    const outcome = await execute(action).catch((error: unknown) =>
      failure(`The ${action.type} failed: ${explain(error)}.`),
    )
    await settle()
    if (state.closed)
      return { ...closedResult, message: [outcome.message, closedResult.message].filter(Boolean).join(" ") }
    const now = current()
    const urlChanged = now.url() !== before
    const refusal = state.refusal
    const message = [
      outcome.message,
      refusal ? `Going to ${refusal.url} was refused: ${refusal.reason}.` : undefined,
      ...state.notes,
      now === page
        ? undefined
        : state.pages.includes(page)
          ? "A new tab opened and is now the current page."
          : "The tab closed.",
      urlChanged ? `The page is now "${state.title}" (${now.url()}).` : undefined,
    ]
      .filter(Boolean)
      .join(" ")
    const result: ActionResult = {
      ok: outcome.ok && !refusal && !state.failed,
      message,
      urlChanged,
      code: outcome.code ?? refusal?.code ?? (state.failed ? "error" : undefined),
    }
    emit({ type: "action", session: id, action, result })
    return result
  }

  const direct = (action: Action) =>
    perform(action).catch((error: unknown) => ({ ...failure(explain(error)), urlChanged: false }))

  const agentTurn = async () => {
    while (state.handback) await state.handback.promise
  }

  const act = (action: Action) => {
    const result = state.queue.then(async () => {
      await agentTurn()
      return direct(action)
    })
    state.queue = result
    return result
  }

  const snapshot = async (input: { limit?: number } = {}): Promise<Snapshot> => {
    const page = open()
    // Playwright types this tree as free-form JSON; `AriaNode` is the shape its documentation gives.
    const nodes: (AriaNode | string)[] = await page.ariaSnapshotJSON({ mode: "ai", boxes: true })
    const kinds = await Promise.all(
      fieldRefs(nodes).map(async (ref) => {
        const info = await page
          .getByRef(ref)
          .evaluate(probe, undefined, { timeout: LOOKUP_MS })
          // A field that cannot be inspected is treated as a secret one: better hidden than leaked.
          .catch((): Pick<Probe, "kind"> => ({ kind: "password" }))
        return [ref, info?.kind] as const
      }),
    )
    const rendered = render({
      nodes,
      viewport: page.viewportSize() ?? options.viewport,
      sensitive: new Map(kinds.flatMap(([ref, kind]) => (kind ? [[ref, kind] as const] : []))),
      limit: input.limit ?? options.snapshotLimit,
    })
    state.elements = new Map(rendered.elements.map((element) => [element.ref, element]))
    state.title = await page.title().catch(() => state.title)
    return { url: page.url(), title: state.title, ...rendered }
  }

  const screenshot = async (input: { format?: "jpeg" | "png"; quality?: number } = {}): Promise<Screenshot> => {
    const page = open()
    const viewport = page.viewportSize() ?? options.viewport
    const jpeg = input.format !== "png"
    const data = await page.screenshot({
      type: jpeg ? "jpeg" : "png",
      quality: jpeg ? (input.quality ?? 70) : undefined,
      // One image pixel per CSS pixel, so a point in the image is a point in the viewport.
      scale: "css",
    })
    return { data, mime: jpeg ? "image/jpeg" : "image/png", width: viewport.width, height: viewport.height }
  }

  const text = async (input: { limit?: number } = {}) => {
    const all = await open().evaluate(readable)
    const limit = input.limit ?? options.textLimit
    return all.length > limit
      ? `${all.slice(0, limit)}\n(cut here: ${all.length - limit} more characters are not shown)`
      : all
  }

  /** Runs the screencast on the current tab while someone watches the live view, and stops it otherwise. */
  const cast = () => {
    state.casting = state.casting.then(async () => {
      const page = state.closed ? undefined : current()
      const wanted = page !== undefined && state.frameListeners.size > 0
      if (state.cast && (!wanted || state.cast.page !== page)) {
        const old = state.cast
        state.cast = undefined
        state.frame = undefined
        await old.stop().catch(noop)
      }
      if (!wanted || !page || state.cast) return
      const first = Promise.withResolvers<boolean>()
      const deliver = (data: Uint8Array, width: number, height: number) => {
        const frame: LiveFrame = {
          data,
          mime: "image/jpeg",
          width,
          height,
          url: page.url(),
          title: state.title,
          at: Date.now(),
        }
        state.frame = frame
        first.resolve(true)
        state.frameListeners.forEach((listener) => listener(frame))
      }
      const started = await page.screencast
        .start({
          quality: options.frameQuality,
          size: options.viewport,
          onFrame: (frame) => deliver(frame.data, frame.viewportWidth, frame.viewportHeight),
        })
        .catch(() => undefined)
      // The screencast sends its first picture at once. If none comes it does not work here.
      if (started && (await Promise.race([first.promise, Bun.sleep(1_500).then(() => false)]))) {
        state.cast = { page, stop: () => started.dispose() }
        return
      }
      await started?.dispose().catch(noop)
      // Without a screencast: a screenshot about twice a second.
      const timer = setInterval(() => {
        void page.screenshot({ type: "jpeg", quality: options.frameQuality, scale: "css" }).then((data) => {
          const viewport = page.viewportSize() ?? options.viewport
          deliver(data, viewport.width, viewport.height)
        }, noop)
      }, 500)
      state.cast = { page, stop: async () => clearInterval(timer) }
    })
    return state.casting
  }

  const userInput = async (input: UserInput) => {
    if (state.closed) return
    const page = current()
    if (input.type === "click")
      return page.mouse.click(input.x, input.y, { button: input.button ?? "left", clickCount: input.count ?? 1 })
    if (input.type === "move") return page.mouse.move(input.x, input.y)
    if (input.type === "key") return page.keyboard.press(input.key)
    if (input.type === "text") return page.keyboard.type(input.text)
    await page.mouse.move(input.x, input.y)
    await page.mouse.wheel(input.deltaX, input.deltaY)
  }

  const open = () => {
    if (state.closed) throw new Error("The browser session is closed.")
    return current()
  }

  const session: Session = {
    id,
    viewport: options.viewport,
    url: () => (state.closed ? "" : current().url()),
    title: () => state.title,
    goto: (url) => direct({ type: "navigate", url }),
    back: () => direct({ type: "back" }),
    forward: () => direct({ type: "forward" }),
    reload: () => direct({ type: "reload" }),
    snapshot,
    act,
    screenshot,
    text,
    frames: (listener) => {
      state.frameListeners.add(listener)
      const last = state.frame
      if (last) queueMicrotask(() => listener(last))
      void cast()
      return () => {
        state.frameListeners.delete(listener)
        void cast()
      }
    },
    events: (listener) => {
      state.eventListeners.add(listener)
      return () => void state.eventListeners.delete(listener)
    },
    control: (owner) => {
      if (state.control === owner || state.closed) return
      state.control = owner
      if (owner === "user") state.handback = Promise.withResolvers<void>()
      if (owner === "agent") {
        state.handback?.resolve()
        state.handback = undefined
      }
      emit({ type: "control", session: id, owner })
    },
    controller: () => state.control,
    agentTurn,
    userInput,
    close: async () => {
      const pages = state.pages
      end()
      await Promise.all(pages.map((page) => page.close().catch(noop)))
      await state.casting
    },
    closed: () => state.closed,
  }

  wire(options.page)
  return { session, handle, adopt, expectTab, owns: (page: Page) => state.pages.includes(page) }
}

const noop = () => undefined

const closedResult: ActionResult = {
  ok: false,
  message: "The browser session is closed.",
  urlChanged: false,
  code: "error",
}

const failure = (message: string): Outcome => ({ ok: false, message, code: "error" })

const secret = (name: string, kind: FieldKind): Outcome => ({
  ok: false,
  code: "needs-user",
  message: `${name} takes ${SECRETS[kind]}, and only the user may type that. Ask the user to take over the browser and enter it themselves.`,
})

const clip = (text: string) => (text.length > 60 ? `${text.slice(0, 59)}…` : text)

const keyName = (key: string) =>
  key.length === 1
    ? key
    : key
        .split("+")
        .map((part) => KEYS[part.trim().toLowerCase()] ?? part.trim())
        .join("+")

/** Playwright's errors carry a call log; the first line says what went wrong. */
const explain = (error: unknown) => {
  const text = error instanceof Error ? error.message : String(error)
  if (/Timeout \d+ms exceeded/.test(text)) return "it did not respond in time, so it may be hidden, covered or disabled"
  return text
    .split("\n")[0]
    .replace(/^[A-Za-z.]+: /, "")
    .replace(/\.$/, "")
}

/** A request has no frame when the tab that makes it is not there yet. */
const frameOf = (request: Request) => {
  try {
    return request.frame()
  } catch {
    return undefined
  }
}

const isTop = (request: Request) => request.isNavigationRequest() && !frameOf(request)?.parentFrame()
