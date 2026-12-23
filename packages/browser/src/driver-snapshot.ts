// The snapshot driver's side of the conversation: what a text model is told, and how its reply is read.
//
// It is written for models of 4 to 9 billion parameters. They follow a few plain instructions well and a long list
// badly, so the prompt is short and literal, shows each action as the exact JSON to produce, and asks for one
// action per reply. The reply is parsed forgivingly, because such models wrap JSON in code fences or add a sentence.

import { json } from "./model"
import type { Message, Parsed, StepAction } from "./model"
import type { ActionResult } from "./types"

const SYSTEM = `You control a web browser to do the user's task. You see the page as lines of text. A line that starts with a ref such as [e12] is something you can use.

Reply with ONE JSON object and nothing else:
{"thought": "a few words on why", "action": "...", ...}

Actions:
{"action":"click","ref":"e12"} click a link, button or box
{"action":"type","ref":"e12","text":"hello"} put text in a field. Add "submit":true to press Enter after it
{"action":"press","key":"Enter"} press a key
{"action":"scroll","direction":"down"} show more of the page: "down" or "up"
{"action":"navigate","url":"https://example.org"} open an address
{"action":"back"} go to the previous page
{"action":"wait"} wait for the page to change
{"action":"read"} get the full text of the page
{"action":"done","answer":"the result"} the task is finished
{"action":"ask_user","text":"your question"} you need the user

Rules:
- Use only refs from the current page.
- Never type a password, a code or a card number. Use ask_user.
- When the page shows what the task asks for, use done and put it in answer.`

const ACTIONS = ["click", "type", "press", "scroll", "navigate", "back", "wait", "read", "done", "ask_user"] as const

/** For engines that can hold the reply to a schema. */
const SCHEMA = {
  type: "object",
  properties: {
    thought: { type: "string" },
    action: { type: "string", enum: ACTIONS },
    ref: { type: "string" },
    text: { type: "string" },
    submit: { type: "boolean" },
    url: { type: "string" },
    key: { type: "string" },
    direction: { type: "string", enum: ["up", "down"] },
    answer: { type: "string" },
  },
  required: ["thought", "action"],
}

const MAX_TOKENS = 400
/** Low, so the model does the obvious thing, but not zero: a retry should not repeat the same mistake. */
const TEMPERATURE = 0.2
/** How many earlier steps the model is shown. */
const HISTORY = 5

export type Past = { readonly action: StepAction; readonly result: Pick<ActionResult, "message"> }

function request(input: {
  goal: string
  url: string
  title: string
  /** The snapshot text. */
  page: string
  /** Every step so far; the last few are shown. */
  history: readonly Past[]
  /** The page text a `read` action asked for in the step before. */
  reading?: string
}): Message[] {
  const first = Math.max(input.history.length - HISTORY, 0)
  const earlier = input.history
    .slice(first)
    .map((past, index) => `${first + index + 1}. ${JSON.stringify(past.action)} -> ${past.result.message}`)
  const user = [
    `Task: ${input.goal}`,
    earlier.length ? `Your earlier steps:\n${earlier.join("\n")}` : "Your earlier steps: none yet",
    `Current page: ${input.title || "(no title)"}\nAddress: ${input.url}`,
    input.page || "(the page is empty)",
    input.reading === undefined ? undefined : `Full text of the page:\n${input.reading}`,
    "Your next action, as one JSON object:",
  ]
  return [
    { role: "system", content: SYSTEM },
    { role: "user", content: user.filter((part) => part !== undefined).join("\n\n") },
  ]
}

/** The follow-up after a reply that could not be used. Asked once. */
function retry(messages: readonly Message[], reply: string, error: string): Message[] {
  return [
    ...messages,
    { role: "assistant", content: reply },
    {
      role: "user",
      content: `That reply could not be used: ${error} Reply with ONE JSON object and nothing else, for example {"thought":"open the first result","action":"click","ref":"e3"}`,
    },
  ]
}

function parse(reply: string): Parsed {
  const text = reply.replace(/<think>[\s\S]*?<\/think>/g, "")
  const found = objects(text)
    .map(json)
    .find((value): value is Record<string, unknown> => typeof value === "object" && value !== null && "action" in value)
  if (!found) return { ok: false, thought: "", error: 'It has no JSON object with an "action".' }
  const thought = typeof found.thought === "string" ? found.thought : ""
  const fail = (error: string): Parsed => ({ ok: false, thought, error })
  const name = String(found.action).trim().toLowerCase()
  const action = ACTIONS.find((known) => known === name)
  if (!action) return fail(`"${name}" is not an action. The actions are: ${ACTIONS.join(", ")}.`)
  const string = (key: string) => {
    const value = found[key]
    return typeof value === "string" && value.trim() ? value.trim() : undefined
  }
  // Models copy the ref with its brackets, or give its number alone.
  const ref = typeof found.ref === "number" ? `e${found.ref}` : string("ref")?.replace(/^\[|\]$/g, "")
  if (action === "click") return ref ? { ok: true, thought, action: { action, ref } } : fail(`"click" needs a "ref".`)
  if (action === "type") {
    if (typeof found.text !== "string") return fail(`"type" needs a "text".`)
    return {
      ok: true,
      thought,
      action: { action, ref, text: found.text, submit: found.submit === true ? true : undefined },
    }
  }
  if (action === "press") {
    const key = string("key")
    return key ? { ok: true, thought, action: { action, key } } : fail(`"press" needs a "key".`)
  }
  if (action === "scroll")
    return { ok: true, thought, action: { action, direction: string("direction") === "up" ? "up" : "down" } }
  if (action === "navigate") {
    const url = string("url")
    return url ? { ok: true, thought, action: { action, url } } : fail(`"navigate" needs a "url".`)
  }
  if (action === "done")
    return { ok: true, thought, action: { action, answer: string("answer") ?? string("text") ?? "" } }
  if (action === "ask_user") {
    const question = string("text") ?? string("answer")
    return question
      ? { ok: true, thought, action: { action, text: question } }
      : fail(`"ask_user" needs a "text" with the question.`)
  }
  return { ok: true, thought, action: { action } }
}

/** Every top-level {...} in the text, read with string quoting in mind so a brace inside a string does not count. */
function objects(text: string): string[] {
  const scan = [...text].reduce(
    (state, character, index) => {
      if (state.quoted) {
        if (state.escaped) return { ...state, escaped: false }
        if (character === "\\") return { ...state, escaped: true }
        return character === '"' ? { ...state, quoted: false } : state
      }
      if (character === '"' && state.depth > 0) return { ...state, quoted: true }
      if (character === "{") return { ...state, depth: state.depth + 1, start: state.depth === 0 ? index : state.start }
      if (character !== "}" || state.depth === 0) return state
      if (state.depth > 1) return { ...state, depth: state.depth - 1 }
      return { ...state, depth: 0, found: [...state.found, [state.start, index + 1] as const] }
    },
    { depth: 0, start: 0, quoted: false, escaped: false, found: [] as (readonly [number, number])[] },
  )
  const characters = [...text]
  return scan.found.map(([start, end]) => characters.slice(start, end).join(""))
}

export const SnapshotDriver = { SYSTEM, SCHEMA, MAX_TOKENS, TEMPERATURE, HISTORY, request, retry, parse }
