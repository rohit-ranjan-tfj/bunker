// Small-model mode: what Bunker does between the agent harness and a model of a few billion parameters so
// that the model spends its context on the task and its mistakes cost less.
//
// The methods follow little-coder (Apache-2.0), which reported 45.6% against 19.1% on a coding benchmark for
// the same 9B model with and without them: a short prompt, few and plainly described tools, hints at the
// moment they apply, repair of malformed tool calls, and a stop to loops. They are applied here at the model
// gateway, so every agent, swarm and helper request gets them without the harness changing.

import { rewriteHistory } from "./history"
import { createPolicy, type PolicyNote } from "./policy"
import { sizeOf, slim, withoutForeignTools } from "./slim"
import { toolsOf, type Dict } from "./types"

export type Mode = {
  /** Shorter system prompt and tool definitions. */
  readonly slim: boolean
  /** Mend malformed tool calls and pick up calls written as text. */
  readonly repair: boolean
  /** A short hint after a failed step. */
  readonly hints: boolean
  /** Warn about, then stop, a step repeated over and over. */
  readonly loops: boolean
  /**
   * Leave earlier thinking out of the history. Off in every built-in mode: measured on Qwen3.5 4B (MLX), a
   * history with no thinking in it made the model write its next step inside an unclosed thinking block and
   * stop without acting. Kept as an option for models whose template expects it.
   */
  readonly stripThinking: boolean
  /** Tokens of thinking allowed before a reply is restarted without it. 0 means no limit. */
  readonly thinkingBudgetTokens: number
}

export const ON: Mode = {
  slim: true,
  repair: true,
  hints: true,
  loops: true,
  stripThinking: false,
  thinkingBudgetTokens: 2000,
}

/** For larger models: only what is safe for any model. */
export const OFF: Mode = {
  slim: false,
  repair: false,
  hints: false,
  loops: true,
  stripThinking: false,
  thinkingBudgetTokens: 0,
}

/** Models at or below this many parameters get small-model mode unless the user says otherwise. */
export const SMALL_PARAMS = 14e9

/** A rough parameter count from the size of quantized weights, for models whose config does not state one. */
export function paramsFromBytes(bytes: number, bitsPerWeight = 4.5) {
  return (bytes * 8) / bitsPerWeight
}

export type Prepared = {
  readonly body: Dict
  /** Size of the request the model reads, before and after, in characters. */
  readonly before: number
  readonly after: number
  readonly repeats: number
  readonly stopped: boolean
  readonly hints: number
  /** The policy for the reply, or nothing when this mode leaves replies exactly as the engine sends them. */
  policy(onNote?: (note: PolicyNote) => void): ReturnType<typeof createPolicy> | undefined
}

export function prepare(incoming: Dict, mode: Mode): Prepared {
  const before = sizeOf(incoming)
  const cleaned = withoutForeignTools(incoming)
  const slimmed = mode.slim ? slim(cleaned) : cleaned
  const history = rewriteHistory(slimmed, { hints: mode.hints, loops: mode.loops, stripThinking: mode.stripThinking })
  const body = history.body
  return {
    body,
    before,
    after: sizeOf(body),
    repeats: history.repeats,
    stopped: history.stopped,
    hints: history.hints,
    policy: (onNote) =>
      !mode.repair && mode.thinkingBudgetTokens === 0 && !history.stopped
        ? undefined
        : createPolicy({
            body,
            tools: toolsOf(body),
            repair: mode.repair,
            thinkingBudgetChars: mode.thinkingBudgetTokens * 4,
            noTools: history.stopped,
            onNote,
          }),
  }
}

export type { PolicyNote } from "./policy"
export type { Dict } from "./types"
