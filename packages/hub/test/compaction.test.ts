import { describe, expect, test } from "bun:test"
import { createCompactionGuard } from "../src/compaction"

describe("the guard against endless summarising", () => {
  const turn = (sessionID: string) => ({ kind: "primary", sessionID })
  const summary = (sessionID: string) => ({ kind: "compaction", sessionID })

  test("a long conversation that gets several turns out of each summary is never stopped", () => {
    const guard = createCompactionGuard()
    const stopped = Array.from({ length: 10 }, () => {
      Array.from({ length: 4 }, () => guard.looping(turn("a")))
      return guard.looping(summary("a"))
    })
    expect(stopped.every((value) => !value)).toBe(true)
  })

  test("the third summary in a row with one turn or none between is turned away", () => {
    const guard = createCompactionGuard()
    // A first message too large for the context: one turn, then summaries with a single turn between.
    guard.looping(turn("a"))
    expect(guard.looping(summary("a"))).toBe(false)
    guard.looping({ kind: "title", sessionID: "a" })
    guard.looping(turn("a"))
    expect(guard.looping(summary("a"))).toBe(false)
    guard.looping(turn("a"))
    expect(guard.looping(summary("a"))).toBe(true)
    // It stays stopped while nothing changes, and recovers once real turns fit again.
    expect(guard.looping(summary("a"))).toBe(true)
    guard.looping(turn("a"))
    guard.looping(turn("a"))
    expect(guard.looping(summary("a"))).toBe(false)
  })

  test("conversations are counted apart, and requests with no conversation are let through", () => {
    const guard = createCompactionGuard(2)
    expect(guard.looping(summary("a"))).toBe(false)
    expect(guard.looping(summary("b"))).toBe(false)
    expect(guard.looping({ kind: "compaction" })).toBe(false)
    expect(guard.looping(summary("a"))).toBe(true)
    expect(guard.looping(summary("b"))).toBe(true)
  })

  test("only the most recent conversations are remembered", () => {
    const guard = createCompactionGuard(2, 3)
    guard.looping(summary("old"))
    ;["b", "c", "d"].forEach((id) => guard.looping(summary(id)))
    // "old" was forgotten, so its count starts again.
    expect(guard.looping(summary("old"))).toBe(false)
    expect(guard.looping(summary("d"))).toBe(true)
  })
})
