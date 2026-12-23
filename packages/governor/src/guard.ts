// The live memory guard. The plan made before a model loads is an estimate; this watches what the Mac reports
// while the model sits in memory and reacts when the estimate turns out wrong, usually because other apps grew.
//
// It never interrupts a reply. An idle model is unloaded (it loads again on the next message); a busy one only
// gets a warning, because cutting a reply short is worse for the user than a slow one.

import type { Pressure } from "./system"

export type GuardInput = {
  readonly pressure: Pressure
  /** The loaded language model, if there is one, and how many requests it is answering. */
  readonly loaded?: { readonly id: string; readonly active: number }
}

export type GuardState = {
  /** Readings in a row that reported critical memory pressure. */
  readonly critical: number
  /** The model the user has already been warned about, so the warning is not repeated every reading. */
  readonly warned?: string
}

export type GuardAction =
  | { readonly type: "none" }
  /** Unload the idle model: memory is critically short and nothing is using it. */
  | { readonly type: "unload"; readonly id: string }
  /** Tell the user replies will be slow: memory is critically short while the model is answering. */
  | { readonly type: "warn"; readonly id: string }
  /** The shortage is over; take the warning away. */
  | { readonly type: "clear" }

/** Readings in a row before acting, so one spike while another app starts does not unload anything. */
export const UNLOAD_AFTER = 2
export const WARN_AFTER = 3

export const initial: GuardState = { critical: 0 }

/** One reading in, the next state and what to do out. */
export function step(
  state: GuardState,
  input: GuardInput,
): { readonly state: GuardState; readonly action: GuardAction } {
  const critical = input.pressure === "critical" ? state.critical + 1 : 0
  const loaded = input.loaded
  // With no model in memory there is nothing to act on, and any warning about one is out of date.
  if (!loaded) return { state: { critical }, action: state.warned ? { type: "clear" } : { type: "none" } }
  if (state.warned && input.pressure === "normal") return { state: { critical }, action: { type: "clear" } }
  if (loaded.active === 0 && critical >= UNLOAD_AFTER)
    return { state: { critical: 0 }, action: { type: "unload", id: loaded.id } }
  if (loaded.active > 0 && critical >= WARN_AFTER && state.warned !== loaded.id)
    return { state: { critical, warned: loaded.id }, action: { type: "warn", id: loaded.id } }
  return { state: { critical, warned: state.warned }, action: { type: "none" } }
}
