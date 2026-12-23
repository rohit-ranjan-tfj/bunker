import { describe, expect, test } from "bun:test"
import {
  ANGLES,
  criticSystem,
  drafterSystem,
  LENSES,
  mapSystem,
  NOTHING_RELEVANT,
  PERSPECTIVES,
  planJudgeSystem,
  plannerSystem,
  reduceSystem,
  retryUser,
  reviserSystem,
  synthesizerSystem,
  TEMPERATURES,
  voteJudgeSystem,
  voterSystem,
  workerSystem,
} from "../src/prompts"

const words = (text: string) => text.split(/\s+/).filter(Boolean).length

describe("prompts", () => {
  test("every system prompt stays short enough for a small model to follow", () => {
    const prompts = [
      ...PERSPECTIVES.flatMap((perspective) => [voterSystem(perspective, true), voterSystem(perspective, false)]),
      voteJudgeSystem,
      mapSystem,
      reduceSystem(true),
      reduceSystem(false),
      drafterSystem,
      ...LENSES.map(criticSystem),
      reviserSystem,
      plannerSystem(8, true),
      plannerSystem(8, false),
      workerSystem(true),
      workerSystem(false),
      synthesizerSystem(true),
      synthesizerSystem(false),
      planJudgeSystem,
    ]
    expect(prompts.filter((prompt) => words(prompt) > 120)).toEqual([])
    expect(prompts.every((prompt) => prompt.trim() === prompt && !prompt.includes("\n\n"))).toBe(true)
  })

  test("prompts that want JSON show the shape and ask for nothing else", () => {
    const structured = [
      voterSystem(PERSPECTIVES[0], true),
      voteJudgeSystem,
      criticSystem(LENSES[0]),
      plannerSystem(4, false),
    ]
    expect(structured.every((prompt) => prompt.includes("Reply with only JSON in this shape:\n{"))).toBe(true)
  })

  test("the lists that make agents differ have no repeats", () => {
    expect(new Set(PERSPECTIVES).size).toBe(PERSPECTIVES.length)
    expect(new Set(TEMPERATURES).size).toBe(TEMPERATURES.length)
    expect(new Set(LENSES.map((lens) => lens.name)).size).toBe(LENSES.length)
    expect(new Set(ANGLES.map((angle) => angle.name)).size).toBe(ANGLES.length)
    expect(LENSES.slice(0, 5).map((lens) => lens.name)).toEqual([
      "correctness",
      "clarity",
      "completeness",
      "brevity",
      "audience",
    ])
    expect(TEMPERATURES.every((temperature) => temperature > 0 && temperature < 1)).toBe(true)
  })

  test("the retry names the problem and asks for only the JSON", () => {
    expect(retryUser('"reason" is missing.')).toBe(
      'Your reply was not valid: "reason" is missing. Reply with only the JSON.',
    )
  })

  test("recognises a mapper that found nothing, however it punctuates it", () => {
    expect(
      ["Nothing relevant.", "nothing relevant", ' "Nothing relevant." ', "**Nothing relevant.**"].map((text) =>
        NOTHING_RELEVANT.test(text),
      ),
    ).toEqual([true, true, true, true])
    expect(NOTHING_RELEVANT.test("Nothing relevant to pricing, but the text names two suppliers.")).toBe(false)
  })
})
