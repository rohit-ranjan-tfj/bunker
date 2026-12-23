import { expect, test } from "bun:test"
import { chunkText } from "../src/chunk"

test("a short document is one passage with its line numbers", () => {
  const chunks = chunkText("# Title\n\nFirst paragraph.\n\nSecond paragraph.")
  expect(chunks).toHaveLength(1)
  expect(chunks[0]).toMatchObject({ start: 1, end: 5, heading: "Title" })
})

test("a new section starts a new passage and carries its heading", () => {
  const body = (word: string) =>
    Array.from({ length: 12 }, (_, n) => `${word} sentence number ${n} goes here.`).join(" ")
  const chunks = chunkText(`# Boats\n\n${body("boat")}\n\n# Trains\n\n${body("train")}`, { target: 600 })
  expect(chunks.length).toBeGreaterThanOrEqual(2)
  expect(chunks[0].heading).toBe("Boats")
  expect(chunks.at(-1)?.heading).toBe("Trains")
  expect(chunks.at(-1)?.text).toContain("train sentence")
})

test("no passage is longer than the limit, and no text is lost", () => {
  const lines = Array.from({ length: 400 }, (_, n) => `line ${n} of a long list with some words on it`)
  const chunks = chunkText(lines.join("\n"), { target: 500, max: 700 })
  expect(chunks.every((chunk) => chunk.text.length <= 700)).toBe(true)
  expect(
    chunks
      .map((chunk) => chunk.text)
      .join("\n")
      .split("\n"),
  ).toHaveLength(400)
  expect(chunks[0].start).toBe(1)
  expect(chunks.at(-1)?.end).toBe(400)
  // Passages follow one another without a gap.
  chunks.slice(1).forEach((chunk, index) => expect(chunk.start).toBe(chunks[index].end + 1))
})

test("one very long line is cut at sentence ends", () => {
  const line = Array.from({ length: 80 }, (_, n) => `Sentence ${n} is here.`).join(" ")
  const chunks = chunkText(line, { target: 300, max: 400 })
  expect(chunks.length).toBeGreaterThan(3)
  expect(chunks.every((chunk) => chunk.text.length <= 400)).toBe(true)
  expect(chunks.every((chunk) => chunk.text.endsWith("."))).toBe(true)
})

test("a code block is kept together, blank lines and all", () => {
  const text = "Intro.\n\n```js\nconst a = 1\n\nconst b = 2\n```\n\nOutro."
  const chunks = chunkText(text)
  expect(chunks[0].text).toContain("const a = 1\n\nconst b = 2")
})

test("an empty document gives nothing", () => {
  expect(chunkText("\n\n  \n")).toEqual([])
})
