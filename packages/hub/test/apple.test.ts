import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { AppleAccess, AppleInfo } from "../src/api"
import {
  createApple,
  createAppleHelper,
  formatAgenda,
  parseDay,
  type AppleAnswer,
  type AppleRequest,
  type Wanted,
} from "../src/apple"
import { createDb } from "../src/db"
import { resolveHome } from "../src/home"
import { createRouter } from "../src/router"

const MINUTE = 60_000
const at = (day: number, hour = 0, minute = 0) => new Date(2026, 11, day, hour, minute).getTime()
// Friday 25 December 2026, 10:00 on this machine's clock.
const NOW = at(25, 10)
const span = (text: string, now = NOW) => {
  const found = parseDay(text, now)
  return found ? `${new Date(found.start).toDateString()} x${found.days}` : undefined
}

describe("the day someone means", () => {
  test("today, tomorrow and days counted from now", () => {
    expect(span("")).toBe("Fri Dec 25 2026 x1")
    expect(span("Today")).toBe("Fri Dec 25 2026 x1")
    expect(span("tonight")).toBe("Fri Dec 25 2026 x1")
    expect(span("tomorrow")).toBe("Sat Dec 26 2026 x1")
    expect(span("tomorrow morning")).toBe("Sat Dec 26 2026 x1")
    expect(span("the day after tomorrow")).toBe("Sun Dec 27 2026 x1")
    expect(span("yesterday")).toBe("Thu Dec 24 2026 x1")
    expect(span("in 3 days")).toBe("Mon Dec 28 2026 x1")
  })

  test("weekdays", () => {
    expect(span("monday")).toBe("Mon Dec 28 2026 x1")
    expect(span("on Sunday")).toBe("Sun Dec 27 2026 x1")
    expect(span("thu")).toBe("Thu Dec 31 2026 x1")
    // Said on a Friday, "Friday" is today and "next Friday" is a week on.
    expect(span("friday")).toBe("Fri Dec 25 2026 x1")
    expect(span("next friday")).toBe("Fri Jan 01 2027 x1")
    expect(span("next tuesday")).toBe("Tue Dec 29 2026 x1")
  })

  test("weeks and weekends", () => {
    expect(span("this week")).toBe("Fri Dec 25 2026 x3")
    expect(span("next week")).toBe("Mon Dec 28 2026 x7")
    expect(span("the weekend")).toBe("Sat Dec 26 2026 x2")
    expect(span("weekend", at(26, 9))).toBe("Sat Dec 26 2026 x2")
    expect(span("weekend", at(27, 9))).toBe("Sun Dec 27 2026 x1")
    expect(span("next weekend")).toBe("Sat Jan 02 2027 x2")
  })

  test("dates", () => {
    expect(span("2026-12-31")).toBe("Thu Dec 31 2026 x1")
    expect(span("27 December")).toBe("Sun Dec 27 2026 x1")
    expect(span("Dec 27th")).toBe("Sun Dec 27 2026 x1")
    expect(span("3 jan 2028")).toBe("Mon Jan 03 2028 x1")
    // A date with no year that has passed this year means next year's.
    expect(span("1 march")).toBe("Mon Mar 01 2027 x1")
    expect(span("31 february")).toBeUndefined()
    expect(span("2026-13-01")).toBeUndefined()
    expect(span("whenever suits")).toBeUndefined()
  })
})

describe("what is on, in words", () => {
  const events = [
    { title: "Standup", start: at(26, 9), end: at(26, 9, 30), allDay: false, calendar: "Work", location: "Room 4" },
    { title: "Boxing Day", start: at(26), end: at(27), allDay: true, calendar: "Holidays", location: "" },
    { title: "Night train", start: at(26, 22), end: at(27, 7), allDay: false, calendar: "Home", location: "" },
  ]
  const reminders = [
    { title: "Call the bank", due: at(26, 18), timed: true, list: "Reminders" },
    { title: "Water the plants", due: at(26), timed: false, list: "Home" },
    { title: "Pay rent", due: at(23, 9), timed: true, list: "Home" },
    { title: "Someday", due: undefined, timed: false, list: "Ideas" },
  ]

  test("one day, with events, reminders and what could not be read", () => {
    expect(formatAgenda({ now: NOW, start: at(26), days: 1, events, reminders, notes: ["A note."] })).toBe(
      [
        "It is now Fri 25 Dec 2026, 10:00.",
        [
          "Saturday 26 December (tomorrow)",
          "- 09:00 to 09:30: Standup (Work calendar), at Room 4",
          "- All day: Boxing Day (Holidays calendar)",
          "- 22:00 to later: Night train (Home calendar)",
          "- Reminder: Water the plants (Home list)",
          "- Reminder at 18:00: Call the bank (Reminders list)",
        ].join("\n"),
        "A note.",
      ].join("\n\n"),
    )
  })

  test("several days say each day, an event runs on into the next, and today brings what is overdue", () => {
    const text = formatAgenda({ now: NOW, start: at(25), days: 3, events, reminders })
    expect(text).toContain("Friday 25 December (today)\n- Nothing.")
    expect(text).toContain("Sunday 27 December\n- from earlier to 07:00: Night train (Home calendar)")
    expect(text).toContain("Overdue reminders\n- Pay rent, was due Wednesday 23 December (Home list)")
    // Asked about another day, nothing is said of what is overdue now.
    expect(formatAgenda({ now: NOW, start: at(26), days: 1, events, reminders })).not.toContain("Overdue")
    expect(text).not.toContain("Someday")
  })
})

/** Stands in for macOS: a list of reminders and a calendar, behind the same requests the Mac app answers. */
function fakeMac(
  access: { reminders: AppleAccess; calendar: AppleAccess } = { reminders: "allowed", calendar: "allowed" },
) {
  const state = { access, next: 1 }
  const reminders = new Map<string, { title: string; due?: number; list: string }>()
  const events: Record<string, unknown>[] = []
  const asked: AppleRequest[] = []
  const helper = async (request: AppleRequest): Promise<AppleAnswer> => {
    asked.push(request)
    const refused = (what: "reminders" | "calendar"): AppleAnswer | undefined =>
      state.access[what] === "allowed" ? undefined : { ok: false, code: state.access[what], error: "Not allowed yet." }
    if (request.op === "status") return { ok: true, ...state.access }
    if (request.op === "request") {
      // The user answers macOS's dialog; here they say yes.
      state.access = { ...state.access, [request.what === "calendar" ? "calendar" : "reminders"]: "allowed" }
      return { ok: true, ...state.access }
    }
    if (request.op === "lists")
      return { ok: true, reminderLists: ["Reminders", "Home"], defaultList: "Reminders", calendars: [] }
    if (request.op === "events") return refused("calendar") ?? { ok: true, events }
    const no = refused("reminders")
    if (no) return no
    if (request.op === "reminders")
      return {
        ok: true,
        reminders: [...reminders].map(([id, item]) => ({
          id,
          ...item,
          due: item.due ?? null,
          timed: item.due !== undefined,
        })),
      }
    if (request.op === "addReminder") {
      const id = `apple-${state.next++}`
      reminders.set(id, {
        title: String(request.title),
        due: typeof request.due === "number" ? request.due : undefined,
        list: String(request.list || "Reminders"),
      })
      return { ok: true, id }
    }
    const current = reminders.get(String(request.id))
    if (!current) return { ok: false, code: "gone", error: "That reminder is no longer in Reminders." }
    if (request.op === "updateReminder") {
      reminders.set(String(request.id), {
        ...current,
        title: typeof request.title === "string" ? request.title : current.title,
        due: typeof request.due === "number" ? request.due : undefined,
      })
      return { ok: true, id: request.id }
    }
    if (request.op === "removeReminder") {
      reminders.delete(String(request.id))
      return { ok: true }
    }
    return { ok: false, code: "unknown", error: "?" }
  }
  return { helper, reminders, events, asked, state }
}

describe("Apple Reminders and Calendar", () => {
  const cleanup: (() => Promise<unknown>)[] = []
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((stop) => stop()))
  })

  async function start(access?: { reminders: AppleAccess; calendar: AppleAccess }) {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "bunker-apple-")))
    const db = createDb(resolveHome(dir).db)
    const router = createRouter("/api/bunker")
    const mac = fakeMac(access)
    const clock = { now: NOW }
    const wanted: { list: Wanted[] } = { list: [] }
    const apple = createApple({ db, router, helper: mac.helper, reminders: () => wanted.list, now: () => clock.now })
    cleanup.push(async () => {
      apple.close()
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
      return { status: response?.status ?? 0, body: (await response?.json()) as T }
    }
    const copies = () =>
      [...mac.reminders.values()].map(
        (item) =>
          `${item.title} @ ${item.due === undefined ? "-" : new Date(item.due).toTimeString().slice(0, 5)} in ${item.list}`,
      )
    const ops = () => mac.asked.map((request) => request.op).filter((op) => op !== "status")
    const run = async (args: Record<string, unknown>) => {
      const result = await apple.tool.run(args)
      return typeof result === "string" ? { text: result, failed: false } : { failed: false, ...result }
    }
    return { apple, mac, clock, wanted, call, copies, ops, run }
  }

  test("a reminder set in Bunker gets a copy, which follows it when it moves", async () => {
    const context = await start()
    context.wanted.list = [{ id: "a", title: "Call the bank", due: at(25, 18) }]
    await context.apple.sync()
    expect(context.copies()).toEqual(["Call the bank @ 18:00 in Reminders"])
    expect(context.mac.asked.find((request) => request.op === "addReminder")).toMatchObject({ notes: "Set in Bunker." })

    // Nothing changed: nothing is asked of Reminders again.
    await context.apple.sync()
    expect(context.ops()).toEqual(["addReminder"])

    context.wanted.list = [{ id: "a", title: "Call the bank about the card", due: at(25, 19) }]
    await context.apple.sync()
    expect(context.copies()).toEqual(["Call the bank about the card @ 19:00 in Reminders"])
    expect(context.ops()).toEqual(["addReminder", "updateReminder"])
    expect((await context.call<AppleInfo>("GET", "/apple")).body.copied).toBe(1)
  })

  test("cancelled before its time, the copy goes; once its time has come, the copy stays", async () => {
    const context = await start()
    context.wanted.list = [
      { id: "a", title: "Cancelled", due: at(25, 18) },
      { id: "b", title: "Happened", due: at(25, 11) },
    ]
    await context.apple.sync()
    expect(context.copies()).toHaveLength(2)
    // It is now noon: one has happened (Bunker no longer waits for it), the other was cancelled.
    context.clock.now = at(25, 12)
    context.wanted.list = []
    await context.apple.sync()
    expect(context.copies()).toEqual(["Happened @ 11:00 in Reminders"])
    expect((await context.call<AppleInfo>("GET", "/apple")).body.copied).toBe(0)
  })

  test("a repeating reminder's copy moves on only after the phone has had time to say so", async () => {
    const context = await start()
    context.wanted.list = [{ id: "a", title: "Stretch", due: at(25, 11) }]
    await context.apple.sync()
    // 11:00 comes, and Bunker moves the reminder to tomorrow.
    context.clock.now = at(25, 11) + 5000
    context.wanted.list = [{ id: "a", title: "Stretch", due: at(26, 11) }]
    await context.apple.sync()
    expect(context.mac.reminders.get("apple-1")?.due).toBe(at(25, 11))
    context.clock.now = at(25, 11) + 3 * MINUTE
    await context.apple.sync()
    expect(context.mac.reminders.get("apple-1")?.due).toBe(at(26, 11))
    expect(context.copies()).toHaveLength(1)
  })

  test("a copy deleted in Reminders is made again when the reminder moves", async () => {
    const context = await start()
    context.wanted.list = [{ id: "a", title: "Stretch", due: at(25, 18) }]
    await context.apple.sync()
    context.mac.reminders.clear()
    context.wanted.list = [{ id: "a", title: "Stretch", due: at(25, 20) }]
    await context.apple.sync()
    expect(context.copies()).toEqual(["Stretch @ 20:00 in Reminders"])
  })

  test("copies go to the chosen list, and switching copying off takes back those still to come", async () => {
    const context = await start()
    expect((await context.call<AppleInfo>("PUT", "/apple", { list: " Home " })).body.settings.list).toBe("Home")
    context.wanted.list = [{ id: "a", title: "Bins out", due: at(25, 18) }]
    await context.apple.sync()
    expect(context.copies()).toEqual(["Bins out @ 18:00 in Home"])
    const off = await context.call<AppleInfo>("PUT", "/apple", { mirror: false })
    expect(off.body.settings.mirror).toBe(false)
    expect(context.copies()).toEqual([])
    expect((await context.call("PUT", "/apple", { mirror: "yes" })).status).toBe(400)
    expect((await context.call("PUT", "/apple", { list: 3 })).status).toBe(400)
  })

  test("until the user has allowed it, nothing is asked of Reminders, and connecting asks macOS", async () => {
    const context = await start({ reminders: "undetermined", calendar: "undetermined" })
    context.wanted.list = [{ id: "a", title: "Call the bank", due: at(25, 18) }]
    await context.apple.sync()
    expect(context.ops()).toEqual([])
    const before = (await context.call<AppleInfo>("GET", "/apple")).body
    expect(before).toMatchObject({ available: true, reminders: "undetermined", calendar: "undetermined", lists: [] })

    const after = (await context.call<AppleInfo>("POST", "/apple/connect", { what: "reminders" })).body
    expect(after).toMatchObject({ reminders: "allowed", calendar: "undetermined", lists: ["Reminders", "Home"] })
    // Allowed now: the reminder that was waiting gets its copy.
    expect(context.copies()).toEqual(["Call the bank @ 18:00 in Reminders"])
  })

  describe("asked what is on", () => {
    test("reads the calendar and the reminders for the day", async () => {
      const context = await start()
      context.mac.events.push({
        title: "Dentist",
        start: at(26, 14),
        end: at(26, 15),
        allDay: false,
        calendar: "Home",
        location: "",
      })
      context.mac.reminders.set("x", { title: "Buy stamps", due: at(26, 9), list: "Reminders" })
      const result = await context.run({ day: "tomorrow" })
      expect(result.failed).toBe(false)
      expect(result.text).toContain(
        "Saturday 26 December (tomorrow)\n- 14:00 to 15:00: Dentist (Home calendar)\n- Reminder at 09:00: Buy stamps (Reminders list)",
      )
      expect(context.mac.asked.find((request) => request.op === "events")).toMatchObject({ from: at(26), to: at(27) })
      // "This week" from a Friday is three days; a number of days given wins.
      expect((await context.run({ day: "this week" })).text).toContain("Sunday 27 December")
      expect((await context.run({ day: "today", days: 40 })).text).toContain("Thursday 7 January")
    })

    test("says plainly what is not connected, and never guesses", async () => {
      const none = await start({ reminders: "undetermined", calendar: "denied" })
      const refused = await none.run({ day: "tomorrow" })
      expect(refused.failed).toBe(true)
      expect(refused.text).toContain("Reminders is not connected to Bunker yet")
      expect(refused.text).toContain("System Settings, Privacy & Security, Calendars")
      expect(refused.text).toContain("do not guess")

      const half = await start({ reminders: "allowed", calendar: "undetermined" })
      const partly = await half.run({})
      expect(partly.failed).toBe(false)
      expect(partly.text).toContain("Friday 25 December (today)\n- Nothing.")
      expect(partly.text).toContain("Calendar is not connected to Bunker yet")
      expect(half.ops()).toEqual(["reminders"])
    })

    test("a day it cannot read, and reading switched off", async () => {
      const context = await start()
      expect((await context.run({ day: "whenever" })).text).toContain('"whenever" is not a day')
      await context.call("PUT", "/apple", { read: false })
      const off = await context.run({ day: "today" })
      expect(off).toMatchObject({ failed: true })
      expect(off.text).toContain("switched off in Bunker's Settings")
    })
  })

  test("without the Mac app there is nothing to ask, and the reason says how to get it", async () => {
    const helper = createAppleHelper({ app: "/nowhere/Bunker.app", platform: "darwin" })
    expect(await helper({ op: "status" })).toMatchObject({ ok: false, code: "no-app" })
    expect(
      (await createAppleHelper({ app: "/nowhere/Bunker.app", platform: "linux" })({ op: "status" })).error,
    ).toContain("only on a Mac")
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "bunker-apple-")))
    cleanup.push(() => rm(dir, { recursive: true, force: true }))
    const apple = createApple({
      db: createDb(resolveHome(dir).db),
      router: createRouter("/api/bunker"),
      helper,
      reminders: () => [],
    })
    expect(await apple.info()).toMatchObject({ available: false, reminders: "unknown" })
    const result = await apple.tool.run({ day: "today" })
    expect(typeof result === "string" ? result : result.text).toContain("bin/bunker app")
  })
})
