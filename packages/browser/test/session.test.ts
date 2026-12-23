import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import type { LiveFrame, Session, SnapshotElement } from "../src/types"
import { find, startBrowser, startServer } from "./fixture"

// Every test here drives a real Chromium, and the first one also starts it.
setDefaultTimeout(30_000)

const server = startServer()
const t = await startBrowser(server)
const opened: Session[] = []
const open = async (path: string) => {
  const session = await t.browser.open()
  opened.push(session)
  const result = await session.goto(`http://shop.test${path}`)
  expect(result.ok).toBe(true)
  return session
}
const center = (element: SnapshotElement) => ({
  x: element.box.x + element.box.width / 2,
  y: element.box.y + element.box.height / 2,
})

beforeEach(() => t.reset())

afterAll(async () => {
  await Promise.all(opened.map((session) => session.close()))
  await t.stop()
  server.stop()
})

describe("snapshot", () => {
  test("lists the page as lines with refs a model can act on", async () => {
    const session = await open("/search")
    const snapshot = await session.snapshot()
    expect(snapshot.url).toBe("http://shop.test/search")
    expect(snapshot.title).toBe("Search")
    expect(snapshot.truncated).toBe(false)
    const query = find(snapshot.elements, "textbox", "Query")
    const button = find(snapshot.elements, "button", "Search")
    expect(query.ref).toMatch(/^(f\d+)?e\d+$/)
    expect(snapshot.text.split("\n")).toEqual([
      "# Find a kettle",
      `[${query.ref}] textbox "Query"`,
      `[${button.ref}] button "Search"`,
    ])
    expect(query.visible).toBe(true)
    expect(query.box.width).toBeGreaterThan(0)
  })

  test("shows the state of each kind of control", async () => {
    const session = await open("/controls")
    const text = (await session.snapshot()).text
    expect(text).toMatch(/\[\w+\] combobox "Colour" value: "Red" options: Red \| Green \| Blue/)
    expect(text).toMatch(/\[\w+\] checkbox "Send me news" \(not checked\)/)
    expect(text).toMatch(/\[\w+\] button "Not yet" \(disabled\)/)
    expect(text).toMatch(/\[\w+\] clickable "Open card"/)
    // A label is printed once, as the name of its field, and plain text keeps its own line.
    expect(text.match(/Notes/g)).toHaveLength(1)
    expect(text).toContain("Key: none")
  })

  test("puts the visible part first and cuts a long page at the limit", async () => {
    const session = await open("/long")
    const whole = await session.snapshot({ limit: 100_000 })
    const lines = whole.text.split("\n")
    expect(lines[0]).toBe("# Top of the page")
    const divider = lines.indexOf("--- below the visible part: scroll down to see it ---")
    expect(divider).toBeGreaterThan(5)
    expect(lines.findIndex((line) => line.includes('button "Bottom button"'))).toBeGreaterThan(divider)
    expect(find(whole.elements, "button", "Top button").visible).toBe(true)
    expect(find(whole.elements, "button", "Bottom button").visible).toBe(false)

    const cut = await session.snapshot({ limit: 300 })
    expect(cut.truncated).toBe(true)
    expect(cut.text).toMatch(/\n\(cut here: \d+ more lines are not shown\)$/)
    expect(cut.text.lastIndexOf("\n")).toBeLessThanOrEqual(300)
    // The element list is whole even when the text is not.
    expect(find(cut.elements, "button", "Bottom button").visible).toBe(false)
  })

  test("after scrolling, what is on screen now comes first", async () => {
    const session = await open("/long")
    await session.act({ type: "scroll", direction: "down", amount: 5_000 })
    const snapshot = await session.snapshot({ limit: 100_000 })
    expect(find(snapshot.elements, "button", "Bottom button").visible).toBe(true)
    expect(find(snapshot.elements, "button", "Top button").visible).toBe(false)
    const lines = snapshot.text.split("\n")
    const divider = lines.indexOf("--- above the visible part: scroll up to see it ---")
    expect(lines.findIndex((line) => line.includes('button "Bottom button"'))).toBeLessThan(divider)
    expect(lines.findIndex((line) => line.includes('button "Top button"'))).toBeGreaterThan(divider)
  })

  test("hides what is typed in password, code and card fields", async () => {
    const session = await open("/login")
    const snapshot = await session.snapshot()
    expect(snapshot.text).not.toContain("hunter2")
    expect(snapshot.text).toMatch(/\[\w+\] textbox "User name" value: "ada"/)
    expect(snapshot.text).toMatch(
      /\[\w+\] textbox "Password" value: \(hidden\) \(password field: only the user may type here\)/,
    )
    expect(snapshot.text).toMatch(/\[\w+\] textbox "Code from your phone" value: \(hidden\)/)
    expect(snapshot.text).toMatch(/\[\w+\] textbox "Card number" value: \(hidden\)/)
    expect(find(snapshot.elements, "textbox", "Password")).toMatchObject({ value: "(hidden)", sensitive: "password" })
    expect(find(snapshot.elements, "textbox", "Code from your phone").sensitive).toBe("one-time-code")
    expect(find(snapshot.elements, "textbox", "Card number").sensitive).toBe("payment-card")
    expect(find(snapshot.elements, "textbox", "Name on card").sensitive).toBeUndefined()
    expect(JSON.stringify(snapshot)).not.toContain("hunter2")
    expect(await session.text()).not.toContain("hunter2")
  })
})

describe("actions", () => {
  test("click follows links through a three-step flow and says where it ended", async () => {
    const session = await open("/shop")
    const list = await session.snapshot()
    const first = await session.act({ type: "click", ref: find(list.elements, "link", "Blue kettle").ref })
    expect(first).toEqual({
      ok: true,
      message: 'Clicked link "Blue kettle". The page is now "Blue kettle" (http://shop.test/shop/item/1).',
      urlChanged: true,
      code: undefined,
    })
    const detail = await session.snapshot()
    expect(detail.text).toContain("Price: 11 euros. Boils in 4 minutes.")
    const second = await session.act({ type: "click", ref: find(detail.elements, "link", "Choose this kettle").ref })
    expect(second.message).toBe(
      'Clicked link "Choose this kettle". The page is now "Confirmed" (http://shop.test/shop/confirm?item=1).',
    )
    expect((await session.snapshot()).text).toContain("You chose the Blue kettle.")
  })

  test("a ref from an earlier page, or one that never existed, fails with a message", async () => {
    const session = await open("/shop")
    const old = find((await session.snapshot()).elements, "link", "Blue kettle").ref
    await session.goto("http://shop.test/search")
    await session.snapshot()
    const stale = await session.act({ type: "click", ref: old })
    expect(stale).toMatchObject({ ok: false, urlChanged: false, code: "error" })
    expect(stale.message).toBe(`There is no element ${old} on the page now. Choose a ref from the latest page.`)
    expect((await session.act({ type: "click", ref: "e9999" })).ok).toBe(false)
    expect((await session.act({ type: "click", ref: "the search button" })).ok).toBe(false)
  })

  test("type, press, select, hover, and clicks by ref, by count and by point", async () => {
    const session = await open("/controls")
    const snapshot = await session.snapshot()
    const ref = (role: string, name: string) => find(snapshot.elements, role, name).ref

    const typed = await session.act({ type: "type", ref: ref("textbox", "Notes"), text: "kettle" })
    expect(typed).toMatchObject({ ok: true, message: 'Typed "kettle" into textbox "Notes".', urlChanged: false })
    // Typing by ref replaces what the field held.
    await session.act({ type: "type", ref: ref("textbox", "Notes"), text: "teapot" })
    expect(find((await session.snapshot()).elements, "textbox", "Notes").value).toBe("teapot")

    // The field is focused, so a key press lands in it; key names are forgiving.
    expect((await session.act({ type: "press", key: "x" })).message).toBe("Pressed x.")
    expect((await session.act({ type: "press", key: "backspace" })).message).toBe("Pressed Backspace.")
    expect((await session.snapshot()).text).toContain("Key: Backspace")
    // Without a ref, text goes to the focused field, after what is there.
    expect((await session.act({ type: "type", text: "s" })).message).toBe('Typed "s" into text field "Notes".')
    expect(find((await session.snapshot()).elements, "textbox", "Notes").value).toBe("teapots")
    expect((await session.act({ type: "press", key: "NoSuchKey" })).ok).toBe(false)

    expect((await session.act({ type: "select", ref: ref("combobox", "Colour"), value: "Blue" })).message).toBe(
      'Chose "Blue" in combobox "Colour".',
    )
    expect((await session.act({ type: "select", ref: ref("combobox", "Colour"), value: "Purple" })).message).toBe(
      'combobox "Colour" has no option "Purple". Its options are: Red, Green, Blue.',
    )
    expect((await session.act({ type: "select", ref: ref("textbox", "Notes"), value: "Blue" })).ok).toBe(false)
    expect((await session.act({ type: "click", ref: ref("checkbox", "Send me news") })).ok).toBe(true)
    expect(
      (await session.act({ type: "hover", x: 100, y: center(find(snapshot.elements, "button", "Not yet")).y + 30 })).ok,
    ).toBe(true)
    expect((await session.act({ type: "click", ref: ref("button", "Press twice"), count: 2 })).ok).toBe(true)
    const card = center(find(snapshot.elements, "clickable", "Open card"))
    expect((await session.act({ type: "click", ...card })).message).toMatch(
      /^Clicked div "Open card" at \(\d+, \d+\)\.$/,
    )

    const after = await session.snapshot()
    expect(after.text).toContain("Colour: b")
    expect(after.text).toContain("News: true")
    expect(after.text).toContain("Menu is open")
    expect(after.text).toMatch(/button "Pressed twice"/)
    expect(after.text).toMatch(/clickable "Card opened"/)
    expect(after.text).toMatch(/checkbox "Send me news" \(checked\)/)
    expect(after.text).toMatch(/combobox "Colour" value: "Blue"/)
  })

  test("a message the page pops up is passed on, and a point off the page is refused", async () => {
    const session = await open("/controls")
    const snapshot = await session.snapshot()
    const saved = await session.act({ type: "click", ref: find(snapshot.elements, "button", "Save").ref })
    expect(saved.message).toBe('Clicked button "Save". The page showed a message: "Saved your notes".')
    const outside = await session.act({ type: "click", x: 5_000, y: 10 })
    expect(outside).toMatchObject({ ok: false, code: "error" })
    expect(outside.message).toContain("outside the page, which is 1280 by 720 pixels")
  })

  test("a disabled control is refused at once, with the reason", async () => {
    const session = await open("/controls")
    const snapshot = await session.snapshot()
    const result = await session.act({ type: "click", ref: find(snapshot.elements, "button", "Not yet").ref })
    expect(result).toEqual({
      ok: false,
      message: 'button "Not yet" is disabled, so it cannot be used now.',
      urlChanged: false,
      code: "error",
    })
  })

  test("scroll reports how far the page moved, and when it cannot move further", async () => {
    const session = await open("/long")
    const down = await session.act({ type: "scroll", direction: "down" })
    expect(down.message).toMatch(/^Scrolled down 576 pixels, to 576 of \d+\.$/)
    const far = await session.act({ type: "scroll", direction: "down", amount: 10_000 })
    expect(far.message).toMatch(/^Scrolled down \d+ pixels, to (\d+) of \1\.$/)
    const stuck = await session.act({ type: "scroll", direction: "down" })
    expect(stuck).toMatchObject({
      ok: true,
      message: "Scrolled down, but the page did not move: this is as far as it goes.",
    })
    const up = await session.act({ type: "scroll", direction: "up", amount: 10_000 })
    expect(up.message).toMatch(/^Scrolled up \d+ pixels, to 0 of \d+\.$/)
  })

  test("wait, back, forward and reload", async () => {
    const session = await open("/shop")
    await session.goto("http://shop.test/shop/item/2")
    const started = performance.now()
    expect(await session.act({ type: "wait", ms: 300 })).toMatchObject({
      ok: true,
      message: "Waited 300 ms.",
      urlChanged: false,
    })
    expect(performance.now() - started).toBeGreaterThanOrEqual(300)

    const back = await session.act({ type: "back" })
    expect(back).toMatchObject({
      ok: true,
      urlChanged: true,
      message: 'Went back. The page is now "Kettles" (http://shop.test/shop).',
    })
    const forward = await session.forward()
    expect(forward.message).toBe('Went forward. The page is now "Green kettle" (http://shop.test/shop/item/2).')
    expect(await session.forward()).toMatchObject({ ok: false, message: "There is no later page to go forward to." })
    expect(await session.reload()).toMatchObject({ ok: true, message: "Reloaded the page.", urlChanged: false })
    expect(session.url()).toBe("http://shop.test/shop/item/2")
    expect(session.title()).toBe("Green kettle")
  })

  test("an address without a scheme is taken as https, and a failed load leaves the tab where it was", async () => {
    const session = await open("/links")
    // Nothing answers TLS on the test port, so these loads fail; what matters is the address tried and what follows.
    const result = await session.goto("shop.test/search")
    expect(result).toEqual({
      ok: false,
      message: "Could not open https://shop.test/search: the page failed to load.",
      urlChanged: false,
      code: "error",
    })
    const link = find((await session.snapshot()).elements, "link", "Broken site")
    const click = await session.act({ type: "click", ref: link.ref })
    expect(click).toEqual({
      ok: false,
      message: 'Clicked link "Broken site". Could not open https://shop.test/: the page failed to load.',
      urlChanged: false,
      code: "error",
    })
    // No error page took the place of the page: its refs still work.
    expect(session.url()).toBe("http://shop.test/links")
    expect((await session.act({ type: "hover", ref: link.ref })).ok).toBe(true)
  })
})

describe("reading and seeing", () => {
  test("text gives the main content first and cuts at the limit", async () => {
    const session = await open("/shop/item/1")
    const text = await session.text()
    expect(text.indexOf("Blue kettle")).toBe(0)
    expect(text.indexOf("Price: 11 euros")).toBeLessThan(text.indexOf("All kettles"))
    expect(await session.text({ limit: 11 })).toBe(
      `Blue kettle\n(cut here: ${text.length - 11} more characters are not shown)`,
    )
  })

  test("screenshot gives JPEG or PNG bytes at the viewport size", async () => {
    const session = await open("/shop")
    const jpeg = await session.screenshot({ format: "jpeg", quality: 50 })
    expect(jpeg).toMatchObject({ mime: "image/jpeg", width: 1280, height: 720 })
    expect([...jpeg.data.slice(0, 3)]).toEqual([0xff, 0xd8, 0xff])
    const png = await session.screenshot({ format: "png" })
    expect(png.mime).toBe("image/png")
    expect([...png.data.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47])
    // The PNG header holds the image size: one pixel per CSS pixel.
    const header = new DataView(png.data.buffer, png.data.byteOffset)
    expect([header.getUint32(16), header.getUint32(20)]).toEqual([1280, 720])
  })

  test("a session can have its own viewport", async () => {
    const session = await t.browser.open({ viewport: { width: 800, height: 600 } })
    opened.push(session)
    await session.goto("http://shop.test/shop")
    expect(session.viewport).toEqual({ width: 800, height: 600 })
    expect(await session.screenshot()).toMatchObject({ width: 800, height: 600 })
  })

  test("frames arrive while someone watches, with the address and title", async () => {
    const session = await open("/shop")
    const frames: LiveFrame[] = []
    const first = Promise.withResolvers<void>()
    const stop = session.frames((frame) => {
      frames.push(frame)
      first.resolve()
    })
    await first.promise
    expect(frames[0]).toMatchObject({ mime: "image/jpeg", width: 1280, height: 720, url: "http://shop.test/shop" })
    expect([...frames[0].data.slice(0, 3)]).toEqual([0xff, 0xd8, 0xff])

    // A change on the page brings new frames.
    const before = frames.length
    const next = Promise.withResolvers<void>()
    const other = session.frames((frame) => {
      if (frame.url.endsWith("/shop/item/0") && frame.title === "Red kettle") next.resolve()
    })
    await session.goto("http://shop.test/shop/item/0")
    await next.promise
    expect(frames.length).toBeGreaterThan(before)
    expect(frames.at(-1)?.title).toBe("Red kettle")

    // After the last listener leaves, nothing more is delivered.
    stop()
    other()
    const count = frames.length
    await session.goto("http://shop.test/shop/item/1")
    await session.act({ type: "scroll", direction: "down" })
    expect(frames.length).toBe(count)
  })
})

describe("take-over", () => {
  test("agent actions wait while the user has control, and the user's input is not restricted", async () => {
    const session = await open("/login")
    const snapshot = await session.snapshot()
    session.control("user")
    expect(session.controller()).toBe("user")
    const progress = { done: false }
    const waiting = session
      .act({ type: "type", ref: find(snapshot.elements, "textbox", "Name on card").ref, text: "Ada" })
      .then((result) => {
        progress.done = true
        return result
      })

    // The user types a password, which an agent may not, and submits the form with no approval asked.
    const password = center(find(snapshot.elements, "textbox", "Password"))
    await session.userInput({ type: "move", ...password })
    await session.userInput({ type: "click", ...password, count: 3 })
    await session.userInput({ type: "text", text: "correct horse" })
    const user = center(find(snapshot.elements, "textbox", "User name"))
    await session.userInput({ type: "click", ...user })
    await session.userInput({ type: "key", key: "End" })
    await session.userInput({ type: "text", text: "-lovelace" })
    expect(progress.done).toBe(false)
    await session.userInput({ type: "key", key: "Enter" })

    // The agent's action was held back all that time. The hand-back releases it, onto the page the user left.
    expect(progress.done).toBe(false)
    session.control("agent")
    const result = await waiting
    expect(progress.done).toBe(true)
    expect(result.ok).toBe(false)
    expect(session.url()).toBe("http://shop.test/login")
    const signed = (await session.snapshot()).text
    expect(signed).toContain("# Signed in as ada-lovelace")
    expect(signed).toContain("Password length: 13")
    expect(t.hooks.asked).toEqual([])
    expect(t.hooks.events.filter((event) => event.type === "control")).toEqual([
      { type: "control", session: session.id, owner: "user" },
      { type: "control", session: session.id, owner: "agent" },
    ])
  })

  test("the user's wheel scrolls the page", async () => {
    const session = await open("/long")
    session.control("user")
    await session.userInput({ type: "wheel", x: 640, y: 360, deltaX: 0, deltaY: 5_000 })
    session.control("agent")
    // The wheel scrolls with an animation, so look until the end of the page is on screen.
    const deadline = Date.now() + 10_000
    const bottom = async (): Promise<boolean> => {
      const visible = find((await session.snapshot({ limit: 100_000 })).elements, "button", "Bottom button").visible
      return visible || Date.now() > deadline ? visible : bottom()
    }
    expect(await bottom()).toBe(true)
  })
})

describe("tabs and events", () => {
  test("a new tab becomes the current page, and going back closes it", async () => {
    const session = await open("/popup")
    const snapshot = await session.snapshot()
    const result = await session.act({ type: "click", ref: find(snapshot.elements, "link", "Open the details").ref })
    expect(result).toMatchObject({ ok: true, urlChanged: true })
    expect(result.message).toBe(
      'Clicked link "Open the details". A new tab opened and is now the current page. The page is now "Details" (http://shop.test/popup/target).',
    )
    expect(session.url()).toBe("http://shop.test/popup/target")
    const popup = await session.snapshot()
    expect(popup.text).toContain("# Details in a new tab")
    expect(await session.screenshot()).toMatchObject({ width: 1280, height: 720 })

    // The new tab is driven like the first one.
    await session.act({ type: "click", ref: find(popup.elements, "link", "Shop").ref })
    expect(session.url()).toBe("http://shop.test/shop")
    await session.act({ type: "back" })
    expect(session.url()).toBe("http://shop.test/popup/target")
    const back = await session.act({ type: "back" })
    expect(back.message).toBe(
      'Closed the tab and returned to the one before it. The tab closed. The page is now "Opener" (http://shop.test/popup).',
    )
    expect(session.url()).toBe("http://shop.test/popup")
  })

  test("a new tab is held to the same policy", async () => {
    const session = await open("/popup")
    const snapshot = await session.snapshot()
    const result = await session.act({ type: "click", ref: find(snapshot.elements, "link", "Open a blocked site").ref })
    expect(result).toMatchObject({ ok: false, code: "blocked", urlChanged: false })
    expect(result.message).toContain("Going to http://blocked.test/ was refused: blocked.test is on the block list.")
    expect(session.url()).toBe("http://shop.test/popup")
    expect(server.hits.filter((hit) => hit.startsWith("blocked.test"))).toEqual([])
  })

  test("events tell the story of a session, and a closed session refuses work", async () => {
    const session = await t.browser.open()
    const seen: string[] = []
    const stop = session.events((event) => seen.push(event.type))
    await session.goto("http://shop.test/search")
    const snapshot = await session.snapshot()
    await session.act({ type: "type", ref: find(snapshot.elements, "textbox", "Query").ref, text: "red", submit: true })
    await session.close()
    stop()
    expect(seen).toEqual([
      "navigation",
      "action",
      "approval-asked",
      "approval-answered",
      "navigation",
      "action",
      "closed",
    ])
    expect(t.hooks.events.find((event) => event.type === "navigation" && event.session === session.id)).toEqual({
      type: "navigation",
      session: session.id,
      url: "http://shop.test/search",
      title: "Search",
    })
    expect(t.hooks.events.findLast((event) => event.session === session.id)).toEqual({
      type: "closed",
      session: session.id,
    })

    expect(session.closed()).toBe(true)
    expect(await session.act({ type: "wait", ms: 1 })).toEqual({
      ok: false,
      message: "The browser session is closed.",
      urlChanged: false,
      code: "error",
    })
    expect(session.snapshot()).rejects.toThrow("The browser session is closed.")
    expect(t.browser.sessions().includes(session)).toBe(false)
  })
})
