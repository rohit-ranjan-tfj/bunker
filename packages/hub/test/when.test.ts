import { describe, expect, test } from "bun:test"
import { describeSchedule, distance, nextDue, parseDuration, parseRepeat, parseWhen, stamp } from "../src/when"

// Thursday 24 December 2026, 08:00, on this machine's clock.
const now = new Date(2026, 11, 24, 8, 0).getTime()
const local = (year: number, month: number, day: number, hour = 0, minute = 0) =>
  new Date(year, month - 1, day, hour, minute).getTime()

const when = (text: string) => {
  const parsed = parseWhen(text, now)
  if (!parsed.ok) throw new Error(parsed.error)
  return parsed.value
}

describe("durations", () => {
  test("numbers, words and short units", () => {
    expect(parseDuration("10 minutes")).toBe(600_000)
    expect(parseDuration("2h")).toBe(7_200_000)
    expect(parseDuration("an hour")).toBe(3_600_000)
    expect(parseDuration("half an hour")).toBe(1_800_000)
    expect(parseDuration("1 hour 30 minutes")).toBe(5_400_000)
    expect(parseDuration("1 hour and 30 mins")).toBe(5_400_000)
    expect(parseDuration("two days")).toBe(172_800_000)
    expect(parseDuration("90s")).toBe(90_000)
  })

  test("nonsense is refused", () => {
    expect(parseDuration("soon")).toBeUndefined()
    expect(parseDuration("10")).toBeUndefined()
    expect(parseDuration("0 minutes")).toBeUndefined()
    expect(parseDuration("")).toBeUndefined()
  })
})

describe("when", () => {
  test("relative times", () => {
    expect(when("in 20 minutes")).toBe(now + 20 * 60_000)
    expect(when("In 2 hours")).toBe(now + 2 * 3_600_000)
    expect(when("in an hour")).toBe(now + 3_600_000)
  })

  test("a time of day means today if it is still ahead, else tomorrow", () => {
    expect(when("17:30")).toBe(local(2026, 12, 24, 17, 30))
    expect(when("at 5pm")).toBe(local(2026, 12, 24, 17))
    expect(when("7am")).toBe(local(2026, 12, 25, 7))
    expect(when("noon")).toBe(local(2026, 12, 24, 12))
  })

  test("today, tonight and tomorrow", () => {
    expect(when("tomorrow")).toBe(local(2026, 12, 25, 9))
    expect(when("tomorrow 9am")).toBe(local(2026, 12, 25, 9))
    expect(when("tomorrow at 14:15")).toBe(local(2026, 12, 25, 14, 15))
    expect(when("today at 6 pm")).toBe(local(2026, 12, 24, 18))
    expect(when("tonight")).toBe(local(2026, 12, 24, 20))
    expect(when("tonight at 9")).toBe(local(2026, 12, 24, 21))
    expect(when("tomorrow morning")).toBe(local(2026, 12, 25, 9))
  })

  test("weekdays are the next such day", () => {
    expect(when("friday 17:30")).toBe(local(2026, 12, 25, 17, 30))
    expect(when("monday")).toBe(local(2026, 12, 28, 9))
    expect(when("next tue at 8am")).toBe(local(2026, 12, 29, 8))
    // Thursday is today: later today counts, an hour already gone means next week.
    expect(when("thursday 10:00")).toBe(local(2026, 12, 24, 10))
    expect(when("thursday 7am")).toBe(local(2026, 12, 31, 7))
  })

  test("dates", () => {
    expect(when("2026-12-25 09:00")).toBe(local(2026, 12, 25, 9))
    expect(when("2026-12-25T09:00")).toBe(local(2026, 12, 25, 9))
    expect(when("2026-12-25T09:00:00")).toBe(local(2026, 12, 25, 9))
    expect(when("2026-12-31")).toBe(local(2026, 12, 31, 9))
    expect(when("25 dec at 10am")).toBe(local(2026, 12, 25, 10))
    expect(when("December 25 10:30")).toBe(local(2026, 12, 25, 10, 30))
    expect(when("1 jan")).toBe(local(2027, 1, 1, 9))
    expect(when("on 3rd March 2027 at noon")).toBe(local(2027, 3, 3, 12))
  })

  test("an instant with an offset is that moment", () => {
    expect(when("2027-01-01T00:00:00Z")).toBe(Date.UTC(2027, 0, 1))
  })

  test("the past and nonsense are refused with the current time and examples", () => {
    const past = parseWhen("2026-12-01 09:00", now)
    expect(past.ok).toBe(false)
    expect(past.ok ? "" : past.error).toContain("in the past")
    const nonsense = parseWhen("when the cows come home", now)
    expect(nonsense.ok ? "" : nonsense.error).toContain("Thu 24 Dec 2026, 08:00")
    expect(nonsense.ok ? "" : nonsense.error).toContain("tomorrow 9am")
    expect(parseWhen("", now).ok).toBe(false)
    expect(parseWhen("25:00", now).ok).toBe(false)
  })
})

describe("repeats", () => {
  const first = local(2026, 12, 25, 9, 30) // a Friday
  const repeat = (text: string) => {
    const parsed = parseRepeat(text, first, "UTC")
    if (!parsed.ok) throw new Error(parsed.error)
    return parsed.value
  }

  test("calendar repeats keep the first run's time of day", () => {
    expect(repeat("daily")).toEqual({ type: "cron", cron: "30 9 * * *", tz: "UTC" })
    expect(repeat("weekdays")).toEqual({ type: "cron", cron: "30 9 * * 1-5", tz: "UTC" })
    expect(repeat("every weekday")).toEqual({ type: "cron", cron: "30 9 * * 1-5", tz: "UTC" })
    expect(repeat("weekly")).toEqual({ type: "cron", cron: "30 9 * * 5", tz: "UTC" })
    expect(repeat("monthly")).toEqual({ type: "cron", cron: "30 9 25 * *", tz: "UTC" })
    expect(repeat("every monday and thursday")).toEqual({ type: "cron", cron: "30 9 * * 1,4", tz: "UTC" })
    expect(repeat("every day")).toEqual({ type: "cron", cron: "30 9 * * *", tz: "UTC" })
    expect(repeat("every 1 day")).toEqual({ type: "cron", cron: "30 9 * * *", tz: "UTC" })
  })

  test("clock repeats are intervals from the first run", () => {
    expect(repeat("hourly")).toEqual({ type: "every", everyMs: 3_600_000, from: first })
    expect(repeat("every 2 hours")).toEqual({ type: "every", everyMs: 7_200_000, from: first })
    expect(repeat("every 15 minutes")).toEqual({ type: "every", everyMs: 900_000, from: first })
    expect(repeat("every 3 days")).toEqual({ type: "every", everyMs: 259_200_000, from: first })
    expect(repeat("every week")).toEqual({ type: "cron", cron: "30 9 * * 5", tz: "UTC" })
  })

  test("nothing, a cron line, and nonsense", () => {
    expect(repeat("")).toEqual({ type: "once", at: first })
    expect(repeat("never")).toEqual({ type: "once", at: first })
    expect(repeat("0 8 * * 1-5")).toEqual({ type: "cron", cron: "0 8 * * 1-5", tz: "UTC" })
    expect(parseRepeat("every so often", first).ok).toBe(false)
    expect(parseRepeat("every 10 seconds", first).ok).toBe(false)
    expect(parseRepeat("99 99 * * *", first).ok).toBe(false)
  })
})

describe("next due", () => {
  test("once happens once", () => {
    expect(nextDue({ type: "once", at: now + 1000 }, now)).toBe(now + 1000)
    expect(nextDue({ type: "once", at: now }, now)).toBeUndefined()
  })

  test("an interval skips missed slots and keeps its phase", () => {
    const schedule = { type: "every" as const, everyMs: 600_000, from: now }
    expect(nextDue(schedule, now - 1)).toBe(now)
    expect(nextDue(schedule, now)).toBe(now + 600_000)
    expect(nextDue(schedule, now + 25 * 60_000)).toBe(now + 30 * 60_000)
  })

  test("a cron line gives the next slot in its zone", () => {
    const schedule = { type: "cron" as const, cron: "0 9 * * 1-5", tz: "UTC" }
    // Thursday 24 Dec 2026 12:00 UTC: the next weekday 09:00 is Friday.
    expect(nextDue(schedule, Date.UTC(2026, 11, 24, 12))).toBe(Date.UTC(2026, 11, 25, 9))
    // Friday after 09:00: Monday.
    expect(nextDue(schedule, Date.UTC(2026, 11, 25, 9))).toBe(Date.UTC(2026, 11, 28, 9))
  })
})

describe("words", () => {
  test("a stamp names the weekday, date and time", () => {
    expect(stamp(now)).toBe("Thu 24 Dec 2026, 08:00")
  })

  test("distance is rough and readable", () => {
    expect(distance(now + 20_000, now)).toBe("in under a minute")
    expect(distance(now + 20 * 60_000, now)).toBe("in 20 minutes")
    expect(distance(now + 60_000, now)).toBe("in 1 minute")
    expect(distance(now + 3 * 3_600_000, now)).toBe("in 3 hours")
    expect(distance(now + 3 * 86_400_000, now)).toBe("in 3 days")
  })

  test("schedules in words", () => {
    expect(describeSchedule({ type: "once", at: now })).toBe("Once")
    expect(describeSchedule({ type: "every", everyMs: 7_200_000, from: now })).toBe("Every 2 hours")
    expect(describeSchedule({ type: "every", everyMs: 3_600_000, from: now })).toBe("Every hour")
    expect(describeSchedule({ type: "cron", cron: "30 9 * * *", tz: "UTC" })).toBe("Every day at 09:30")
    expect(describeSchedule({ type: "cron", cron: "0 9 * * 1-5", tz: "UTC" })).toBe("Every weekday at 09:00")
    expect(describeSchedule({ type: "cron", cron: "0 9 * * 1,4", tz: "UTC" })).toBe("Every Mon, Thu at 09:00")
    expect(describeSchedule({ type: "cron", cron: "30 9 25 * *", tz: "UTC" })).toBe("Every month on day 25 at 09:30")
    expect(describeSchedule({ type: "cron", cron: "*/5 * * * *", tz: "UTC" })).toBe("On the schedule */5 * * * *")
  })
})
