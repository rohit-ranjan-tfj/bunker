// Chooses how to load a model on this machine when the user has not said: the longest context that still
// leaves comfortable room, with enough slots for a chat and its background helpers.

import { budget, plan, type Machine, type ModelFacts, type Plan, type RunShape } from "./fit"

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
  // Larger than memory whatever the shape. The weights are then read from the SSD as they are needed, so what
  // has to stay in memory is the context: the longest one that takes no more than a quarter of the budget, for
  // one request at a time.
  const room = budget(target) / 4
  const paged = candidates
    // A long context matters more here than the last of the cache's precision.
    .flatMap((contextTokens) => ([16, 8] as const).map((cacheBits) => ({ contextTokens, slots: 1, cacheBits })))
    .map((shape) => ({ shape, plan: plan(model, shape, target) }))
    .find((item) => item.plan.estimate.contextBytes <= room)
  if (paged) return paged
  // Not even a short context: the smallest shape hurts least.
  return (
    plans.at(-1) ?? {
      shape: { contextTokens: 4096, slots: 1, cacheBits: 8 },
      plan: plan(model, { contextTokens: 4096, slots: 1, cacheBits: 8 }, target),
    }
  )
}
