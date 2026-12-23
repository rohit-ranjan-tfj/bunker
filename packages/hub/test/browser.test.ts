import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { BrowserInfo, HubEvent, LocalModel } from "../src/api"
import { createBrowserRoutes } from "../src/browser"
import { createDb } from "../src/db"
import { resolveHome } from "../src/home"
import { createRouter } from "../src/router"

// These tests stay away from Chromium: they cover the settings, the refusals and the model choice. The browser
// itself is tested in @bunker/browser.
describe("browser routes", () => {
  const cleanup: (() => Promise<unknown>)[] = []
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((stop) => stop()))
  })

  async function start(input: { offline?: boolean; models?: Partial<LocalModel>[] } = {}) {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "bunker-browser-")))
    const home = resolveHome(dir)
    const db = createDb(home.db)
    const router = createRouter("/api/bunker")
    const events: HubEvent[] = []
    const browser = createBrowserRoutes({
      home,
      db,
      router,
      emit: (event) => events.push(event),
      offline: () => input.offline ?? false,
      complete: async () => ({ text: "", durationMs: 0 }),
      models: async () => (input.models ?? []) as LocalModel[],
      defaultModel: () => "mlx/a/chat",
    })
    cleanup.push(async () => {
      await browser.close()
      db.close()
      await rm(dir, { recursive: true, force: true })
    })
    const call = async <T>(method: string, route: string, body?: unknown) => {
      const response = await router.fetch(
        new Request(`http://bunker.test/api/bunker${route}`, {
          method,
          headers: { "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      )
      return { status: response.status, body: (await response.json()) as T }
    }
    return { browser, call, events }
  }

  test("starts cautious: every new site is asked about, nothing is running", async () => {
    const { call } = await start()
    const info = (await call<BrowserInfo>("GET", "/browser")).body
    expect(info.settings).toEqual({ mode: "ask", allow: [], block: [], driver: "auto" })
    expect(info.installed).toBe(false)
    expect(info.running).toBe(false)
    expect(info.sessions).toEqual([])
    expect(info.approvals).toEqual([])
  })

  test("site rules are cleaned up and kept", async () => {
    const { call, events } = await start()
    const saved = await call<BrowserInfo>("PUT", "/browser/settings", {
      mode: "allow-listed",
      allow: [" Wikipedia.org ", "wikipedia.org", "*.example.org", ""],
      block: ["ads.example.com"],
    })
    expect(saved.body.settings).toEqual({
      mode: "allow-listed",
      allow: ["wikipedia.org", "*.example.org"],
      block: ["ads.example.com"],
      driver: "auto",
    })
    expect(events.some((event) => event.type === "browser.updated")).toBe(true)
    expect((await call<BrowserInfo>("GET", "/browser")).body.settings.mode).toBe("allow-listed")
  })

  test("refuses settings it does not know", async () => {
    const { call } = await start()
    expect((await call("PUT", "/browser/settings", { mode: "anything" })).status).toBe(400)
    expect((await call("PUT", "/browser/settings", { driver: "mouse" })).status).toBe(400)
    expect((await call("PUT", "/browser/settings", { allow: "wikipedia.org" })).status).toBe(400)
    expect((await call("PUT", "/browser/settings", { block: [1] })).status).toBe(400)
  })

  test("offline, no tab opens and the agents' tool says why", async () => {
    const { call, browser } = await start({ offline: true })
    expect((await call("POST", "/browser/sessions", { url: "https://example.org" })).status).toBe(409)
    expect((await call<BrowserInfo>("GET", "/browser")).body.offline).toBe(true)
    await expect(Promise.resolve(browser.tool.run({ action: "open", url: "https://example.org" }))).rejects.toThrow(
      "offline",
    )
  })

  test("says which model would drive a task: MolmoWeb by sight, the default chat model by text", async () => {
    const models = [
      { id: "mlx/a/other", name: "Other", role: "chat", engine: "omlx" },
      { id: "mlx/a/chat", name: "Chat", role: "chat", engine: "omlx" },
      { id: "gguf/a/molmoweb", name: "MolmoWeb 2 4B", role: "chat", engine: "llamacpp", purpose: "browser" },
      { id: "mlx/a/picture", name: "Picture", role: "image", engine: "mflux" },
    ] as Partial<LocalModel>[]
    const { call } = await start({ models })
    const info = (await call<BrowserInfo>("GET", "/browser")).body
    expect(info.drivers.snapshot).toEqual({ id: "mlx/a/chat", name: "Chat" })
    expect(info.drivers.molmoweb).toEqual({ id: "gguf/a/molmoweb", name: "MolmoWeb 2 4B" })
  })

  test("a task needs a goal and a model, and unknown things are not found", async () => {
    const { call } = await start()
    expect((await call("POST", "/browser/tasks", { goal: " " })).status).toBe(400)
    expect((await call("POST", "/browser/tasks", { goal: "find the weather" })).status).toBe(409)
    expect((await call("POST", "/browser/tasks/stop", { id: "nope" })).status).toBe(404)
    expect((await call("POST", "/browser/approvals", { id: "nope", approved: true })).status).toBe(404)
    expect((await call("POST", "/browser/navigate", { id: "nope", url: "example.org" })).status).toBe(404)
    expect((await call("GET", "/browser/frame?id=nope")).status).toBe(404)
  })
})
