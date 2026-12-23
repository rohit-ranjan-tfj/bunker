// What small-model mode does to a reply while it streams.
//
// Text and thinking pass straight through. Tool calls are collected and sent on in one piece when the reply
// ends, mended (see repair.ts). Text that turns out to be a tool call written as text is held back and sent as
// a real call. Thinking that runs past its budget is cut off: the request is sent again with thinking off, and
// the answer continues on the same stream.
//
// The policy is fed one decoded stream event at a time and says what to send on. It never touches the network.

import { callStart, partialMarker, repairCall, textCalls } from "./repair"
import { isDict, type Dict, type ToolCall, type ToolDef } from "./types"

export type Decision = {
  /** Events to send to the caller now, in order. */
  readonly emit: readonly Dict[]
  /** Set when the request should be abandoned and sent again with this body. The policy stays in use. */
  readonly restart?: Dict
}

export type PolicyOptions = {
  /** The request as it went to the engine. */
  readonly body: Dict
  readonly tools: readonly ToolDef[]
  /** Mend tool calls and pick up calls written as text. */
  readonly repair: boolean
  /** Characters of thinking allowed before the reply is restarted without it. 0 means no limit. */
  readonly thinkingBudgetChars: number
  /** Tools were switched off for this reply; any call the model still makes is dropped. */
  readonly noTools?: boolean
  readonly onNote?: (note: PolicyNote) => void
}

export type PolicyNote =
  | { readonly type: "repaired"; readonly tool: string }
  | { readonly type: "text-call"; readonly tool: string }
  | { readonly type: "thinking-cut"; readonly chars: number }
  | { readonly type: "call-dropped"; readonly tool: string }

const CUT_NOTE = "\n\n[Bunker stopped the thinking here and asked for the answer.]\n"
const BLOCKED_TEXT = "I kept repeating the same step and could not get past it. Tell me how you would like to continue."

type Pending = { id?: string; name: string; arguments: string }

/** Thinking switched off in the way both engines read it. */
export function withoutThinking(body: Dict): Dict {
  const kwargs = isDict(body.chat_template_kwargs) ? body.chat_template_kwargs : {}
  return { ...body, chat_template_kwargs: { ...kwargs, enable_thinking: false } }
}

const startsLikeBareCall = (text: string) => {
  const trimmed = text.trimStart()
  if (trimmed === "") return false
  return ["{", "```json", "```tool"].some((opening) => trimmed.startsWith(opening) || opening.startsWith(trimmed))
}

export function createPolicy(options: PolicyOptions) {
  const state = {
    /** Content received and not yet sent on. */
    pending: "",
    /** True once the pending text looks like a call written as text; nothing more is sent until the end. */
    holding: false,
    sentText: false,
    calls: new Map<number, Pending>(),
    thinkingChars: 0,
    answered: false,
    restarted: false,
    flushed: false,
    envelope: {} as Dict,
  }

  const chunk = (delta: Dict, finish: string | null = null): Dict => ({
    ...state.envelope,
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })

  function text(content: string) {
    if (content === "") return []
    if (content.trim() !== "") state.sentText = true
    return [chunk({ content })]
  }

  // With no tools in the request there is nothing a piece of text could be a call to, so nothing is held.
  const watching = options.repair && options.tools.length > 0

  /** Decides how much of the pending text can go out now. */
  function release() {
    if (!watching) {
      const out = state.pending
      state.pending = ""
      return text(out)
    }
    if (state.holding) return []
    if (!state.sentText && startsLikeBareCall(state.pending)) {
      // Too early to tell a JSON answer from a JSON call. Keep it until the reply ends or it stops looking like one.
      const trimmed = state.pending.trimStart()
      if (["{", "```json", "```tool"].some((opening) => trimmed.startsWith(opening))) state.holding = true
      return []
    }
    const start = callStart(state.pending)
    if (start !== -1) {
      const before = state.pending.slice(0, start)
      state.pending = state.pending.slice(start)
      state.holding = true
      return text(before)
    }
    if (partialMarker(state.pending)) {
      const cut = state.pending.lastIndexOf("<")
      const before = state.pending.slice(0, cut)
      state.pending = state.pending.slice(cut)
      return text(before)
    }
    const out = state.pending
    state.pending = ""
    return text(out)
  }

  function collect(deltas: unknown[]) {
    deltas.filter(isDict).forEach((delta, position) => {
      const index = typeof delta.index === "number" ? delta.index : position
      const fn = isDict(delta.function) ? delta.function : {}
      const known = state.calls.get(index) ?? { name: "", arguments: "" }
      state.calls.set(index, {
        id: typeof delta.id === "string" && delta.id !== "" ? delta.id : known.id,
        name: known.name + (typeof fn.name === "string" ? fn.name : ""),
        arguments: known.arguments + (typeof fn.arguments === "string" ? fn.arguments : ""),
      })
    })
  }

  /** Everything still held, as the events that end the reply. */
  function flush(finish: string | null, last?: Dict) {
    if (state.flushed) return last ? [last] : []
    state.flushed = true
    const native: ToolCall[] = [...state.calls.entries()]
      .toSorted(([a], [b]) => a - b)
      .map(([, call]) => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } }))
    const written =
      watching && state.pending !== "" ? textCalls(state.pending, options.tools) : { calls: [], rest: state.pending }
    written.calls.forEach((call) => options.onNote?.({ type: "text-call", tool: call.function.name }))
    const out = text(written.rest)
    const calls = [...native, ...written.calls].map((call) => {
      if (!options.repair) return call
      const repaired = repairCall(call, options.tools)
      if (repaired.changed) options.onNote?.({ type: "repaired", tool: repaired.call.function.name })
      return repaired.call
    })
    state.pending = ""
    if (options.noTools && calls.length > 0) {
      calls.forEach((call) => options.onNote?.({ type: "call-dropped", tool: call.function.name }))
      return [...out, ...(state.sentText ? [] : text(BLOCKED_TEXT)), chunk({}, "stop")]
    }
    const toolChunk =
      calls.length > 0
        ? [
            chunk({
              tool_calls: calls.map((call, index) => ({
                index,
                id: call.id ?? `call_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
                type: "function",
                function: call.function,
              })),
            }),
          ]
        : []
    const reason = calls.length > 0 ? "tool_calls" : finish === "tool_calls" ? "stop" : finish
    const closing = last
      ? {
          ...last,
          choices: [
            {
              ...(isDict((last.choices as unknown[])[0]) ? ((last.choices as unknown[])[0] as Dict) : {}),
              delta: {},
              finish_reason: reason,
            },
          ],
        }
      : chunk({}, reason ?? "stop")
    return [...out, ...toolChunk, closing]
  }

  return {
    event(payload: Dict): Decision {
      const choice = Array.isArray(payload.choices) && isDict(payload.choices[0]) ? payload.choices[0] : undefined
      // Events with no choice carry token counts. They go through as they are.
      if (!choice) return { emit: [payload] }
      const { choices: _choices, usage: _usage, ...envelope } = payload
      state.envelope = envelope
      const delta = isDict(choice.delta) ? choice.delta : {}
      const finish = typeof choice.finish_reason === "string" ? choice.finish_reason : null
      const { content, tool_calls: toolCalls, ...rest } = delta
      const thinking =
        (typeof rest.reasoning_content === "string" ? rest.reasoning_content : "") +
        (typeof rest.reasoning === "string" ? rest.reasoning : "")
      state.thinkingChars += thinking.length
      if (typeof content === "string" && content.trim() !== "") state.answered = true
      if (Array.isArray(toolCalls) && toolCalls.length > 0) state.answered = true

      if (
        options.thinkingBudgetChars > 0 &&
        !state.answered &&
        !state.restarted &&
        finish === null &&
        state.thinkingChars > options.thinkingBudgetChars
      ) {
        state.restarted = true
        options.onNote?.({ type: "thinking-cut", chars: state.thinkingChars })
        const key =
          typeof rest.reasoning === "string" && typeof rest.reasoning_content !== "string"
            ? "reasoning"
            : "reasoning_content"
        return { emit: [chunk({ ...rest, [key]: thinking + CUT_NOTE })], restart: withoutThinking(options.body) }
      }

      if (Array.isArray(toolCalls)) collect(toolCalls)
      if (typeof content === "string") state.pending += content
      const passed =
        Object.keys(rest).length > 0 && (thinking !== "" || "role" in rest)
          ? [{ ...payload, choices: [{ ...choice, delta: rest, finish_reason: null }] }]
          : []
      const released = release()
      if (finish === null) return { emit: [...passed, ...released] }
      return { emit: [...passed, ...released, ...flush(finish, payload)] }
    },

    /** The reply ended. Sends whatever was still held. */
    end(): Dict[] {
      if (state.flushed) return []
      const nothing = state.pending === "" && state.calls.size === 0
      return nothing ? [] : flush(null)
    },

    /** The same repairs for a reply that came in one piece. */
    whole(payload: Dict): Dict {
      const choice = Array.isArray(payload.choices) && isDict(payload.choices[0]) ? payload.choices[0] : undefined
      const message = choice && isDict(choice.message) ? choice.message : undefined
      if (!choice || !message || !options.repair) return payload
      const native = (Array.isArray(message.tool_calls) ? message.tool_calls : []).filter(
        (call): call is ToolCall & Dict =>
          isDict(call) && isDict(call.function) && typeof call.function.name === "string",
      )
      const written =
        typeof message.content === "string"
          ? textCalls(message.content, options.tools)
          : { calls: [], rest: message.content }
      const calls = [...native, ...written.calls].map((call) => ({
        ...call,
        id: call.id ?? `call_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
        type: "function",
        function: repairCall(call, options.tools).call.function,
      }))
      if (calls.length === 0) return payload
      if (options.noTools)
        return {
          ...payload,
          choices: [
            {
              ...choice,
              message: { ...message, content: written.rest || BLOCKED_TEXT, tool_calls: undefined },
              finish_reason: "stop",
            },
          ],
        }
      return {
        ...payload,
        choices: [
          { ...choice, message: { ...message, content: written.rest, tool_calls: calls }, finish_reason: "tool_calls" },
        ],
      }
    },
  }
}

export type Policy = ReturnType<typeof createPolicy>
