import { describe, expect, test } from "bun:test"
import { duration, pace, shortDay } from "./figures"

describe("usage figures", () => {
  test("time is said coarsely", () => {
    expect(duration(4_200)).toBe("4 s")
    expect(duration(12 * 60_000)).toBe("12 min")
    expect(duration(3 * 3_600_000 + 10 * 60_000)).toBe("3 h 10 min")
  })

  test("pace is tokens written per second of model time, and absent when there is too little to go on", () => {
    const row = { requests: 1, failed: 0, promptTokens: 500, completionTokens: 300, busyMs: 10_000 }
    expect(pace(row)).toBe("30 tok/s")
    expect(pace({ ...row, completionTokens: 25 })).toBe("2.5 tok/s")
    expect(pace({ ...row, busyMs: 200 })).toBeUndefined()
    expect(pace({ ...row, completionTokens: 0 })).toBeUndefined()
  })

  test("a day is shown short", () => {
    expect(shortDay("2026-12-24")).toMatch(/24/)
    expect(shortDay("2026-12-24")).toMatch(/Dec/)
  })
})
