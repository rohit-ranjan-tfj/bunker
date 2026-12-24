// The browser the agents operate: one Chromium with its own persistent profile, started on first use.
//
// The profile lives in Bunker's state folder and is not the user's own browser profile, so an agent never sees the
// user's everyday cookies or history, while sign-ins the user makes here during a take-over survive a restart.
// Chromium is driven in-process over a pipe. It exits by itself when that pipe closes, so no browser is left behind
// however the parent process ends.

import { readdir } from "node:fs/promises"
import path from "node:path"
import type { BrowserContext, Page, Request, Route } from "playwright-core"
import { check } from "./policy"
import { createSession } from "./session"
import type { Approve, BrowserEvent, Policy, Session, Viewport } from "./types"

export type BrowserOptions = {
  /** Read on every request when given as a function, so a change in settings applies at once. */
  readonly policy: Policy | (() => Policy)
  /** Asked before a new site in `ask` mode, before a form is submitted, and before a download. */
  readonly approve: Approve
  /** While true nothing loads. */
  readonly offline: () => boolean
  /** The profile folder. Default: `state/browser-profile` in Bunker's data folder. */
  readonly userDataDir?: string
  /** Where `playwright-core install chromium` put the browser. Default: `tools/browsers` in Bunker's data folder. */
  readonly browsersPath?: string
  /** Default true. False shows the browser window. */
  readonly headless?: boolean
  /** Approved downloads are saved here. Without it every download is cancelled. */
  readonly downloadDir?: string
  /** Default 1280 by 720, the size MolmoWeb 2 was trained on. */
  readonly viewport?: Viewport
  /** Most characters of page text in a snapshot. Default 6,000. */
  readonly snapshotLimit?: number
  /** Most characters `text()` returns. Default 8,000. */
  readonly textLimit?: number
  /** How long an action waits for its element to become usable. Default 8 seconds. */
  readonly actionTimeoutMs?: number
  /** Default 30 seconds. */
  readonly navigationTimeoutMs?: number
  /** JPEG quality of live view frames, 0 to 100. Default 60. */
  readonly frameQuality?: number
  /** Extra Chromium command-line switches. */
  readonly args?: readonly string[]
  readonly onEvent?: (event: BrowserEvent) => void
}

export type Browser = ReturnType<typeof createBrowser>

/** `not_installed`: no Chromium in the browsers folder; the message says how to install it. */
export class BrowserError extends Error {
  constructor(
    message: string,
    readonly code: "not_installed" | "launch_failed" | "closed",
  ) {
    super(message)
    this.name = "BrowserError"
  }
}

type Entry = ReturnType<typeof createSession>

const DEFAULT_VIEWPORT = { width: 1280, height: 720 }

/**
 * Chromium normally draws in a helper program of its own. macOS treats that helper as a separate program, and when
 * Bunker's folder is inside Documents, Desktop or Downloads it is held at its first file read, waiting for a
 * permission of its own: pages load but nothing is drawn, so every click times out. Drawing inside the browser's main
 * program needs only the access Bunker itself already has.
 */
const LAUNCH_ARGS = ["--in-process-gpu"]

/** Bunker's data folder: `BUNKER_HOME`, or the `data` folder beside the code folder. */
const dataFolder = () => process.env.BUNKER_HOME ?? path.resolve(import.meta.dir, "../../../..", "data")

export function createBrowser(options: BrowserOptions) {
  const browsers = path.resolve(options.browsersPath ?? path.join(dataFolder(), "tools", "browsers"))
  const profile = path.resolve(options.userDataDir ?? path.join(dataFolder(), "state", "browser-profile"))
  const policy = () => (typeof options.policy === "function" ? options.policy() : options.policy)
  const state: {
    context?: Promise<BrowserContext>
    entries: Entry[]
    /** The blank tab Chromium starts with, used by the first session. */
    spare?: Page
    /** First addresses of new tabs that wait for their session's decision. */
    held: string[]
    closed: boolean
  } = { entries: [], held: [], closed: false }

  const install = `Install it once with: PLAYWRIGHT_BROWSERS_PATH="${browsers}" ./node_modules/.bin/playwright-core install chromium (run in packages/browser).`

  const launch = async () => {
    const builds = await readdir(browsers).catch((): string[] => [])
    if (!builds.some((name) => name.startsWith("chromium")))
      throw new BrowserError(`Chromium is not installed in ${browsers}. ${install}`, "not_installed")
    // Playwright reads the folder from the environment once, when it is first imported.
    process.env.PLAYWRIGHT_BROWSERS_PATH = browsers
    const { chromium } = await import("playwright-core")
    if (!chromium.executablePath().startsWith(browsers + path.sep))
      throw new BrowserError(
        `playwright-core was already loaded with another browsers folder (${chromium.executablePath()}), and a process can use only one.`,
        "launch_failed",
      )
    const context = await chromium
      .launchPersistentContext(profile, {
        headless: options.headless ?? true,
        viewport: options.viewport ?? DEFAULT_VIEWPORT,
        acceptDownloads: true,
        // A service worker makes requests of its own that no tab's policy check would see.
        serviceWorkers: "block",
        args: [...LAUNCH_ARGS, ...(options.args ?? [])],
        // Playwright's own handlers end the whole process on a signal. That decision belongs to the app.
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
      })
      .catch((error: Error) => {
        if (error.message.includes("Executable doesn't exist"))
          throw new BrowserError(
            `The Chromium build this version of playwright-core needs is not in ${browsers}. ${install}`,
            "not_installed",
          )
        throw new BrowserError(`Chromium did not start: ${error.message.split("\n")[0]}`, "launch_failed")
      })
    context.setDefaultTimeout(options.actionTimeoutMs ?? 8_000)
    context.setDefaultNavigationTimeout(options.navigationTimeoutMs ?? 30_000)
    await context.route("**/*", route)
    // WebSockets do not pass the route handler above.
    await context.routeWebSocket(/.*/, (socket) => {
      const verdict = check({ url: socket.url(), kind: "resource", policy: policy(), offline: options.offline() })
      if (verdict.action !== "allow") return socket.close({ code: 1008, reason: "Refused by the browsing policy" })
      socket.connectToServer()
    })
    const pages = context.pages()
    state.spare = pages[0]
    await Promise.all(pages.slice(1).map((page) => page.close().catch(() => undefined)))
    // The window was closed or Chromium died: the next `open` starts a new one.
    context.on("close", () => {
      state.context = undefined
      state.spare = undefined
    })
    return context
  }

  /** Every request of every tab comes through here before it leaves the machine. */
  const route = async (route: Route, request: Request) => {
    const page = pageOf(request)
    const owner = page && (state.entries.find((entry) => entry.owns(page)) ?? (await adopted(page)))
    if (owner) return owner.handle(route, request)
    if (page || !request.isNavigationRequest()) {
      // A tab that belongs to no session has nobody to ask, so it gets only what needs no question.
      const verdict = check({ url: request.url(), kind: "resource", policy: policy(), offline: options.offline() })
      if (verdict.action === "allow" && !request.isNavigationRequest()) return route.continue().catch(() => undefined)
      return route.abort("blockedbyclient").catch(() => undefined)
    }
    // A new tab asks for its first page before the tab itself exists, so nobody can tell yet whose it is. The
    // request stays here and the tab gets an empty page under that address. The session that turns out to own the
    // tab then decides, asking the user if need be, and loads the address or closes the tab.
    state.entries.forEach((entry) => entry.expectTab())
    state.held.push(request.url())
    return route
      .fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title></title>" })
      .catch(() => undefined)
  }

  /** A tab opened by a session's tab belongs to that session, even before its "popup" event has arrived. */
  const adopted = async (page: Page) => {
    const opener = await page.opener().catch(() => null)
    const owner = opener ? state.entries.find((entry) => entry.owns(opener)) : undefined
    await owner?.adopt(page)
    return owner
  }

  /** A tab for a new session, starting Chromium when it is not running. */
  const tab = async (again: boolean): Promise<Page> => {
    const started = (state.context ??= launch().catch((error: unknown) => {
      state.context = undefined
      throw error
    }))
    const context = await started
    const spare = state.spare
    state.spare = undefined
    if (spare && !spare.isClosed()) return spare
    return context.newPage().catch((error: Error) => {
      if (!again)
        throw new BrowserError(`Chromium did not open a tab: ${error.message.split("\n")[0]}`, "launch_failed")
      // Chromium went away after it was started (it crashed, or its window was closed): start it once more.
      if (state.context === started) state.context = undefined
      return tab(false)
    })
  }

  const open = async (input: { viewport?: Viewport } = {}): Promise<Session> => {
    if (state.closed) throw new BrowserError("The browser was shut down.", "closed")
    const page = await tab(true)
    const viewport = input.viewport ?? options.viewport ?? DEFAULT_VIEWPORT
    await page.setViewportSize(viewport)
    const entry = createSession({
      id: crypto.randomUUID(),
      page,
      viewport,
      policy,
      offline: options.offline,
      approve: options.approve,
      downloadDir: options.downloadDir,
      snapshotLimit: options.snapshotLimit ?? 6_000,
      textLimit: options.textLimit ?? 8_000,
      actionTimeoutMs: options.actionTimeoutMs ?? 8_000,
      navigationTimeoutMs: options.navigationTimeoutMs ?? 30_000,
      frameQuality: options.frameQuality ?? 60,
      release: (url) => {
        const index = state.held.indexOf(url)
        if (index >= 0) state.held.splice(index, 1)
        return index >= 0
      },
      onEvent: options.onEvent,
      onClose: () => {
        state.entries = state.entries.filter((other) => other !== entry)
      },
    })
    state.entries = [...state.entries, entry]
    return entry.session
  }

  /** Closes every session and shuts Chromium down. */
  const close = async () => {
    if (state.closed) return
    state.closed = true
    const context = await state.context?.catch(() => undefined)
    await Promise.all(state.entries.map((entry) => entry.session.close()))
    await context?.close().catch(() => undefined)
  }

  return {
    open,
    close,
    sessions: () => state.entries.map((entry) => entry.session),
    /** True once Chromium is running. It starts with the first `open`. */
    running: () => state.context !== undefined && !state.closed,
  }
}

/** A request has no frame when the tab that makes it is not there yet. */
const pageOf = (request: Request) => {
  try {
    return request.frame().page()
  } catch {
    return undefined
  }
}
