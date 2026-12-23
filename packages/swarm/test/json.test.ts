import { describe, expect, test } from "bun:test"
import { parseReply, validate } from "../src/json"
import type { JsonSchema } from "../src/types"

const BALLOT: JsonSchema = {
  type: "object",
  properties: {
    answer: { type: "string" },
    confidence: { type: "number", minimum: 0, maximum: 1 },
  },
  required: ["answer", "confidence"],
}

const CRITIQUE: JsonSchema = {
  type: "object",
  properties: {
    problems: { type: "array", items: { type: "string" } },
    suggestions: { type: "array", items: { type: "string" } },
  },
  required: ["problems", "suggestions"],
}

describe("parseReply", () => {
  test("a bare list becomes the first list of an object that is all lists", () => {
    expect(parseReply('["too long", "no ending"]', CRITIQUE)).toEqual({
      ok: true,
      data: { problems: ["too long", "no ending"], suggestions: [] },
    })
    // An empty list says nothing, and a list of the wrong things is still wrong.
    expect(parseReply("[]", CRITIQUE).ok).toBe(false)
    expect(parseReply("[1, 2]", CRITIQUE).ok).toBe(false)
    // Only where every required part is a list: a ballot is never guessed from one.
    expect(parseReply('["yes"]', BALLOT).ok).toBe(false)
  })

  test("a reply cut short by the token limit keeps the items that were finished", () => {
    expect(parseReply('{"problems": ["too long, really", "no ending", "the third one was not fin', CRITIQUE)).toEqual({
      ok: true,
      data: { problems: ["too long, really", "no ending"], suggestions: [] },
    })
    expect(parseReply('{"problems": ["a"], "suggestions": ["x", "y', CRITIQUE)).toEqual({
      ok: true,
      data: { problems: ["a"], suggestions: ["x"] },
    })
    expect(parseReply('["a", "b", "c', CRITIQUE)).toEqual({ ok: true, data: { problems: ["a", "b"], suggestions: [] } })
    // Nothing finished before the cut, or a part that is not a list missing: still an error to retry on.
    expect(parseReply('{"problems": ["only half of the fir', CRITIQUE).ok).toBe(false)
    expect(parseReply('{"answer": "yes", "confid', BALLOT)).toEqual({
      ok: false,
      error: "The JSON is cut off or malformed.",
    })
  })

  test("reads plain JSON", () => {
    expect(parseReply('{"answer": "yes", "confidence": 0.5}', BALLOT)).toEqual({
      ok: true,
      data: { answer: "yes", confidence: 0.5 },
    })
  })

  test("reads JSON out of a code fence with prose around it", () => {
    const reply = 'Sure, here you go:\n```json\n{"answer": "yes", "confidence": 1}\n```\nLet me know if that helps!'
    expect(parseReply(reply, BALLOT)).toEqual({ ok: true, data: { answer: "yes", confidence: 1 } })
  })

  test("drops trailing commas but leaves commas inside strings alone", () => {
    const reply = '{"answer": "a, b,}", "confidence": 0.25,\n}'
    expect(parseReply(reply, BALLOT)).toEqual({ ok: true, data: { answer: "a, b,}", confidence: 0.25 } })
    expect(parseReply("[1, 2, 3, ]", { type: "array", items: { type: "integer" } })).toEqual({
      ok: true,
      data: [1, 2, 3],
    })
  })

  test("is not thrown off by brackets and escaped quotes inside strings", () => {
    const reply = '{"answer": "use {braces} and a \\"quote\\" ]", "confidence": 0}'
    expect(parseReply(reply, BALLOT)).toEqual({
      ok: true,
      data: { answer: 'use {braces} and a "quote" ]', confidence: 0 },
    })
  })

  test("skips brackets in the prose before the JSON", () => {
    const reply = 'As source [1] says {roughly}: {"answer": "no", "confidence": 0.9} (see [2])'
    expect(parseReply(reply, BALLOT)).toEqual({ ok: true, data: { answer: "no", confidence: 0.9 } })
  })

  test("unwraps an answer nested one level too deep", () => {
    const reply = '{"result": {"answer": "no", "confidence": 0.4}}'
    expect(parseReply(reply, BALLOT)).toEqual({ ok: true, data: { answer: "no", confidence: 0.4 } })
  })

  test("says what is wrong when the JSON does not fit the schema", () => {
    expect(parseReply('{"answer": 7, "confidence": 2}', BALLOT)).toEqual({
      ok: false,
      error: "answer must be a string. confidence must be at most 1.",
    })
    expect(parseReply('{"answer": "yes"}', BALLOT)).toEqual({ ok: false, error: '"confidence" is missing.' })
  })

  test("says so when there is no JSON, or it never closes", () => {
    expect(parseReply("I would say yes.", BALLOT)).toEqual({ ok: false, error: "There is no JSON in the reply." })
    expect(parseReply('{"answer": "yes", "confid', BALLOT)).toEqual({
      ok: false,
      error: "The JSON is cut off or malformed.",
    })
  })
})

describe("validate", () => {
  test("checks every supported type", () => {
    expect(validate({ type: "object" }, {})).toEqual([])
    expect(validate({ type: "object" }, [])).toEqual(["the reply must be an object."])
    expect(validate({ type: "object" }, null)).toEqual(["the reply must be an object."])
    expect(validate({ type: "array" }, {})).toEqual(["the reply must be a list."])
    expect(validate({ type: "string" }, 1)).toEqual(["the reply must be a string."])
    expect(validate({ type: "number" }, "1")).toEqual(["the reply must be a number."])
    expect(validate({ type: "integer" }, 1.5)).toEqual(["the reply must be a whole number."])
    expect(validate({ type: "integer" }, 2)).toEqual([])
    expect(validate({ type: "boolean" }, "true")).toEqual(["the reply must be true or false."])
    expect(validate({ type: "boolean" }, false)).toEqual([])
  })

  test("checks required properties and leaves optional ones alone", () => {
    const schema: JsonSchema = {
      type: "object",
      properties: { name: { type: "string" }, age: { type: "integer" } },
      required: ["name"],
    }
    expect(validate(schema, { name: "Ada" })).toEqual([])
    expect(validate(schema, { name: "Ada", extra: true })).toEqual([])
    expect(validate(schema, { age: "old" })).toEqual(['"name" is missing.', "age must be a whole number."])
  })

  test("checks enums, bounds and list sizes", () => {
    expect(validate({ enum: ["red", "green"] }, "blue")).toEqual(['the reply must be one of "red", "green".'])
    expect(validate({ enum: ["red", "green"] }, "green")).toEqual([])
    expect(validate({ type: "number", minimum: 0, maximum: 1 }, -0.1)).toEqual(["the reply must be at least 0."])
    expect(validate({ type: "number", minimum: 0, maximum: 1 }, 1)).toEqual([])
    expect(validate({ type: "array", minItems: 2 }, [1])).toEqual(["the reply needs at least 2 items."])
    expect(validate({ type: "array", maxItems: 1 }, [1, 2])).toEqual(["the reply may have at most 1 items."])
  })

  test("names the place of a problem deep inside", () => {
    const schema: JsonSchema = {
      type: "object",
      properties: {
        groups: {
          type: "array",
          items: {
            type: "object",
            properties: { voters: { type: "array", items: { type: "integer" } } },
            required: ["voters"],
          },
        },
      },
    }
    expect(validate(schema, { groups: [{ voters: [1] }, { voters: [1, "two"] }, {}] })).toEqual([
      "groups[1].voters[1] must be a whole number.",
      '"groups[2].voters" is missing.',
    ])
  })
})
