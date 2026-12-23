import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { Session } from "../src/types"
import { find, startBrowser, startServer } from "./fixture"

// Every test here drives a real Chromium, and the first one also starts it.
setDefaultTimeout(30_000)

const server = startServer()
const downloads = await mkdtemp(path.join(tmpdir(), "bunker-browser-downloads-"))
const t = await startBrowser(server, { downloadDir: downloads })
const opened: Session[] = []
const open = async (route: string) => {
  const session = await t.browser.open()
  opened.push(session)
  expect((await session.goto(`http://shop.test${route}`)).ok).toBe(true)
  server.hits.length = 0
  return session
}
const ref = async (session: Session, role: string, name: string) =>
  find((await session.snapshot()).elements, role, name).ref
const from = (host: string) => server.hits.filter((hit) => hit.startsWith(`${host}/`))
/** True once the server has seen this request. Gives up at the deadline. */
const arrived = async (hit: string, deadline = Date.now() + 10_000): Promise<boolean> => {
  if (server.hits.includes(hit)) return true
  if (Date.now() > deadline) return false
  await Bun.sleep(20)
  return arrived(hit, deadline)
}

beforeEach(() => t.reset())

afterAll(async () => {
  await Promise.all(opened.map((session) => session.close()))
  await t.stop()
  server.stop()
  await rm(downloads, { recursive: true, force: true })
})

describe("addresses that are never opened", () => {
  test("local files and the browser's own pages", async () => {
    const session = await open("/")
    const refused = [
      ["file:///etc/hosts", "file: addresses are not allowed"],
      ["chrome://settings/", "chrome: addresses are not allowed"],
      ["view-source:http://shop.test/", "view-source: addresses are not allowed"],
      ["javascript:document.title='x'", "javascript: addresses are not allowed"],
      ["data:text/html,<h1>Hi</h1>", "data: addresses are not allowed"],
    ]
    const results = await Array.fromAsync(refused, ([url]) => session.goto(url))
    expect(results).toEqual(
      refused.map(([url, reason]) => ({
        ok: false,
        message: `Going to ${url} was refused: ${reason}.`,
        urlChanged: false,
        code: "blocked",
      })),
    )
    expect(session.url()).toBe("http://shop.test/")
    expect(session.title()).toBe("Home")
    expect(t.hooks.events.filter((event) => event.type === "navigation-blocked")).toHaveLength(refused.length)
    expect(t.hooks.events.find((event) => event.type === "navigation-blocked")).toEqual({
      type: "navigation-blocked",
      session: session.id,
      url: "file:///etc/hosts",
      reason: "file: addresses are not allowed",
    })
  })

  test("a local file opens once the allow list names the scheme", async () => {
    const session = await open("/")
    const file = path.join(downloads, "note.html")
    await Bun.write(file, "<!doctype html><title>Note</title><h1>A local note</h1>")
    expect((await session.goto(`file://${file}`)).ok).toBe(false)
    t.hooks.policy = { mode: "open", allow: ["file:"], block: [] }
    expect(await session.goto(`file://${file}`)).toMatchObject({ ok: true, urlChanged: true })
    expect((await session.snapshot()).text).toBe("# A local note")
    await rm(file)
  })

  test("localhost, loopback and private network addresses, before any request leaves", async () => {
    const session = await open("/links")
    const addresses = [
      `${server.local}/`,
      `http://localhost:${server.port}/`,
      `http://[::1]:${server.port}/`,
      `http://2130706433:${server.port}/`,
      "http://192.168.1.1/",
      "http://10.0.0.5/admin",
      "http://169.254.169.254/latest/meta-data",
      "http://printer.local/",
    ]
    const results = await Array.fromAsync(addresses, (url) => session.goto(url))
    expect(results.map((result) => [result.ok, result.code, result.urlChanged])).toEqual(
      addresses.map(() => [false, "blocked", false]),
    )
    expect(results[0].message).toBe(
      `Going to ${server.local}/ was refused: 127.0.0.1:${server.port} is a local or private network address.`,
    )

    // A link on a public page that points at the machine itself.
    const click = await session.act({ type: "click", ref: await ref(session, "link", "Local address") })
    expect(click).toMatchObject({ ok: false, code: "blocked", urlChanged: false })
    expect(click.message).toStartWith('Clicked link "Local address". Going to http://127.0.0.1:')
    expect(session.url()).toBe("http://shop.test/links")
    expect(server.hits.filter((hit) => !hit.startsWith("shop.test/"))).toEqual([])
  })

  test("a private address opens once the allow list names it", async () => {
    const session = await open("/")
    t.hooks.policy = { mode: "open", allow: [`127.0.0.1:${server.port}`], block: [] }
    expect(await session.goto(`${server.local}/shop`)).toMatchObject({ ok: true, urlChanged: true })
    expect(session.title()).toBe("Kettles")
    expect(from("127.0.0.1")).toEqual(["127.0.0.1/shop"])
    // The port is part of the entry: the same address on another port stays closed.
    expect((await session.goto("http://127.0.0.1:9/")).code).toBe("blocked")
  })

  test("a redirect cannot lead where a link could not", async () => {
    const session = await open("/links")
    const local = await session.goto(`http://shop.test/redirect?to=${encodeURIComponent(`${server.local}/shop`)}`)
    expect(local).toMatchObject({ ok: false, code: "blocked", urlChanged: false })
    expect(local.message).toContain(
      `Going to ${server.local}/shop was refused: 127.0.0.1:${server.port} is a local or private network address.`,
    )
    expect(session.url()).toBe("http://shop.test/links")

    const blocked = await session.act({ type: "click", ref: await ref(session, "link", "Redirect to a blocked site") })
    expect(blocked).toMatchObject({ ok: false, code: "blocked", urlChanged: false })
    expect(blocked.message).toBe(
      'Clicked link "Redirect to a blocked site". Going to http://blocked.test/ was refused: blocked.test is on the block list.',
    )
    expect(session.url()).toBe("http://shop.test/links")
    // The redirects themselves were fetched; what they pointed at never was.
    expect(from("shop.test").filter((hit) => hit === "shop.test/redirect")).toHaveLength(2)
    expect(server.hits.filter((hit) => !hit.startsWith("shop.test/"))).toEqual([])
    // The page works on afterwards.
    expect((await session.goto("http://shop.test/shop")).ok).toBe(true)
  })
})

describe("the block list", () => {
  test("stops pages, images, redirected images and sockets of a blocked site", async () => {
    const session = await open("/links")
    const click = await session.act({ type: "click", ref: await ref(session, "link", "Blocked site") })
    expect(click).toEqual({
      ok: false,
      message:
        'Clicked link "Blocked site". Going to http://blocked.test/ was refused: blocked.test is on the block list.',
      urlChanged: false,
      code: "blocked",
    })
    expect(session.url()).toBe("http://shop.test/links")
    expect((await session.goto("http://blocked.test/shop")).code).toBe("blocked")
    expect(await session.reload()).toMatchObject({ ok: true })
    expect(await arrived("shop.test/redirect")).toBe(true)
    expect(from("blocked.test")).toEqual([])

    // The same page with nothing blocked reaches all of them, so the silence above was the block list.
    t.hooks.policy = { mode: "open", allow: [], block: [] }
    await session.reload()
    expect(await arrived("blocked.test/pixel.png")).toBe(true)
    expect(await arrived("blocked.test/hop.png")).toBe(true)
    expect(await arrived("blocked.test/socket")).toBe(true)
  })
})

describe("allow-listed mode", () => {
  test("opens listed sites and refuses the rest without asking", async () => {
    t.hooks.policy = { mode: "allow-listed", allow: ["shop.test"], block: [] }
    const session = await t.browser.open()
    opened.push(session)
    expect((await session.goto("http://shop.test/links")).ok).toBe(true)
    expect(await session.goto("http://other.test/")).toEqual({
      ok: false,
      message: "Going to http://other.test/ was refused: other.test is not on the allow list.",
      urlChanged: false,
      code: "blocked",
    })
    const click = await session.act({ type: "click", ref: await ref(session, "link", "Other site") })
    expect(click).toMatchObject({ ok: false, code: "blocked", urlChanged: false })
    const redirect = await session.goto(`http://shop.test/redirect?to=${encodeURIComponent("http://other.test/shop")}`)
    expect(redirect.message).toContain(
      "Going to http://other.test/shop was refused: other.test is not on the allow list.",
    )
    expect(session.url()).toBe("http://shop.test/links")
    expect(from("other.test")).toEqual([])
    expect(t.hooks.asked).toEqual([])
  })
})

describe("ask mode", () => {
  test("asks once for each new site in a session and remembers the answer", async () => {
    t.hooks.policy = { mode: "ask", allow: [], block: [] }
    t.hooks.approve = (request) => request.kind !== "navigate" || request.site !== "other.test"
    const session = await t.browser.open()
    opened.push(session)

    expect((await session.goto("http://shop.test/shop")).ok).toBe(true)
    expect(t.hooks.asked).toEqual([
      { kind: "navigate", session: session.id, url: "http://shop.test/shop", site: "shop.test" },
    ])
    await session.act({ type: "click", ref: await ref(session, "link", "Blue kettle") })
    expect((await session.goto("http://shop.test/links")).ok).toBe(true)
    expect(t.hooks.asked).toHaveLength(1)

    expect(await session.goto("http://other.test/")).toEqual({
      ok: false,
      message: "Going to http://other.test/ was refused: the user did not approve visiting other.test.",
      urlChanged: false,
      code: "denied",
    })
    expect(t.hooks.asked).toHaveLength(2)
    const click = await session.act({ type: "click", ref: await ref(session, "link", "Other site") })
    expect(click).toMatchObject({ ok: false, code: "denied", urlChanged: false })
    expect(t.hooks.asked).toHaveLength(2)
    expect(from("other.test")).toEqual([])
    expect(t.hooks.events.flatMap((event) => (event.type === "approval-answered" ? [event.approved] : []))).toEqual([
      true,
      false,
    ])

    // The answer belongs to the session: another one asks again.
    const other = await t.browser.open()
    opened.push(other)
    expect((await other.goto("http://shop.test/")).ok).toBe(true)
    expect(t.hooks.asked).toHaveLength(3)
  })

  test("a site on the allow list needs no question, and a new tab asks like any page", async () => {
    t.hooks.policy = { mode: "ask", allow: ["shop.test"], block: [] }
    t.hooks.approve = () => false
    const session = await t.browser.open()
    opened.push(session)
    expect((await session.goto("http://shop.test/popup")).ok).toBe(true)
    expect(t.hooks.asked).toEqual([])

    const denied = await session.act({ type: "click", ref: await ref(session, "link", "Open a blocked site") })
    expect(denied).toMatchObject({ ok: false, code: "denied", urlChanged: false })
    expect(denied.message).toContain(
      "Going to http://blocked.test/ was refused: the user did not approve visiting blocked.test.",
    )
    expect(session.url()).toBe("http://shop.test/popup")
    expect(t.hooks.asked).toEqual([
      { kind: "navigate", session: session.id, url: "http://blocked.test/", site: "blocked.test" },
    ])
    expect(from("blocked.test")).toEqual([])

    // A second session, so the question is asked afresh; this time the user agrees.
    t.hooks.approve = () => true
    const second = await t.browser.open()
    opened.push(second)
    await second.goto("http://shop.test/popup")
    const approved = await second.act({ type: "click", ref: await ref(second, "link", "Open a blocked site") })
    expect(approved).toMatchObject({ ok: true, urlChanged: true })
    expect(second.url()).toBe("http://blocked.test/")
    expect(second.title()).toBe("Home")
  })
})

describe("offline", () => {
  test("nothing loads while Bunker is offline", async () => {
    const session = await open("/shop")
    const link = await ref(session, "link", "Blue kettle")
    t.hooks.offline = true
    expect(await session.goto("http://shop.test/search")).toEqual({
      ok: false,
      message: "Going to http://shop.test/search was refused: Bunker is offline, so the browser may not load anything.",
      urlChanged: false,
      code: "blocked",
    })
    expect(await session.act({ type: "click", ref: link })).toMatchObject({
      ok: false,
      code: "blocked",
      urlChanged: false,
    })
    expect((await session.reload()).ok).toBe(false)
    expect(session.url()).toBe("http://shop.test/shop")
    expect(server.hits).toEqual([])

    t.hooks.offline = false
    expect((await session.goto("http://shop.test/search")).ok).toBe(true)
  })
})

describe("form submission", () => {
  test("is held back when the user says no: by button, by Enter, and by typing with submit", async () => {
    const session = await open("/search")
    const query = await ref(session, "textbox", "Query")
    t.hooks.approve = () => false
    expect((await session.act({ type: "type", ref: query, text: "blue" })).ok).toBe(true)
    expect(t.hooks.asked).toEqual([])

    const click = await session.act({ type: "click", ref: await ref(session, "button", "Search") })
    expect(click).toEqual({
      ok: false,
      message:
        'The user did not approve submitting the form with button "Search", so nothing was sent. Do not try again; tell the user.',
      urlChanged: false,
      code: "denied",
    })
    expect(t.hooks.asked).toEqual([
      {
        kind: "submit",
        session: session.id,
        url: "http://shop.test/search",
        control: 'button "Search"',
        target: "http://shop.test/results",
      },
    ])

    // The query field still has the focus from typing.
    expect(await session.act({ type: "press", key: "Enter" })).toMatchObject({ ok: false, code: "denied" })
    expect(await session.act({ type: "type", ref: query, text: "blue", submit: true })).toMatchObject({
      ok: false,
      code: "denied",
    })
    expect(t.hooks.asked.map((request) => request.kind)).toEqual(["submit", "submit", "submit"])
    expect(session.url()).toBe("http://shop.test/search")
    expect(server.hits).toEqual([])
    expect(t.hooks.events.filter((event) => event.type === "approval-answered" && !event.approved)).toHaveLength(3)
  })

  test("goes through when the user says yes", async () => {
    const session = await open("/search")
    const typed = await session.act({
      type: "type",
      ref: await ref(session, "textbox", "Query"),
      text: "blue",
      submit: true,
    })
    expect(typed).toEqual({
      ok: true,
      message:
        'Typed "blue" into textbox "Query" and pressed Enter. The page is now "Results for blue" (http://shop.test/results?q=blue).',
      urlChanged: true,
      code: undefined,
    })
    expect((await session.snapshot()).text).toContain("1 found")

    await session.goto("http://shop.test/search")
    await session.act({ type: "type", ref: await ref(session, "textbox", "Query"), text: "kettle" })
    const click = await session.act({ type: "click", ref: await ref(session, "button", "Search") })
    expect(click).toMatchObject({ ok: true, urlChanged: true })
    expect(session.url()).toBe("http://shop.test/results?q=kettle")

    await session.goto("http://shop.test/search")
    await session.act({ type: "type", ref: await ref(session, "textbox", "Query"), text: "green" })
    expect(await session.act({ type: "press", key: "Enter" })).toMatchObject({ ok: true, urlChanged: true })
    expect(session.url()).toBe("http://shop.test/results?q=green")
    expect(t.hooks.asked.map((request) => request.kind)).toEqual(["submit", "submit", "submit"])
  })

  test("Enter in a field that belongs to no form asks nothing", async () => {
    const session = await open("/controls")
    await session.act({ type: "type", ref: await ref(session, "textbox", "Notes"), text: "tea" })
    expect(await session.act({ type: "press", key: "Enter" })).toMatchObject({ ok: true, message: "Pressed Enter." })
    expect(t.hooks.asked).toEqual([])
  })
})

describe("downloads", () => {
  test("are cancelled unless the user approves, and saved to the download folder when they do", async () => {
    const session = await open("/download")
    const link = await ref(session, "link", "Download the report")
    t.hooks.approve = () => false
    const denied = await session.act({ type: "click", ref: link })
    expect(denied.message).toBe(
      'Clicked link "Download the report". The download of "report.csv" was cancelled: the user did not approve it.',
    )
    expect(denied.urlChanged).toBe(false)
    expect(t.hooks.asked).toEqual([
      { kind: "download", session: session.id, url: "http://shop.test/files/report.csv", filename: "report.csv" },
    ])
    expect(t.hooks.events.find((event) => event.type === "download-blocked")).toEqual({
      type: "download-blocked",
      session: session.id,
      url: "http://shop.test/files/report.csv",
      filename: "report.csv",
      reason: "the user did not approve it",
    })
    expect(await readdir(downloads)).toEqual([])

    t.hooks.approve = () => true
    const saved = await session.act({ type: "click", ref: link })
    expect(saved.message).toBe('Clicked link "Download the report". Downloaded "report.csv".')
    expect(await readdir(downloads)).toEqual(["report.csv"])
    expect(await Bun.file(path.join(downloads, "report.csv")).text()).toBe("name,price\nRed kettle,10\n")
    expect(t.hooks.events.find((event) => event.type === "download-saved")).toMatchObject({
      filename: "report.csv",
      path: path.join(downloads, "report.csv"),
    })

    // A second file of the same name does not replace the first, and an address that is a download works too.
    const direct = await session.goto("http://shop.test/files/report.csv")
    expect(direct.message).toBe('The address started a download. Downloaded "report.csv".')
    expect((await readdir(downloads)).length).toBe(2)
    expect(session.url()).toBe("http://shop.test/download")
  })
})

describe("secrets", () => {
  test("an agent cannot type into password, one-time-code or card fields, by any route", async () => {
    const session = await open("/login")
    const snapshot = await session.snapshot()
    const password = find(snapshot.elements, "textbox", "Password")
    const refused = (name: string, what: string) => ({
      ok: false,
      message: `${name} takes ${what}, and only the user may type that. Ask the user to take over the browser and enter it themselves.`,
      urlChanged: false,
      code: "needs-user" as const,
    })

    expect(await session.act({ type: "type", ref: password.ref, text: "letmein" })).toEqual(
      refused('textbox "Password"', "a password"),
    )
    expect(await session.act({ type: "type", ref: password.ref, text: "letmein", submit: true })).toMatchObject({
      code: "needs-user",
    })
    expect(
      await session.act({
        type: "type",
        ref: find(snapshot.elements, "textbox", "Code from your phone").ref,
        text: "123456",
      }),
    ).toEqual(refused('textbox "Code from your phone"', "a one-time code"))
    expect(
      await session.act({
        type: "type",
        ref: find(snapshot.elements, "textbox", "Card number").ref,
        text: "4111111111111111",
      }),
    ).toEqual(refused('textbox "Card number"', "payment card details"))

    // Focusing the field first, by ref or by point, and then typing without a ref or key by key.
    expect((await session.act({ type: "click", ref: password.ref })).ok).toBe(true)
    expect(await session.act({ type: "type", text: "letmein" })).toMatchObject({ ok: false, code: "needs-user" })
    expect(await session.act({ type: "press", key: "x" })).toMatchObject({ ok: false, code: "needs-user" })
    const point = { x: password.box.x + password.box.width / 2, y: password.box.y + password.box.height / 2 }
    expect((await session.act({ type: "click", ...point })).ok).toBe(true)
    expect(await session.act({ type: "type", text: "letmein" })).toMatchObject({ ok: false, code: "needs-user" })
    expect(t.hooks.asked).toEqual([])

    // Fields beside them are open, and the password went out as it was: seven characters, none added.
    expect(
      (await session.act({ type: "type", ref: find(snapshot.elements, "textbox", "Name on card").ref, text: "Ada" }))
        .ok,
    ).toBe(true)
    expect(
      (await session.act({ type: "type", ref: find(snapshot.elements, "textbox", "User name").ref, text: "grace" })).ok,
    ).toBe(true)
    expect((await session.act({ type: "click", ref: find(snapshot.elements, "button", "Sign in").ref })).ok).toBe(true)
    const signed = (await session.snapshot()).text
    expect(signed).toContain("# Signed in as grace")
    expect(signed).toContain("Password length: 7")
  })
})

describe("take-over and the policy", () => {
  test("where the user goes is theirs to decide, and stays approved for the agent", async () => {
    t.hooks.policy = { mode: "ask", allow: ["shop.test"], block: ["blocked.test"] }
    t.hooks.approve = () => false
    const session = await t.browser.open()
    opened.push(session)
    await session.goto("http://shop.test/links")
    const link = find((await session.snapshot()).elements, "link", "Other site")

    session.control("user")
    await session.userInput({ type: "click", x: link.box.x + link.box.width / 2, y: link.box.y + link.box.height / 2 })
    expect(await arrived("other.test/")).toBe(true)
    session.control("agent")
    // The agent's next action runs after the hand-back; the site the user opened needs no question now.
    expect((await session.goto("http://other.test/shop")).ok).toBe(true)
    expect(t.hooks.asked).toEqual([])
    // The hard rules hold for the user's tab as well.
    expect((await session.goto("http://blocked.test/")).code).toBe("blocked")
  })
})
