// Chooses how to load a model on this machine when the user has not said: the longest context that still
// leaves comfortable room, with enough slots for a chat and its background helpers.

import { plan, type Machine, type ModelFacts, type Plan, type RunShape } from "./fit"

export const contextSteps = [4096, 8192, 16384, 32768, 65536, 131072] as const

export type Recommendation = { readonly shape: RunShape; readonly plan: Plan }

export function recommend(
  model: ModelFacts,
  target: Machine,
  limits: { readonly contextMax?: number; readonly slots?: number; readonly contextCap?: number } = {},
): Recommendation {
  const slots = limits.slots ?? 2
  // Past 32K a small model stops using the extra context well, and every doubling doubles the cache.
  const cap = Math.min(limits.contextMax ?? 32768, limits.contextCap ?? 32768)
  const candidates = contextSteps.filter((size) => size <= cap).toReversed()
  const shapes: RunShape[] = [
    ...candidates.map((contextTokens) => ({ contextTokens, slots, cacheBits: 16 as const })),
    // Nothing fits at full precision: halve the cache before giving up slots.
    ...candidates.map((contextTokens) => ({ contextTokens, slots, cacheBits: 8 as const })),
    ...candidates.map((contextTokens) => ({ contextTokens, slots: 1, cacheBits: 8 as const })),
  ]
  const plans = shapes.map((shape) => ({ shape, plan: plan(model, shape, target) }))
  const comfortable = plans.find((item) => item.plan.fit === "fits")
  if (comfortable) return comfortable
  const tight = plans.find((item) => item.plan.fit === "tight")
  if (tight) return tight
  // Larger than memory whatever the shape: the smallest shape hurts least.
  return (
    plans.at(-1) ?? {
      shape: { contextTokens: 4096, slots: 1, cacheBits: 8 },
      plan: plan(model, { contextTokens: 4096, slots: 1, cacheBits: 8 }, target),
    }
  )
}
