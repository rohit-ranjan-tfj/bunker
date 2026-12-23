import { describe, expect, test } from "bun:test"
import { laterChoices, queuedNote, whenText } from "./later"

describe("send later", () => {
  test("in the evening, overnight is one in the morning of the next day", () => {
    const now = new Date(2026, 11, 24, 22, 40)
    const [soon, night, morning] = laterChoices(now)
    expect(soon.label).toBe("In an hour, at 23:40")
    expect(whenText(soon.at)).toBe("2026-12-24 23:40")
    expect(whenText(night.at)).toBe("2026-12-25 01:00")
    expect(morning.label).toBe("Tomorrow morning, at 9:00")
    expect(whenText(morning.at)).toBe("2026-12-25 09:00")
  })

  test("just after midnight, overnight is still tonight", () => {
    const now = new Date(2026, 11, 25, 0, 20)
    const [, night, morning] = laterChoices(now)
    expect(whenText(night.at)).toBe("2026-12-25 01:00")
    expect(morning.label).toBe("This morning, at 9:00")
  })

  test("after one in the morning, overnight is the next night", () => {
    const now = new Date(2026, 11, 25, 2, 30)
    expect(whenText(laterChoices(now)[1].at)).toBe("2026-12-26 01:00")
  })

  test("the end of a month and a year roll over", () => {
    const now = new Date(2026, 11, 31, 23, 30)
    const [soon, night] = laterChoices(now)
    expect(whenText(soon.at)).toBe("2027-01-01 00:30")
    expect(whenText(night.at)).toBe("2027-01-01 01:00")
  })

  test("the note says when, and that Bunker must be running", () => {
    const now = new Date(2026, 11, 24, 22, 40)
    expect(queuedNote(new Date(2026, 11, 24, 23, 40), now)).toStartWith("Queued for 23:40 today.")
    expect(queuedNote(new Date(2026, 11, 25, 1, 0), now)).toStartWith("Queued for 1:00 tomorrow.")
    expect(queuedNote(new Date(2026, 11, 25, 1, 0), now)).toContain("Inbox")
  })
})
