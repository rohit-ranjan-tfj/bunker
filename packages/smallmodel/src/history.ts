// What small-model mode adds to, and takes from, the conversation so far.
//
// Three things, all decided from the messages alone, so the same history always gives the same result and the
// engine's cache of the earlier part of the prompt stays valid:
// - a short hint after a tool result that small models tend to answer with the same failing call;
// - a warning once the model has repeated a step three times, and no tools at all once it has done so five times;
// - earlier thinking removed, because it costs context and the model does not need it to continue.

import { isDict, messagesOf, textOf, type Dict, type Message, type ToolCall } from "./types"

/** A hint for one kind of failed tool result. The first rule whose test matches wins. */
type Rule = { readonly tools?: readonly string[]; readonly test: RegExp; readonly hint: string }

export const RULES: readonly Rule[] = [
  {
    tools: ["edit"],
    test: /Could not find oldString/i,
    hint: "Read the file again and copy the lines exactly as they are now, without the `12: ` number prefix. Quote fewer lines.",
  },
  {
    tools: ["edit"],
    test: /Found \d+ matches for oldString/i,
    hint: "Add the line before or after to oldString so that it matches one place only.",
  },
  {
    tools: ["edit"],
    test: /No changes to apply/i,
    hint: "oldString and newString are the same. Decide what should change, then send a newString that differs.",
  },
  {
    tools: ["shell"],
    test: /command not found/i,
    hint: "That program is not installed here. Check its name, or do the step another way. Do not install anything without asking the user.",
  },
  {
    tools: ["shell"],
    test: /ModuleNotFoundError|Cannot find module|No module named/i,
    hint: "A package is missing. Look for a virtual environment or a lock file first. Ask the user before installing anything.",
  },
  {
    tools: ["read", "edit"],
    test: /ENOENT|no such file|not found|does not exist/i,
    hint: "That path does not exist. Use glob to find the real path before trying again.",
  },
  {
    test: /Permission denied|rejected by the user|user rejected|was rejected/i,
    hint: "The user said no to that. Do not try it again. Ask what they would like instead, or continue without it.",
  },
]

const REPEAT_WARNING =
  "You have now made this same call several times with the same result. Do not repeat it. Try a different approach, or stop and tell the user what is blocking you."

const REPEAT_STOP =
  "You are repeating yourself and tools are switched off for this reply. Tell the user in plain words what you tried and what is blocking you."

/** How many identical steps in a row earn a warning, and how many switch tools off. */
export const WARN_AT = 3
export const STOP_AT = 5

const mark = (text: string) => `\n\n[Bunker] ${text}`

/** Object keys in a fixed order, so two calls with the same arguments compare equal however they were written. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (!isDict(value)) return value
  return Object.fromEntries(
    Object.keys(value)
      .toSorted()
      .map((key) => [key, canonical(value[key])]),
  )
}

function parseArguments(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text.trim()
  }
}

const signature = (calls: readonly ToolCall[]) =>
  calls
    .map((call) => `${call.function.name}:${JSON.stringify(canonical(parseArguments(call.function.arguments)))}`)
    .join("|")

/**
 * How many times the latest step has been repeated back to back since the user last spoke. A step is one
 * assistant turn's tool calls; a repeat of period two (A, B, A, B) counts as well, since small models fall into
 * read-then-edit loops as often as into single-call ones.
 */
export function repeats(messages: readonly Message[]) {
  const lastUser = messages.findLastIndex((message) => message.role === "user")
  const steps = messages
    .slice(lastUser + 1)
    .filter((message) => message.role === "assistant" && (message.tool_calls?.length ?? 0) > 0)
    .map((message) => signature(message.tool_calls ?? []))
  if (steps.length === 0) return 0
  const run = (period: number) => {
    const tail = steps.slice(-period)
    if (tail.length < period) return 0
    const counter = { cycles: 0 }
    for (let end = steps.length; end - period >= 0; end -= period) {
      const window = steps.slice(end - period, end)
      if (!window.every((step, index) => step === tail[index])) break
      counter.cycles += 1
    }
    return counter.cycles
  }
  const single = run(1)
  // A cycle of two only counts when its halves differ; otherwise it is the single-step case counted twice.
  const double = steps.length >= 2 && steps.at(-1) !== steps.at(-2) ? run(2) : 0
  return Math.max(single, double)
}

function hintFor(tool: string | undefined, result: string) {
  return RULES.find(
    (rule) => (!rule.tools || (tool !== undefined && rule.tools.includes(tool))) && rule.test.test(result),
  )?.hint
}

function append(message: Message, text: string): Message {
  if (typeof message.content === "string") return { ...message, content: message.content + text }
  if (Array.isArray(message.content)) return { ...message, content: [...message.content, { type: "text", text }] }
  return { ...message, content: text }
}

export type HistoryOptions = {
  readonly hints: boolean
  readonly loops: boolean
  readonly stripThinking: boolean
}

export type HistoryResult = {
  readonly body: Dict
  /** Repeats of the latest step, as counted when the request arrived. */
  readonly repeats: number
  /** True when tools were switched off for this reply. */
  readonly stopped: boolean
  /** Hints added to the tool results the model is about to read for the first time. */
  readonly hints: number
}

export function rewriteHistory(body: Dict, options: HistoryOptions): HistoryResult {
  const messages = messagesOf(body)
  const toolNames = new Map(
    messages.flatMap((message) =>
      (message.tool_calls ?? []).flatMap((call) => (call.id ? [[call.id, call.function.name] as const] : [])),
    ),
  )
  const counter = { hints: 0 }
  const lastAssistant = messages.findLastIndex((message) => message.role === "assistant")
  const rewritten = messages.map((message, index) => {
    const stripped =
      options.stripThinking &&
      message.role === "assistant" &&
      ("reasoning_content" in message || "reasoning" in message)
        ? (Object.fromEntries(
            Object.entries(message).filter(([key]) => key !== "reasoning_content" && key !== "reasoning"),
          ) as Message)
        : message
    if (stripped.role !== "tool") return stripped
    const notes: string[] = []
    if (options.hints) {
      const hint = hintFor(
        stripped.tool_call_id ? toolNames.get(stripped.tool_call_id) : undefined,
        textOf(stripped.content),
      )
      if (hint) {
        // Earlier hints were counted on the requests they first appeared in.
        if (index > lastAssistant) counter.hints += 1
        notes.push(`Hint: ${hint}`)
      }
    }
    // The warning belongs to the result that completed the third repeat, wherever that is in the history, so
    // an earlier part of the conversation reads the same on every later request.
    const last = messages[index + 1]?.role !== "tool"
    if (options.loops && last && repeats(messages.slice(0, index + 1)) >= WARN_AT) notes.push(REPEAT_WARNING)
    return notes.length > 0 ? append(stripped, notes.map(mark).join("")) : stripped
  })
  const count = options.loops ? repeats(messages) : 0
  const waiting = messages.at(-1)?.role === "tool"
  const stopped = options.loops && waiting && count >= STOP_AT
  const final = stopped
    ? rewritten.map((message, index) => (index === rewritten.length - 1 ? append(message, mark(REPEAT_STOP)) : message))
    : rewritten
  return {
    body: { ...body, messages: final, ...(stopped ? { tool_choice: "none" } : {}) },
    repeats: count,
    stopped,
    hints: counter.hints,
  }
}
