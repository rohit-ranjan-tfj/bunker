// Reading JSON out of a small model's reply.
//
// Small models wrap JSON in code fences, add a sentence before or after it, leave trailing commas, or nest the
// answer one level too deep. All of that is repaired here without another call. A reply that still does not
// fit the schema comes back as a short error the model can act on in a retry.

import type { Json, JsonSchema } from "./types"

export type Parsed = { ok: true; data: Json } | { ok: false; error: string }

/** How many `{` and `[` in a reply are tried as the start of the JSON. */
const STARTS = 12

/**
 * Finds the JSON in `text` that satisfies `schema`. Every `{` or `[` is a candidate start, outermost first, so
 * prose around the JSON, a stray bracket before it, and an answer wrapped in an extra object are all handled.
 */
export function parseReply(text: string, schema: JsonSchema): Parsed {
  const bare = text.replace(/```[\w-]*/g, "")
  const starts = [...bare.matchAll(/[{[]/g)].slice(0, STARTS).map((match) => match.index)
  if (starts.length === 0) return { ok: false, error: "There is no JSON in the reply." }
  const candidates = starts.flatMap((start) => {
    const value = parse(balanced(bare, start))
    return value === undefined ? [] : [{ value, errors: validate(schema, value) }]
  })
  const valid = candidates.find((candidate) => candidate.errors.length === 0)
  if (valid) return { ok: true, data: valid.value }
  if (candidates.length === 0) return { ok: false, error: "The JSON is cut off or malformed." }
  return { ok: false, error: candidates[0].errors.slice(0, 3).join(" ") }
}

/** Everything `value` does wrong against `schema`, one sentence each. Empty means it is valid. */
export function validate(schema: JsonSchema, value: unknown, path = ""): string[] {
  const where = path || "the reply"
  if (schema.enum && !schema.enum.some((option) => option === value))
    return [`${where} must be one of ${schema.enum.map((option) => JSON.stringify(option)).join(", ")}.`]
  if (schema.type && !matches(schema.type, value)) return [`${where} must be ${NAMES[schema.type]}.`]
  if (Array.isArray(value))
    return [
      ...(schema.minItems !== undefined && value.length < schema.minItems
        ? [`${where} needs at least ${schema.minItems} items.`]
        : []),
      ...(schema.maxItems !== undefined && value.length > schema.maxItems
        ? [`${where} may have at most ${schema.maxItems} items.`]
        : []),
      ...value.flatMap((item, index) => (schema.items ? validate(schema.items, item, `${path}[${index}]`) : [])),
    ]
  if (typeof value === "number")
    return [
      ...(schema.minimum !== undefined && value < schema.minimum
        ? [`${where} must be at least ${schema.minimum}.`]
        : []),
      ...(schema.maximum !== undefined && value > schema.maximum
        ? [`${where} must be at most ${schema.maximum}.`]
        : []),
    ]
  if (!isRecord(value)) return []
  const key = (name: string) => (path ? `${path}.${name}` : name)
  return [
    ...(schema.required ?? []).filter((name) => value[name] === undefined).map((name) => `"${key(name)}" is missing.`),
    ...Object.entries(schema.properties ?? {}).flatMap(([name, property]) =>
      value[name] === undefined ? [] : validate(property, value[name], key(name)),
    ),
  ]
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const NAMES: Record<NonNullable<JsonSchema["type"]>, string> = {
  object: "an object",
  array: "a list",
  string: "a string",
  number: "a number",
  integer: "a whole number",
  boolean: "true or false",
}

function matches(type: NonNullable<JsonSchema["type"]>, value: unknown) {
  if (type === "object") return isRecord(value)
  if (type === "array") return Array.isArray(value)
  if (type === "integer") return Number.isInteger(value)
  if (type === "number") return typeof value === "number" && Number.isFinite(value)
  return typeof value === type
}

/** The text from the bracket at `start` to the bracket that closes it, or undefined when it never closes. */
function balanced(text: string, start: number) {
  const state = { depth: 0, quoted: false, escaped: false }
  for (let index = start; index < text.length; index++) {
    const char = text[index]
    if (state.escaped) {
      state.escaped = false
      continue
    }
    if (state.quoted) {
      state.escaped = char === "\\"
      state.quoted = char !== '"'
      continue
    }
    if (char === '"') state.quoted = true
    if (char === "{" || char === "[") state.depth += 1
    if (char === "}" || char === "]") state.depth -= 1
    if (state.depth === 0) return text.slice(start, index + 1)
  }
  return undefined
}

function parse(text: string | undefined): Json | undefined {
  if (text === undefined) return undefined
  // Commas before a closing bracket are dropped; the first alternative keeps commas inside strings as they are.
  const repaired = text.replace(/("(?:[^"\\]|\\.)*")|,(?=\s*[}\]])/g, (_, quoted: string | undefined) => quoted ?? "")
  // JSON.parse has no non-throwing form, so this is the one place that needs a try.
  try {
    return JSON.parse(repaired)
  } catch {
    return undefined
  }
}
