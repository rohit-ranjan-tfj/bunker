import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { BrowserError, createBrowser } from "../src/browser"
import { find, gone, processes, startBrowser, startServer } from "./fixture"

// Every test here starts a Chromium of its own, some of them in a child process.
setDefaultTimeout(60_000)

const server = startServer()
const folders: string[] = []
const folder = async () => {
  const created = await mkdtemp(path.join(tmpdir(), "bunker-browser-life-"))
  folders.push(created)
  return created
}

afterAll(async () => {
  server.stop()
  await Promise.all(folders.map((created) => rm(created, { recursive: true, force: true })))
})

describe("starting", () => {
  test("a missing Chromium build is reported with the command that installs it", async () => {
    const empty = await folder()
    const browser = createBrowser({
      policy: { mode: "open", allow: [], block: [] },
      approve: async () => true,
      offline: () => false,
      userDataDir: await folder(),
      browsersPath: empty,
    })
    const error = await browser.open().then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(error).toBeInstanceOf(BrowserError)
    expect(error instanceof BrowserError ? error.code : "").toBe("not_installed")
    expect(error instanceof BrowserError ? error.message : "").toBe(
      `Chromium is not installed in ${empty}. Install it once with: PLAYWRIGHT_BROWSERS_PATH="${empty}" ./node_modules/.bin/playwright-core install chromium (run in packages/browser).`,
    )
    expect(browser.running()).toBe(false)
    await browser.close()
  })

  test("Chromium starts with the first session, not before", async () => {
    const t = await startBrowser(server)
    expect(t.browser.running()).toBe(false)
    expect(processes(t.profile)).toEqual([])
    const session = await t.browser.open()
    expect(t.browser.running()).toBe(true)
    expect(processes(t.profile).length).toBeGreaterThan(0)
    expect(session.url()).toBe("about:blank")
    await t.stop()
  })
})

describe("the profile", () => {
  test("is kept between runs, and is not shared with another profile folder", async () => {
    const profile = await folder()
    const first = await startBrowser(server, { userDataDir: profile })
    const session = await first.browser.open()
    await session.goto("http://shop.test/visits")
    await session.goto("http://shop.test/visits")
    expect((await session.snapshot()).text).toBe("# Visit number 2")
    await first.stop()
    expect(await gone(profile)).toBe(true)

    const second = await startBrowser(server, { userDataDir: profile })
    const again = await second.browser.open()
    await again.goto("http://shop.test/visits")
    expect((await again.snapshot()).text).toBe("# Visit number 3")
    await second.stop()

    const other = await startBrowser(server)
    const fresh = await other.browser.open()
    await fresh.goto("http://shop.test/visits")
    expect((await fresh.snapshot()).text).toBe("# Visit number 1")
    await other.stop()
  })
})

describe("without a download folder", () => {
  test("every download is cancelled and the user is not asked", async () => {
    const t = await startBrowser(server)
    const session = await t.browser.open()
    await session.goto("http://shop.test/download")
    const link = find((await session.snapshot()).elements, "link", "Download the report")
    const result = await session.act({ type: "click", ref: link.ref })
    expect(result.message).toBe(
      'Clicked link "Download the report". The download of "report.csv" was cancelled: no download folder is set.',
    )
    expect(t.hooks.asked).toEqual([])
    await t.stop()
  })
})

describe("shutting down", () => {
  test("close ends every session and leaves no Chromium behind", async () => {
    const t = await startBrowser(server)
    const sessions = await Promise.all([t.browser.open(), t.browser.open()])
    await Promise.all(sessions.map((session) => session.goto("http://shop.test/shop")))
    const stop = sessions[0].frames(() => undefined)
    expect(t.browser.sessions()).toHaveLength(2)
    expect(processes(t.profile).length).toBeGreaterThan(0)

    await t.browser.close()
    stop()
    expect(await gone(t.profile)).toBe(true)
    expect(sessions.map((session) => session.closed())).toEqual([true, true])
    expect(t.browser.sessions()).toEqual([])
    expect(t.browser.running()).toBe(false)
    expect(t.hooks.events.filter((event) => event.type === "closed")).toHaveLength(2)
    expect(t.browser.open()).rejects.toThrow("The browser was shut down.")
    // Closing twice is harmless.
    await t.stop()
  })

  test("closing one session leaves the others and the browser running", async () => {
    const t = await startBrowser(server)
    const sessions = await Promise.all([t.browser.open(), t.browser.open()])
    await sessions[0].close()
    expect(t.browser.sessions()).toEqual([sessions[1]])
    expect((await sessions[1].goto("http://shop.test/shop")).ok).toBe(true)
    // The last session closing does not end the browser either: the next one opens without a new start.
    await sessions[1].close()
    expect(t.browser.running()).toBe(true)
    const next = await t.browser.open()
    expect((await next.goto("http://shop.test/")).ok).toBe(true)
    await t.stop()
    expect(await gone(t.profile)).toBe(true)
  })

  test("a Chromium that died is replaced on the next open", async () => {
    const t = await startBrowser(server)
    const session = await t.browser.open()
    await session.goto("http://shop.test/shop")
    const ended = Promise.withResolvers<void>()
    session.events((event) => {
      if (event.type === "closed") ended.resolve()
    })
    // Chromium's main process is the parent of its helpers; stopping it takes the others along.
    processes(t.profile).forEach((id) => process.kill(Number(id), "SIGKILL"))
    await ended.promise
    expect(session.closed()).toBe(true)
    expect(await session.act({ type: "wait", ms: 1 })).toMatchObject({
      ok: false,
      message: "The browser session is closed.",
    })

    const next = await t.browser.open()
    expect((await next.goto("http://shop.test/shop")).ok).toBe(true)
    expect(next.title()).toBe("Kettles")
    await t.stop()
    expect(await gone(t.profile)).toBe(true)
  })

  test.each(["exit", "kill"])(
    "no Chromium outlives a parent process that ends by %s with the browser open",
    async (mode) => {
      const profile = await folder()
      const child = Bun.spawn(["bun", "run", path.join(import.meta.dir, "child.ts"), profile, mode], {
        stdout: "pipe",
        stderr: "inherit",
      })
      const reader = child.stdout.getReader()
      const first = new TextDecoder().decode((await reader.read()).value)
      expect(first).toBe("ready Child\n")
      if (mode === "kill") {
        // The parent is alive and so is its browser. Then the parent is killed with no chance to clean up.
        expect(processes(profile).length).toBeGreaterThan(0)
        child.kill("SIGKILL")
      }
      await child.exited
      expect(await gone(profile)).toBe(true)
    },
  )
})
