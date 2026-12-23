// MolmoWeb 2's side of the conversation: the prompt it was trained on, and how its reply is read.
//
// Everything specific to the model is in this one file, so a change in its format is a change here only. It follows
// Ai2's published harness and model card, checked on 2026-12-23:
//   https://huggingface.co/allenai/molmoweb2_4B            (model card, "Quick Start")
//   https://github.com/allenai/molmoweb  agent/molmoweb2_vllm.py  (the agent RL training ran through)
//   https://github.com/allenai/molmoweb  sft/data/build_rows.py   (how the training rows were written)
//
// The format, as those sources give it:
//   - The system message is the single word "molmoweb". Tool definitions are not sent: the action space is fixed.
//   - The first user turn is the task. Each later user turn is
//       "Current URL: <address, cut at 100 characters>\n<what the last action did>\nHere is the next screenshot. Think about what to do next."
//   - Only the newest user turn carries a screenshot, placed before its text, and the text then starts with "\n".
//     Older turns are plain text. The request holds the first turn pair and the last 30 steps.
//   - The reply is a short thought followed by
//       <tool_call>\n{"name": "computer_use", "arguments": {"action": ..., ...}}\n</tool_call>
//   - Actions: left_click (also double_click, triple_click) with "coordinate": [x, y]; type with "text"; key with
//     "keys": [...]; scroll with "pixels" (positive is up); visit_url with "url"; history_back; wait; terminate
//     with the final "answer".
//   - Coordinates and scroll distances are on a 0 to 1000 grid over the screenshot, whatever its size in pixels.
//
// The model must be served with thinking off (`enable_thinking: false` in its chat template). That is the engine's
// setting and cannot be sent through `Complete`; a stray <think> block in a reply is dropped here.

import { json } from "./model"
import type { Message, Parsed, StepAction } from "./model"
import type { Viewport } from "./types"

const SYSTEM = "molmoweb"
const NEXT = "Here is the next screenshot. Think about what to do next."
const MAX_PAST_STEPS = 30
const MAX_URL_LENGTH = 100
/** The model's coordinate space. */
const GRID = 1000
/** The harness samples at 0.7 (with top-p 0.8, which `Complete` has no field for). */
const TEMPERATURE = 0.7
const MAX_TOKENS = 1024
/** What the next user turn says after a reply without a usable tool call. From the harness. */
const INVALID = "My last response did not contain a valid tool call."

/** One side of the conversation so far. Screenshots are not kept: only the newest one is ever sent. */
export type Turn = { readonly role: "user" | "assistant"; readonly text: string }

/** The text of a user turn. `observation` is what the action before it did, in the words of `observe`. */
function userText(input: { first: boolean; goal: string; url: string; observation: string }) {
  if (input.first) return input.goal
  const url = input.url.length <= MAX_URL_LENGTH ? input.url : `${input.url.slice(0, MAX_URL_LENGTH)}...`
  return [url ? `Current URL: ${url}` : undefined, input.observation || undefined, NEXT].filter(Boolean).join("\n")
}

/** The messages for one step. `turns` ends with the user turn the screenshot belongs to. */
function request(turns: readonly Turn[], screenshot: { mime: string; data: Uint8Array }): Message[] {
  const from = turns.length + 1 - 2 * (MAX_PAST_STEPS + 1)
  const kept = from > 2 ? [...turns.slice(0, 2), ...turns.slice(from)] : turns
  const last = kept[kept.length - 1]
  return [
    { role: "system", content: SYSTEM },
    ...kept.slice(0, -1).map((turn) => ({ role: turn.role, content: turn.text })),
    {
      role: "user",
      content: [
        { type: "image", mime: screenshot.mime, data: screenshot.data },
        { type: "text", text: `\n${last.text}` },
      ],
    },
  ]
}

/** Reads a reply into an action, with coordinates turned into viewport pixels. */
function parse(reply: string, viewport: Viewport): Parsed {
  const call = reply.match(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/)
  const thought = (call ? reply.slice(0, call.index) : reply).replace(/<\/?think>/g, "").trim()
  const args = call ? (fromJson(call[1]) ?? fromXml(call[1])) : undefined
  if (!args) return { ok: false, thought, error: INVALID }
  const fail = (error: string): Parsed => ({ ok: false, thought, error })
  const name = String(args.action ?? "")

  if (name === "left_click" || name === "double_click" || name === "triple_click") {
    const [x, y] = Array.isArray(args.coordinate) ? args.coordinate.map(Number) : []
    if (!Number.isFinite(x) || !Number.isFinite(y)) return fail(`${name} requires a 2-element 'coordinate'.`)
    const count = name === "double_click" ? 2 : name === "triple_click" ? 3 : undefined
    return {
      ok: true,
      thought,
      action: { action: "click", x: pixels(x, viewport.width), y: pixels(y, viewport.height), count },
    }
  }
  if (name === "type") return { ok: true, thought, action: { action: "type", text: String(args.text ?? "") } }
  if (name === "key") {
    const keys = typeof args.keys === "string" ? [args.keys] : Array.isArray(args.keys) ? args.keys.map(String) : []
    if (keys.length === 0) return fail("key requires a non-empty 'keys' list.")
    return { ok: true, thought, action: { action: "press", key: keys.join("+") } }
  }
  if (name === "scroll") {
    const amount = Number(args.pixels)
    // "pixels" is positive for up and measured on the grid; a scroll with none is taken as one screen down.
    const distance = Number.isFinite(amount) && amount !== 0 ? Math.abs(amount) : GRID * 0.8
    return {
      ok: true,
      thought,
      action: {
        action: "scroll",
        direction: amount > 0 ? "up" : "down",
        amount: Math.round((distance / GRID) * viewport.height),
      },
    }
  }
  if (name === "visit_url") {
    const url = String(args.url ?? "").trim()
    return url ? { ok: true, thought, action: { action: "navigate", url } } : fail("visit_url requires a 'url'.")
  }
  if (name === "history_back") return { ok: true, thought, action: { action: "back" } }
  if (name === "wait") {
    const seconds = Number(args.time)
    return {
      ok: true,
      thought,
      action: { action: "wait", ms: Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 10) * 1000 : 3000 },
    }
  }
  if (name === "terminate") return { ok: true, thought, action: { action: "done", answer: String(args.answer ?? "") } }
  return fail(`Unknown action: '${name}'`)
}

/** What the next user turn says an action did: the sentences the training rows use. */
function observe(action: StepAction) {
  if (action.action === "click") {
    const verb = action.count === 2 ? "double-clicked" : action.count === 3 ? "triple-clicked" : "clicked"
    // The rows were written from Python floats, hence "(367.0, 79.0)".
    return `I ${verb} at coordinates (${(action.x ?? 0).toFixed(1)}, ${(action.y ?? 0).toFixed(1)}).`
  }
  if (action.action === "type") return `I typed '${action.text ?? ""}'.`
  if (action.action === "press") return `I pressed the following keys: ${action.key ?? ""}`
  if (action.action === "scroll") return `I scrolled ${action.direction === "up" ? "up" : "down"}.`
  if (action.action === "navigate") return `I navigated to ${action.url ?? ""}.`
  if (action.action === "back") return "I clicked the browser back button."
  if (action.action === "wait") return "I waited for the page to change."
  return action.answer ?? ""
}

const pixels = (value: number, size: number) => Math.min(Math.max(Math.round((value / GRID) * size), 0), size - 1)

/** The trained form: {"name": "computer_use", "arguments": {...}}. */
function fromJson(body: string): Record<string, unknown> | undefined {
  const call = json(body)
  if (typeof call !== "object" || call === null || !("arguments" in call)) return undefined
  const args = call.arguments
  return typeof args === "object" && args !== null ? { ...args } : undefined
}

/**
 * Qwen's own form, <function=computer_use><parameter=action>left_click</parameter>...</function>. The model was not
 * trained to write it, but its chat template teaches it when an engine passes tools, and Ai2's parser for the base
 * model accepts it too.
 */
function fromXml(body: string): Record<string, unknown> | undefined {
  if (!/<function=[^>\s]+>/.test(body)) return undefined
  const parameters = [...body.matchAll(/<parameter=([^>\s]+)>\n?([\s\S]*?)\n?<\/parameter>/g)]
  return Object.fromEntries(parameters.map(([, name, value]) => [name, json(value.trim()) ?? value.trim()]))
}

export const MolmoWeb = {
  SYSTEM,
  NEXT,
  MAX_PAST_STEPS,
  GRID,
  TEMPERATURE,
  MAX_TOKENS,
  INVALID,
  userText,
  request,
  parse,
  observe,
}
