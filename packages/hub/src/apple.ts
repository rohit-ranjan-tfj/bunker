// Apple Reminders and Calendar.
//
// Two things, both through macOS's own store on this Mac, which iCloud then carries to the user's phone:
//   - a reminder set in Bunker is copied into Apple Reminders, so the phone says so at that time;
//   - an agent asked "what is on tomorrow" can read the calendar and the reminders that are due.
//
// macOS gives this permission to an app, by name. The server is not an app, so it asks Bunker.app, which answers
// one request and quits (mac/Sources/Events.swift). Only the user can give the permission, in macOS's own dialog.

import { randomUUID } from "node:crypto"
import { mkdir, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { AppleAccess, AppleInfo, AppleSettings } from "./api"
import type { Db } from "./db"
import { HttpError, type createRouter } from "./router"
import type { HubTool } from "./tools/server"
import { stamp } from "./when"

export type AppleRequest = { readonly op: string } & Readonly<Record<string, unknown>>
export type AppleAnswer = { readonly ok: boolean; readonly code?: string; readonly error?: string } & Readonly<
  Record<string, unknown>
>
/** Asks macOS one thing through Bunker.app. Never throws: a failure is an answer with `ok: false`. */
export type AppleHelper = (request: AppleRequest) => Promise<AppleAnswer>

const MINUTE = 60_000

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * The real helper: opens Bunker.app with a request file and reads the answer file it leaves. The files are in
 * the temporary folder, outside the folders macOS guards, so this asks the user nothing by itself.
 */
export function createAppleHelper(options: { app: string; platform?: string }): AppleHelper {
  const queue = { last: Promise.resolve() as Promise<unknown> }
  const missing: AppleAnswer = {
    ok: false,
    code: "no-app",
    error: "This needs Bunker's Mac app, which holds the permission. Build it with: bin/bunker app",
  }
  async function ask(request: AppleRequest): Promise<AppleAnswer> {
    if ((options.platform ?? process.platform) !== "darwin")
      return { ok: false, code: "no-app", error: "Apple Reminders and Calendar are only on a Mac." }
    if (!(await Bun.file(path.join(options.app, "Contents/MacOS/Bunker")).exists())) return missing
    const folder = path.join(os.tmpdir(), `bunker-events-${randomUUID()}`)
    await mkdir(folder, { recursive: true, mode: 0o700 })
    const input = path.join(folder, "request.json")
    const output = path.join(folder, "answer.json")
    await Bun.write(input, JSON.stringify(request))
    // `-n`: a fresh run of the app even while its window is open. `-g`: behind what the user is doing.
    // `-W`: wait until it has quit. The helper stops by itself: after 20 seconds, or 5 minutes for the dialog.
    const opened = Bun.spawn(["open", "-n", "-g", "-W", options.app, "--args", "events", input, output], {
      stdout: "ignore",
      stderr: "ignore",
    })
    const limit = setTimeout(() => opened.kill(), request.op === "request" ? 6 * MINUTE : MINUTE)
    await opened.exited.catch(() => undefined)
    clearTimeout(limit)
    const answer: unknown = await Bun.file(output)
      .json()
      .catch(() => undefined)
    await rm(folder, { recursive: true, force: true })
    if (isRecord(answer) && typeof answer.ok === "boolean") return { ...answer, ok: answer.ok }
    return { ok: false, code: "no-answer", error: "Bunker's Mac app did not answer." }
  }
  // One at a time: each is a start of the app.
  return (request) => {
    const next = queue.last.then(() => ask(request))
    queue.last = next.catch(() => undefined)
    return next
  }
}

const ACCESS: readonly AppleAccess[] = ["allowed", "undetermined", "denied", "restricted", "write-only", "unknown"]
const accessOf = (value: unknown): AppleAccess => ACCESS.find((item) => item === value) ?? "unknown"

export const appleDefaults: AppleSettings = { mirror: true, read: true, list: "" }

/** A reminder of Bunker's that should have a copy in Apple Reminders. */
export type Wanted = { readonly id: string; readonly title: string; readonly due: number }
/** A copy that was made: which reminder of Bunker's, and its id in Apple Reminders. */
type Link = Wanted & { readonly apple: string }

export type CalendarEvent = {
  readonly title: string
  readonly start: number
  readonly end: number
  readonly allDay: boolean
  readonly calendar: string
  readonly location: string
}
export type DueReminder = {
  readonly title: string
  readonly due?: number
  /** False when it is due on a day with no time of day. */
  readonly timed: boolean
  readonly list: string
}

const startOfDay = (time: number) => {
  const date = new Date(time)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}
/** Midnight `days` later. Built from the calendar date, so a day with a clock change is still one day. */
const addDays = (start: number, days: number) => {
  const date = new Date(start)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days).getTime()
}

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"]
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]

/**
 * The day or days someone means: "today", "tomorrow", "friday", "next monday", "this week", "the weekend",
 * "in 3 days", "2026-12-27", "27 December". Gives the first midnight and how many days, or nothing when the
 * words name no day.
 */
export function parseDay(text: string, now: number): { start: number; days: number } | undefined {
  const words = text
    .toLowerCase()
    .replace(/[.,!?]/g, " ")
    .replace(/\b(on|the|for|at|my|me)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  const today = startOfDay(now)
  const weekday = new Date(today).getDay()
  if (!words || /^(today|now|tonight|this (morning|afternoon|evening))$/.test(words)) return { start: today, days: 1 }
  if (/^(tomorrow|tmrw|tomorrow (morning|afternoon|evening|night))$/.test(words))
    return { start: addDays(today, 1), days: 1 }
  if (words === "day after tomorrow") return { start: addDays(today, 2), days: 1 }
  if (words === "yesterday") return { start: addDays(today, -1), days: 1 }
  // A week runs Monday to Sunday. "This week" is what is left of it.
  const sinceMonday = (weekday + 6) % 7
  if (/^(this week|rest of (this )?week|week)$/.test(words)) return { start: today, days: 7 - sinceMonday }
  if (words === "next week") return { start: addDays(today, 7 - sinceMonday), days: 7 }
  if (/^(this )?weekend$/.test(words)) {
    // On Sunday the weekend is today; on Saturday it is today and tomorrow.
    if (weekday === 0) return { start: today, days: 1 }
    return { start: addDays(today, 6 - weekday), days: 2 }
  }
  if (words === "next weekend") return { start: addDays(today, 6 - weekday + (weekday === 6 ? 7 : 0) + 7), days: 2 }
  const ahead = /^in (\d{1,3}) days?$/.exec(words)
  if (ahead) return { start: addDays(today, Number(ahead[1])), days: 1 }
  const named = /^(next |this |coming )?([a-z]+)$/.exec(words)
  const index = named ? WEEKDAYS.findIndex((day) => day === named[2] || day.slice(0, 3) === named[2]) : -1
  if (named && index >= 0) {
    const gap = (index - weekday + 7) % 7
    // "Friday" said on a Friday is today; "next Friday" said on a Friday is a week away.
    return { start: addDays(today, gap === 0 && named[1]?.trim() === "next" ? 7 : gap), days: 1 }
  }
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(words)
  if (iso) return dated(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]))
  const dayFirst = /^(\d{1,2})(?:st|nd|rd|th)? ([a-z]{3,9})(?: (\d{4}))?$/.exec(words)
  const monthFirst = /^([a-z]{3,9}) (\d{1,2})(?:st|nd|rd|th)?(?: (\d{4}))?$/.exec(words)
  const parts = dayFirst
    ? { day: Number(dayFirst[1]), month: dayFirst[2], year: dayFirst[3] }
    : monthFirst
      ? { day: Number(monthFirst[2]), month: monthFirst[1], year: monthFirst[3] }
      : undefined
  if (!parts) return undefined
  const month = MONTHS.findIndex((name) => parts.month.startsWith(name))
  if (month < 0) return undefined
  const year = new Date(today).getFullYear()
  if (parts.year) return dated(Number(parts.year), month, parts.day)
  // With no year, the next time that date comes round.
  const thisYear = dated(year, month, parts.day)
  return thisYear && thisYear.start >= today ? thisYear : dated(year + 1, month, parts.day)
}

function dated(year: number, month: number, day: number) {
  const date = new Date(year, month, day)
  // 31 February rolls over into March: not a date.
  if (date.getFullYear() !== year || date.getMonth() !== month || date.getDate() !== day) return undefined
  return { start: date.getTime(), days: 1 }
}

const clock = (time: number) => {
  const date = new Date(time)
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`
}
const dayName = (time: number) =>
  new Date(time).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" })
const named = (title: string) => title.trim() || "(no title)"

/** What is on, as lines a small model can read back without doing sums on dates. */
export function formatAgenda(input: {
  now: number
  start: number
  days: number
  /** Undefined when the calendar could not be read. */
  events?: readonly CalendarEvent[]
  /** Undefined when Reminders could not be read. */
  reminders?: readonly DueReminder[]
  notes?: readonly string[]
}) {
  const today = startOfDay(input.now)
  const end = addDays(input.start, input.days)
  const days = Array.from({ length: input.days }, (_, index) => addDays(input.start, index))
  const label = (day: number) =>
    `${dayName(day)}${day === today ? " (today)" : day === addDays(today, 1) ? " (tomorrow)" : ""}`
  const eventLine = (event: CalendarEvent, day: number) => {
    const next = addDays(day, 1)
    const whole = event.allDay || (event.start <= day && event.end >= next)
    const when = whole
      ? "All day"
      : `${event.start < day ? "from earlier" : clock(event.start)} to ${event.end > next ? "later" : clock(event.end)}`
    const where = event.location ? `, at ${event.location.replace(/\s+/g, " ")}` : ""
    return `- ${when}: ${named(event.title)}${event.calendar ? ` (${event.calendar} calendar)` : ""}${where}`
  }
  const reminderLine = (reminder: DueReminder) =>
    `- Reminder${reminder.timed && reminder.due !== undefined ? ` at ${clock(reminder.due)}` : ""}: ${named(reminder.title)}${reminder.list ? ` (${reminder.list} list)` : ""}`
  const dated = (input.reminders ?? []).filter((reminder) => reminder.due !== undefined)
  const sections = days.map((day) => {
    const next = addDays(day, 1)
    const events = (input.events ?? []).filter((event) => event.start < next && event.end > day)
    const reminders = dated
      .filter((reminder) => (reminder.due ?? 0) >= day && (reminder.due ?? 0) < next)
      .toSorted((a, b) => (a.due ?? 0) - (b.due ?? 0))
    const lines = [...events.map((event) => eventLine(event, day)), ...reminders.map(reminderLine)]
    return `${label(day)}\n${lines.length > 0 ? lines.join("\n") : "- Nothing."}`
  })
  // Overdue is about now, so it is said only when the days asked about include today.
  const overdue =
    input.start <= today && end > today
      ? dated.filter((reminder) => (reminder.due ?? 0) < today).toSorted((a, b) => (a.due ?? 0) - (b.due ?? 0))
      : []
  const late =
    overdue.length > 0
      ? [
          `Overdue reminders\n${overdue
            .slice(0, 20)
            .map(
              (reminder) =>
                `- ${named(reminder.title)}, was due ${dayName(reminder.due ?? 0)}${reminder.list ? ` (${reminder.list} list)` : ""}`,
            )
            .join("\n")}`,
        ]
      : []
  return [`It is now ${stamp(input.now)}.`, ...sections, ...late, ...(input.notes ?? [])].join("\n\n")
}

export function createApple(options: {
  db: Db
  router: ReturnType<typeof createRouter>
  helper: AppleHelper
  /** Bunker's own reminders that are still to come. */
  reminders: () => readonly Wanted[]
  now?: () => number
  /** How long after a reminder's time its copy is left alone, so the phone can say so first. */
  settleMs?: number
}) {
  const now = options.now ?? Date.now
  const settle = options.settleMs ?? 2 * MINUTE
  const stored = options.db.setting<Partial<AppleSettings>>("apple", {})
  const links = options.db.records<Link>("apple-reminders")
  const get = (): AppleSettings => ({ ...appleDefaults, ...stored.get() })
  const state: { work: Promise<unknown>; again?: ReturnType<typeof setTimeout>; closed: boolean } = {
    work: Promise.resolve(),
    closed: false,
  }

  async function access() {
    const answer = await options.helper({ op: "status" })
    return {
      available: answer.code !== "no-app",
      reason: answer.ok ? undefined : answer.error,
      reminders: answer.ok ? accessOf(answer.reminders) : ("unknown" as const),
      calendar: answer.ok ? accessOf(answer.calendar) : ("unknown" as const),
    }
  }

  /**
   * Makes Apple Reminders match Bunker's reminders: a copy for each one still to come, moved when its time
   * moves, removed when it is cancelled before its time. A copy whose time has come is left for the user to
   * tick off. Nothing in Reminders that Bunker did not put there is touched.
   */
  async function reconcile() {
    const settings = get()
    const wanted = settings.mirror ? options.reminders() : []
    const linked = links.list()
    if (wanted.length === 0 && linked.length === 0) return
    if ((await access()).reminders !== "allowed") return
    const at = now()
    const later: number[] = []
    for (const link of linked) {
      if (wanted.some((item) => item.id === link.id)) continue
      // Cancelled, paused or switched off before its time: Bunker's copy goes. After its time it stays.
      if (link.due > at) await options.helper({ op: "removeReminder", id: link.apple })
      links.remove(link.id)
    }
    for (const item of wanted) {
      const link = links.get(item.id)
      if (link && link.due === item.due && link.title === item.title) continue
      // A repeating reminder has just come due and moved on. Its copy waits a little before it moves too.
      if (link && link.due <= at && at - link.due < settle) {
        later.push(link.due + settle - at)
        continue
      }
      const moved = link
        ? await options.helper({ op: "updateReminder", id: link.apple, due: item.due, title: item.title })
        : undefined
      if (moved?.ok) {
        links.put(item.id, { ...item, apple: link?.apple ?? "" })
        continue
      }
      // No copy yet, or the user deleted it in Reminders: make one.
      if (link && moved?.code !== "gone") continue
      const made = await options.helper({
        op: "addReminder",
        title: item.title,
        due: item.due,
        list: settings.list,
        notes: "Set in Bunker.",
      })
      if (made.ok && typeof made.id === "string") links.put(item.id, { ...item, apple: made.id })
    }
    if (later.length > 0 && !state.closed) {
      clearTimeout(state.again)
      state.again = setTimeout(sync, Math.min(...later) + 1000)
    }
  }

  /** Brings Apple Reminders up to date, after whatever is already under way. Never throws. */
  function sync() {
    const next = state.work.then(reconcile).catch(() => undefined)
    state.work = next
    return next
  }

  async function info(): Promise<AppleInfo> {
    const status = await access()
    const lists = status.reminders === "allowed" ? await options.helper({ op: "lists" }) : undefined
    const names = (value: unknown) =>
      Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []
    return {
      ...status,
      settings: get(),
      lists: names(lists?.reminderLists),
      defaultList: typeof lists?.defaultList === "string" ? lists.defaultList : "",
      copied: links.list().length,
    }
  }

  options.router.get("/apple", info)
  options.router.put("/apple", async ({ body }) => {
    const patch = await body<Record<string, unknown>>()
    const bad = (name: string) => new HttpError(400, `${name} must be true or false.`, "setting")
    if ("mirror" in patch && typeof patch.mirror !== "boolean") throw bad("mirror")
    if ("read" in patch && typeof patch.read !== "boolean") throw bad("read")
    if ("list" in patch && typeof patch.list !== "string") throw new HttpError(400, "list must be a name.", "setting")
    stored.set({
      ...get(),
      ...(typeof patch.mirror === "boolean" ? { mirror: patch.mirror } : {}),
      ...(typeof patch.read === "boolean" ? { read: patch.read } : {}),
      ...(typeof patch.list === "string" ? { list: patch.list.trim().slice(0, 120) } : {}),
    })
    await sync()
    return info()
  })
  // Has macOS ask the user. The answer is theirs alone to give, in macOS's own dialog; this waits for it.
  options.router.post("/apple/connect", async ({ body }) => {
    const what = (await body<{ what?: unknown }>()).what === "calendar" ? "calendar" : "reminders"
    const answer = await options.helper({ op: "request", what })
    if (!answer.ok && answer.code !== "timeout")
      throw new HttpError(answer.code === "no-app" ? 409 : 502, answer.error ?? "macOS did not answer.", "apple")
    await sync()
    return info()
  })

  const notConnected = (what: string, status: AppleAccess) =>
    status === "undetermined"
      ? `${what} is not connected to Bunker yet. The user can connect it in Settings, under Apple Reminders and Calendar.`
      : `macOS is not letting Bunker read ${what}. The user can allow it in System Settings, Privacy & Security, ${what === "Calendar" ? "Calendars" : "Reminders"}.`

  const tool: HubTool = {
    name: "agenda",
    description:
      "What is on the user's calendar and which of their reminders are due, read from the Calendar and Reminders apps on this Mac. Use it when the user asks what is on today, tomorrow, on some day or this week, or what they have to do.",
    parameters: {
      type: "object",
      properties: {
        day: {
          type: "string",
          description:
            'The first day to look at: "today", "tomorrow", a weekday like "friday", "this week", "weekend", or a date like 2026-12-27. Default today.',
        },
        days: { type: "integer", minimum: 1, maximum: 14, description: "How many days to look at. Default 1." },
      },
    },
    async run(args) {
      if (!get().read)
        return {
          text: "Reading the calendar and reminders is switched off in Bunker's Settings, under Apple Reminders and Calendar. Tell the user that.",
          failed: true,
        }
      const asked = typeof args.day === "string" ? args.day : ""
      const span = parseDay(asked, now())
      if (!span)
        return {
          text: `"${asked}" is not a day this tool understands. Give today, tomorrow, a weekday, "this week" or a date like 2026-12-27.`,
          failed: true,
        }
      const count = typeof args.days === "number" ? Math.round(args.days) : Number.parseInt(String(args.days), 10)
      const days = Number.isFinite(count) ? Math.min(Math.max(count, 1), 14) : span.days
      const status = await access()
      if (!status.available)
        return { text: `${status.reason ?? "Bunker's Mac app is missing."} Tell the user that.`, failed: true }
      if (status.calendar !== "allowed" && status.reminders !== "allowed")
        return {
          text: `${notConnected("Calendar", status.calendar)} ${notConnected("Reminders", status.reminders)} Tell the user that; do not guess what is on.`,
          failed: true,
        }
      const end = addDays(span.start, days)
      const events =
        status.calendar === "allowed" ? await options.helper({ op: "events", from: span.start, to: end }) : undefined
      const reminders = status.reminders === "allowed" ? await options.helper({ op: "reminders", to: end }) : undefined
      const rows = (value: unknown) => (Array.isArray(value) ? value.filter(isRecord) : [])
      const word = (value: unknown) => (typeof value === "string" ? value : "")
      const notes = [
        ...(status.calendar === "allowed" ? [] : [notConnected("Calendar", status.calendar)]),
        ...(status.reminders === "allowed" ? [] : [notConnected("Reminders", status.reminders)]),
        ...(events && !events.ok ? [`The calendar could not be read: ${events.error ?? "no reason given"}.`] : []),
        ...(reminders && !reminders.ok
          ? [`Reminders could not be read: ${reminders.error ?? "no reason given"}.`]
          : []),
      ]
      return formatAgenda({
        now: now(),
        start: span.start,
        days,
        events: events?.ok
          ? rows(events.events).flatMap((row): CalendarEvent[] =>
              typeof row.start === "number" && typeof row.end === "number"
                ? [
                    {
                      title: word(row.title),
                      start: row.start,
                      end: row.end,
                      allDay: row.allDay === true,
                      calendar: word(row.calendar),
                      location: word(row.location),
                    },
                  ]
                : [],
            )
          : undefined,
        reminders: reminders?.ok
          ? rows(reminders.reminders).map(
              (row): DueReminder => ({
                title: word(row.title),
                due: typeof row.due === "number" ? row.due : undefined,
                timed: row.timed === true,
                list: word(row.list),
              }),
            )
          : undefined,
        notes,
      })
    },
  }

  return {
    info,
    sync,
    tool,
    settings: get,
    close() {
      state.closed = true
      clearTimeout(state.again)
    },
  }
}
