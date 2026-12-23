import { describe, expect, test } from "bun:test"
import { estimateTokens, MARGIN, pack, promptBudget, replyTokens, splitText, truncateMiddle } from "../src/budget"

describe("estimates", () => {
  test("a token is taken to be 3.5 characters, rounded up", () => {
    expect(estimateTokens("")).toBe(0)
    expect(estimateTokens("abc")).toBe(1)
    expect(estimateTokens("abcd")).toBe(2)
    expect(estimateTokens("x".repeat(350))).toBe(100)
    expect(estimateTokens("x".repeat(351))).toBe(101)
  })

  test("the prompt gets the context minus the reply and the margin", () => {
    expect(MARGIN).toBe(256)
    expect(promptBudget(4096, 1000)).toBe(2840)
  })

  test("the reply size is capped at a third of a small context", () => {
    expect(replyTokens(1200, 8192)).toBe(1200)
    expect(replyTokens(1200, 2048)).toBe(682)
    expect(replyTokens(1200, 100)).toBe(64)
  })
})

describe("truncateMiddle", () => {
  test("leaves a text that fits as it is", () => {
    expect(truncateMiddle("short", 10)).toBe("short")
  })

  test("keeps the head and the tail, and says what is missing", () => {
    const text = `START ${"middle ".repeat(500)}END`
    const cut = truncateMiddle(text, 100)
    expect(estimateTokens(cut)).toBeLessThanOrEqual(100)
    expect(cut.startsWith("START middle")).toBe(true)
    expect(cut.endsWith("middle END")).toBe(true)
    const dropped = /\[\.\.\. (\d+) characters left out here to fit \.\.\.\]/.exec(cut)
    expect(Number(dropped?.[1])).toBe(text.length - (cut.length - (dropped?.[0].length ?? 0) - 2))
  })

  test("never exceeds the budget, down to no room at all", () => {
    const text = "word ".repeat(2000)
    expect([0, 1, 5, 12, 13, 50, 333].map((tokens) => estimateTokens(truncateMiddle(text, tokens)) <= tokens)).toEqual(
      Array.from({ length: 7 }, () => true),
    )
  })
})

describe("splitText", () => {
  test("returns one part for a text that fits and none for an empty one", () => {
    expect(splitText("one two", 10)).toEqual(["one two"])
    expect(splitText("   ", 10)).toEqual([])
  })

  test("splits between paragraphs when it can, and loses nothing", () => {
    const paragraphs = Array.from({ length: 12 }, (_, index) => `Paragraph ${index}. ${"filler ".repeat(30)}`.trim())
    const parts = splitText(paragraphs.join("\n\n"), 150)
    expect(parts.length).toBeGreaterThan(1)
    expect(parts.every((part) => estimateTokens(part) <= 150)).toBe(true)
    expect(parts.every((part) => part.startsWith("Paragraph "))).toBe(true)
    expect(parts.join("\n\n")).toBe(paragraphs.join("\n\n"))
  })

  test("falls back to sentences, then words, then a hard cut", () => {
    const sentences = splitText("One two three. Four five six. Seven eight nine. Ten eleven twelve.", 11)
    expect(sentences).toEqual(["One two three. Four five six.", "Seven eight nine. Ten eleven twelve."])
    const words = splitText("alpha beta gamma delta epsilon zeta eta theta", 5)
    expect(words.every((part) => part.length <= 17)).toBe(true)
    expect(words.join(" ")).toBe("alpha beta gamma delta epsilon zeta eta theta")
    expect(splitText("x".repeat(100), 10)).toEqual(["x".repeat(35), "x".repeat(35), "x".repeat(30)])
  })
})

describe("pack", () => {
  test("fills batches in order without going over", () => {
    const texts = ["a".repeat(30), "b".repeat(30), "c".repeat(30), "d".repeat(30), "e".repeat(30)]
    const batches = pack(texts, 20)
    expect(batches).toEqual([[texts[0], texts[1]], [texts[2], texts[3]], [texts[4]]])
    expect(batches.every((batch) => estimateTokens(batch.join("\n\n")) <= 20)).toBe(true)
  })

  test("gives a text that is too large a batch of its own", () => {
    expect(pack(["small", "x".repeat(500), "small"], 10)).toEqual([["small"], ["x".repeat(500)], ["small"]])
  })
})
