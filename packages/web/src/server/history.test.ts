import { describe, expect, test } from "bun:test"
import { excerpt, type HistoryResult } from "./history"

const result = (snippet: string, type = "text"): HistoryResult => ({
  sessionID: "s1",
  title: "Train arrival time and snacks",
  directory: "/tmp",
  updated: "2026-12-24T00:00:00Z",
  matches: [
    { type: "title", time: "", snippet: "Train arrival time and snacks" },
    { type, time: "", snippet },
  ],
})

describe("excerpt", () => {
  test("drops markdown marks and extra space", () => {
    expect(excerpt(result("…7:25**\n\nIt arrives at **17:25**.\n\n## Snacks\n\n| Snack | Reason |\n|---|---|"))).toBe(
      "…7:25 It arrives at 17:25 . Snacks Snack Reason",
    )
    expect(excerpt(result("Use `snake_case` in C# code"))).toBe("Use snake_case in C# code")
  })

  test("starts a little before the first searched word when it is far in", () => {
    const text = "It arrives at 17:25. Here is a table of good train snacks: Snack Reason Apple and Cheddar Cheese"
    expect(excerpt(result(text), "cheddar")).toBe("…Snack Reason Apple and Cheddar Cheese")
    // Near the start, or not there at all: the excerpt is left as it came.
    expect(excerpt(result(text), "arrives")).toBe(text)
    expect(excerpt(result(text), "zebra")).toBe(text)
  })

  test("a result that matched only by its title has no excerpt", () => {
    expect(excerpt({ ...result("x"), matches: [{ type: "title", time: "", snippet: "Train" }] })).toBeUndefined()
  })
})
