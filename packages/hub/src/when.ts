// When something should happen, as people and small models write it: "in 20 minutes", "tomorrow 9am",
// "friday 17:30", "2026-12-25 09:00"; and how often: "daily", "weekdays", "every 2 hours", or a cron line.
//
// Times are wall-clock times on this Mac. Repeats that follow the calendar are kept as cron lines and read with
// Effect's Cron, the same reader the harness's own scheduler uses; repeats that follow the clock are intervals.

import { Cron, Option, Result } from "effect"

export type Schedule =
  | { readonly type: "once"; readonly at: number }
  /** Every `everyMs`, counted from `from`. */
  | { readonly type: "every"; readonly everyMs: number; readonly from: number }
  | { readonly type: "cron"; readonly cron: string; readonly tz: string }

export type Parsed<Value> =
  | { readonly ok: true; readonly value: Value }
  | { readonly ok: false; readonly error: string }

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const good = <Value>(value: Value): Parsed<Value> => ({ ok: true, value })
const bad = (error: string): Parsed<never> => ({ ok: false, error })

export const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone

const UNITS: ReadonlyArray<readonly [RegExp, number]> = [
  [/^(s|sec|secs|second|seconds)$/, SECOND],
  [/^(m|min|mins|minute|minutes)$/, MINUTE],
  [/^(h|hr|hrs|hour|hours)$/, HOUR],
  [/^(d|day|days)$/, DAY],
  [/^(w|wk|wks|week|weeks)$/, 7 * DAY],
]

const WORDS: Record<string, number> = {
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  fifteen: 15,
  twenty: 20,
  thirty: 30,
  half: 0.5,
}

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"]
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]

const weekday = (word: string) => WEEKDAYS.findIndex((name) => name === word || name.slice(0, 3) === word)
const month = (word: string) => MONTHS.indexOf(word.slice(0, 3))

/** "10 minutes", "2h", "an hour", "half an hour", "1 hour 30 minutes" as milliseconds. */
export function parseDuration(text: string): number | undefined {
  const words = text
    .toLowerCase()
    .replace(/(\d)([a-z])/g, "$1 $2")
    .replace(/\band\b|,/g, " ")
    .replace(/\bhalf an?\b/g, "half")
    .split(/\s+/)
    .filter(Boolean)
  if (words.length === 0 || words.length % 2 !== 0) return undefined
  const parts = Array.from({ length: words.length / 2 }, (_, index) => {
    const count = WORDS[words[index * 2]] ?? Number(words[index * 2])
    const unit = UNITS.find(([pattern]) => pattern.test(words[index * 2 + 1]))?.[1]
    return Number.isFinite(count) && count > 0 && unit ? count * unit : undefined
  })
  if (parts.some((part) => part === undefined)) return undefined
  return Math.round(parts.reduce<number>((sum, part) => sum + (part ?? 0), 0))
}

type Clock = { readonly hour: number; readonly minute: number }

const NAMED: Record<string, Clock> = {
  noon: { hour: 12, minute: 0 },
  midday: { hour: 12, minute: 0 },
  midnight: { hour: 0, minute: 0 },
  morning: { hour: 9, minute: 0 },
  afternoon: { hour: 15, minute: 0 },
  evening: { hour: 19, minute: 0 },
  night: { hour: 21, minute: 0 },
}

/** "9", "9am", "9:30 pm", "21:15", "noon". */
function parseClock(text: string): Clock | undefined {
  const input = text.trim().replace(/\./g, "")
  if (NAMED[input]) return NAMED[input]
  const match = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/.exec(input)
  if (!match) return undefined
  const minute = Number(match[2] ?? 0)
  const raw = Number(match[1])
  if (minute > 59 || raw > 23 || (match[3] && (raw < 1 || raw > 12))) return undefined
  const hour = match[3] === "pm" ? (raw % 12) + 12 : match[3] === "am" ? raw % 12 : raw
  return { hour, minute }
}

const at = (base: Date, days: number, clock: Clock) =>
  new Date(base.getFullYear(), base.getMonth(), base.getDate() + days, clock.hour, clock.minute).getTime()

const NINE: Clock = { hour: 9, minute: 0 }

const HELP = 'Write it like "in 20 minutes", "tomorrow 9am", "friday 17:30" or "2026-12-25 09:00".'

/** The moment a phrase names, as epoch milliseconds, always after `now`. */
export function parseWhen(text: string, now: number): Parsed<number> {
  const input = text
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/^(at|on) /, "")
  const today = new Date(now)
  const ahead = (value: number): Parsed<number> =>
    value > now ? good(value) : bad(`"${text}" is in the past. It is now ${stamp(now)}.`)
  if (!input) return bad(`Say when. ${HELP}`)

  const relative = /^in (.+)$/.exec(input)
  if (relative) {
    const delay = parseDuration(relative[1])
    return delay ? good(now + delay) : bad(`I could not read "${text}" as a time. ${HELP}`)
  }

  // An instant with an offset means exactly that moment, wherever this Mac is.
  if (/^\d{4}-\d{2}-\d{2}t[\d:.]+(z|[+-]\d{2}:?\d{2})$/.test(input)) {
    const instant = Date.parse(text.trim())
    return Number.isNaN(instant) ? bad(`I could not read "${text}" as a time. ${HELP}`) : ahead(instant)
  }

  const dated = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[t ](?:at )?(.+))?$/.exec(input)
  if (dated) {
    const clock = dated[4]
      ? parseClock(dated[4].replace(/:\d{2}(\.\d+)?$/, (tail) => (dated[4].length > 5 ? "" : tail)))
      : NINE
    if (!clock) return bad(`I could not read the time in "${text}". ${HELP}`)
    return ahead(new Date(Number(dated[1]), Number(dated[2]) - 1, Number(dated[3]), clock.hour, clock.minute).getTime())
  }

  // "25 dec", "dec 25", "25 december 2027 at 9am"
  const named =
    /^(\d{1,2})(?:st|nd|rd|th)? ([a-z]+)(?: (\d{4}))?(?: (?:at )?(.+))?$/.exec(input) ??
    /^([a-z]+) (\d{1,2})(?:st|nd|rd|th)?(?:,? (\d{4}))?(?: (?:at )?(.+))?$/.exec(input)
  if (named) {
    const dayFirst = /^\d/.test(named[1])
    const index = month(dayFirst ? named[2] : named[1])
    if (index >= 0) {
      const day = Number(dayFirst ? named[1] : named[2])
      const clock = named[4] ? parseClock(named[4]) : NINE
      if (!clock) return bad(`I could not read the time in "${text}". ${HELP}`)
      const year = named[3] ? Number(named[3]) : today.getFullYear()
      const value = new Date(year, index, day, clock.hour, clock.minute).getTime()
      // A date without a year that has passed means next year's.
      return named[3] || value > now
        ? ahead(value)
        : good(new Date(year + 1, index, day, clock.hour, clock.minute).getTime())
    }
  }

  const [first, ...rest] = input.split(" ")
  const tail = rest.join(" ").replace(/^at /, "")
  const clockOr = (fallback: Clock) => (tail ? parseClock(tail) : fallback)

  if (first === "today" || first === "tonight" || first === "tomorrow") {
    const clock = clockOr(first === "tonight" ? { hour: 20, minute: 0 } : first === "tomorrow" ? NINE : NAMED.evening)
    if (!clock) return bad(`I could not read the time in "${text}". ${HELP}`)
    // "tonight at 9" means the evening.
    const evening = first === "tonight" && clock.hour < 12 ? { ...clock, hour: clock.hour + 12 } : clock
    return ahead(at(today, first === "tomorrow" ? 1 : 0, evening))
  }

  const dayName = first === "next" || first === "this" ? rest[0] : first
  const dayIndex = dayName ? weekday(dayName) : -1
  if (dayIndex >= 0) {
    const after = (first === "next" || first === "this" ? rest.slice(1) : rest).join(" ").replace(/^at /, "")
    const clock = after ? parseClock(after) : NINE
    if (!clock) return bad(`I could not read the time in "${text}". ${HELP}`)
    const gap = (dayIndex - today.getDay() + 7) % 7
    const same = at(today, gap, clock)
    // The same weekday later today counts; otherwise the next one.
    return good(same > now ? same : at(today, gap + 7, clock))
  }

  const clock = parseClock(input)
  if (clock) {
    const same = at(today, 0, clock)
    return good(same > now ? same : at(today, 1, clock))
  }
  return bad(`I could not read "${text}" as a time. It is now ${stamp(now)}. ${HELP}`)
}

const cronOf = (clock: Clock, days: string) => `${clock.minute} ${clock.hour} * * ${days}`

const REPEAT_HELP = 'Write it like "daily", "weekdays", "weekly", "every 2 hours" or "every monday and thursday".'

/**
 * How often something repeats. `first` is its first time: a repeat that follows the calendar keeps that time of
 * day (and weekday, or day of the month).
 */
export function parseRepeat(text: string, first: number, tz = localZone()): Parsed<Schedule> {
  const input = text.trim().toLowerCase().replace(/\s+/g, " ")
  const start = new Date(first)
  const clock = { hour: start.getHours(), minute: start.getMinutes() }
  const cron = (line: string): Parsed<Schedule> => {
    const parsed = Cron.parse(line, tz)
    if (Result.isFailure(parsed)) return bad(`"${text}" is not a schedule I can read. ${REPEAT_HELP}`)
    return good({ type: "cron", cron: line, tz })
  }
  if (!input || input === "never" || input === "once" || input === "no") return good({ type: "once", at: first })
  if (input === "hourly" || input === "every hour") return good({ type: "every", everyMs: HOUR, from: first })
  if (input === "daily" || input === "every day" || input === "each day") return cron(cronOf(clock, "*"))
  if (/^(every )?(weekday|weekdays|working day|workday)s?$/.test(input)) return cron(cronOf(clock, "1-5"))
  if (/^(every )?weekends?$/.test(input)) return cron(cronOf(clock, "0,6"))
  if (input === "weekly" || input === "every week") return cron(cronOf(clock, String(start.getDay())))
  if (input === "monthly" || input === "every month")
    return cron(`${clock.minute} ${clock.hour} ${start.getDate()} * *`)

  const every = /^every (.+)$/.exec(input)
  if (every) {
    const names = every[1].split(/,| and | /).filter(Boolean)
    const days = names.map(weekday)
    if (days.length > 0 && days.every((day) => day >= 0))
      return cron(cronOf(clock, [...new Set(days)].toSorted((a, b) => a - b).join(",")))
    const interval = parseDuration(/^\d|^(a|an|half) /.test(every[1]) ? every[1] : `1 ${every[1]}`)
    if (!interval) return bad(`"${text}" is not a schedule I can read. ${REPEAT_HELP}`)
    if (interval < MINUTE) return bad("The shortest repeat is one minute.")
    // Whole days keep their time of day through clock changes, so they follow the calendar.
    if (interval % DAY === 0 && interval / DAY === 1) return cron(cronOf(clock, "*"))
    return good({ type: "every", everyMs: interval, from: first })
  }
  if (input.split(" ").length === 5) return cron(input)
  return bad(`"${text}" is not a schedule I can read. ${REPEAT_HELP}`)
}

const cronNext = Option.liftThrowable(Cron.next)

/**
 * The first cron slot strictly after `after`. When clocks fall back, a repeated wall-clock time maps to its first
 * occurrence, which may already be past: step on until one lands after `after`. (As the harness's scheduler does.)
 */
function nextCron(cron: Cron.Cron, after: number, from = after): number | undefined {
  const next = cronNext(cron, new Date(from))
  if (Option.isNone(next)) return undefined
  const value = next.value.getTime()
  return value > after ? value : nextCron(cron, after, value + HOUR)
}

/** The first time strictly after `after`, or nothing when it will not happen again. Missed slots are skipped. */
export function nextDue(schedule: Schedule, after: number): number | undefined {
  if (schedule.type === "once") return schedule.at > after ? schedule.at : undefined
  if (schedule.type === "every") {
    if (schedule.from > after) return schedule.from
    return schedule.from + (Math.floor((after - schedule.from) / schedule.everyMs) + 1) * schedule.everyMs
  }
  const parsed = Cron.parse(schedule.cron, schedule.tz)
  return Result.isFailure(parsed) ? undefined : nextCron(parsed.success, after)
}

const pad = (value: number) => String(value).padStart(2, "0")
const SHORT_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

/** "Thu 24 Dec 2026, 09:00": unambiguous for a model and for a person. */
export function stamp(time: number) {
  const date = new Date(time)
  return `${SHORT_DAYS[date.getDay()]} ${date.getDate()} ${SHORT_MONTHS[date.getMonth()]} ${date.getFullYear()}, ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** "in 20 minutes", "in 3 hours", "in 2 days": how far off a time is, roughly. */
export function distance(time: number, now: number) {
  const gap = Math.max(0, time - now)
  const count = (size: number, name: string) => {
    const value = Math.round(gap / size)
    return `in ${value} ${name}${value === 1 ? "" : "s"}`
  }
  if (gap < 45 * SECOND) return "in under a minute"
  if (gap < 90 * MINUTE) return count(MINUTE, "minute")
  if (gap < 36 * HOUR) return count(HOUR, "hour")
  return count(DAY, "day")
}

const dayList = (field: string) => {
  if (field === "*") return "day"
  if (field === "1-5") return "weekday"
  if (field === "0,6") return "weekend day"
  const days = field.split(",").map(Number)
  if (days.some((day) => !Number.isInteger(day) || day < 0 || day > 6)) return undefined
  return days.map((day) => SHORT_DAYS[day]).join(", ")
}

/** A schedule in words: "Once", "Every 2 hours", "Every weekday at 09:00". */
export function describeSchedule(schedule: Schedule) {
  if (schedule.type === "once") return "Once"
  if (schedule.type === "every") {
    const unit = [
      [7 * DAY, "week"],
      [DAY, "day"],
      [HOUR, "hour"],
      [MINUTE, "minute"],
    ].find(([size]) => schedule.everyMs % (size as number) === 0) as [number, string]
    const count = schedule.everyMs / unit[0]
    return count === 1 ? `Every ${unit[1]}` : `Every ${count} ${unit[1]}s`
  }
  const [minute, hour, date, monthField, days] = schedule.cron.split(" ")
  const plain = /^\d+$/.test(minute) && /^\d+$/.test(hour) && monthField === "*"
  const clock = `${pad(Number(hour))}:${pad(Number(minute))}`
  if (plain && date === "*" && dayList(days)) return `Every ${dayList(days)} at ${clock}`
  if (plain && days === "*" && /^\d+$/.test(date)) return `Every month on day ${date} at ${clock}`
  return `On the schedule ${schedule.cron}`
}
