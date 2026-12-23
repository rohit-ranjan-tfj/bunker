import { describe, expect, test } from "bun:test"
import { encodeWav, isRecording, speakable, speechChunks } from "./speech"

describe("speakable", () => {
  test("marks are dropped and every line ends so the voice pauses", () => {
    const text = speakable(
      "## Boiler\n\nSet it to **1.5 bar** when `cold` [1].\n\n- Check the *gauge*\n- Open the [filling loop](https://example.org/loop)\n\n1. Wait\n2. Close it!",
    )
    expect(text).toBe(
      "Boiler.\nSet it to 1.5 bar when cold.\nCheck the gauge.\nOpen the filling loop.\nWait.\nClose it!",
    )
  })

  test("code blocks are left out and bare addresses are named, not spelled", () => {
    const text = speakable("Run this:\n\n```sh\nrm -rf build\n```\n\nThen see https://example.org/a/b?c=1 for more.")
    expect(text).toBe("Run this:\nThen see a link for more.")
  })

  test("a table is read across, without its ruler", () => {
    expect(speakable("| Model | Speed |\n|---|---:|\n| Small | 47 |")).toBe("Model, Speed.\nSmall, 47.")
  })

  test("snake_case words and sums keep their marks", () => {
    expect(speakable("Use max_tokens_per_turn, and 2 * 3 * 4 is 24.")).toBe(
      "Use max_tokens_per_turn, and 2 * 3 * 4 is 24.",
    )
  })
})

describe("speechChunks", () => {
  test("the first piece is short and the rest are grouped", () => {
    const sentences = Array.from({ length: 12 }, (_, n) => `This is sentence number ${n + 1} of the answer.`)
    const chunks = speechChunks(sentences.join(" "), 200, 80)
    expect(chunks[0].length).toBeLessThanOrEqual(80)
    expect(chunks.slice(1).every((chunk) => chunk.length <= 200)).toBe(true)
    expect(chunks.join(" ")).toBe(sentences.join(" "))
    expect(chunks.length).toBeLessThan(12)
  })

  test("one endless sentence is cut at commas", () => {
    const sentence = `${Array.from({ length: 40 }, (_, n) => `item ${n}`).join(", ")}.`
    const chunks = speechChunks(sentence, 120, 60)
    expect(chunks.every((chunk) => chunk.length <= 120)).toBe(true)
    expect(chunks.length).toBeGreaterThan(2)
    expect(chunks[0].endsWith(",")).toBe(true)
  })

  test("nothing in, nothing out", () => {
    expect(speechChunks("  \n ")).toEqual([])
  })
})

test("a WAV file has the right header and samples", () => {
  const bytes = encodeWav(Float32Array.from([0, 1, -1, 2]), 16000)
  const view = new DataView(bytes.buffer)
  expect(new TextDecoder().decode(bytes.slice(0, 4))).toBe("RIFF")
  expect(new TextDecoder().decode(bytes.slice(8, 16))).toBe("WAVEfmt ")
  expect(view.getUint32(24, true)).toBe(16000)
  expect(view.getUint16(22, true)).toBe(1)
  expect(view.getUint32(40, true)).toBe(8)
  expect([44, 46, 48, 50].map((at) => view.getInt16(at, true))).toEqual([0, 32767, -32768, 32767])
})

test("recordings are told from other files", () => {
  expect(isRecording({ name: "memo.m4a", type: "" })).toBe(true)
  expect(isRecording({ name: "x", type: "audio/webm" })).toBe(true)
  expect(isRecording({ name: "voice note.opus", type: "" })).toBe(true)
  expect(isRecording({ name: "notes.md", type: "text/markdown" })).toBe(false)
})
