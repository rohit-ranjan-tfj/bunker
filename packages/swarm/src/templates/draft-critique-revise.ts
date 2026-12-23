// draftCritiqueRevise: one agent writes, several review it each through a different lens, one rewrites.
//
// A small model reviewing "everything" finds little. Told to look at one thing only, it finds real problems,
// and three of them looking at three things cover more than one large pass.

import { estimateTokens, truncateMiddle } from "../budget"
import { defineTemplate } from "../define"
import type { Context } from "../define"
import {
  criticSystem,
  criticUser,
  drafterSystem,
  drafterUser,
  LENSES,
  reviserSystem,
  reviserUser,
  TEMPERATURES,
} from "../prompts"
import type { JsonSchema } from "../types"

export type DraftCritiqueReviseInput = { task: string; critics?: number; rounds?: number }

type Input = { task: string; critics: number; rounds: number }
type Critique = { problems: string[]; suggestions: string[] }
type Review = { round: number; lens: string; problems: string[]; suggestions: string[] }

const CRITIQUE: JsonSchema = {
  type: "object",
  properties: {
    problems: { type: "array", items: { type: "string" } },
    suggestions: { type: "array", items: { type: "string" } },
  },
  required: ["problems", "suggestions"],
}

const WRITE_TOKENS = 1200
/** The prompt asks for at most this many points per list; a critic that sends more is cut, not rejected. */
const POINTS = 5

export const draftCritiqueRevise = defineTemplate<Input>({
  name: "draftCritiqueRevise",
  title: "Draft, critique, revise",
  description: "One agent writes a draft, several review it from different angles, and one rewrites it.",
  fields: [
    { name: "task", label: "Task", type: "longtext", required: true, help: "What to write, and for whom." },
    {
      name: "critics",
      label: "Critics",
      type: "integer",
      required: false,
      default: 3,
      min: 1,
      max: LENSES.length,
      help: `Each looks at one thing: ${LENSES.map((lens) => lens.name).join(", ")}, in that order.`,
    },
    { name: "rounds", label: "Rounds", type: "integer", required: false, default: 1, min: 1, max: 3 },
  ],
  shape: (input) => [1, ...Array.from({ length: input.rounds }, () => [input.critics, 1]).flat()],

  async run(ctx) {
    const input = ctx.input
    ctx.stages([
      "draft",
      ...Array.from({ length: input.rounds }, (_, index) => [`critique ${index + 1}`, `revise ${index + 1}`]).flat(),
    ])
    const maxTokens = ctx.replyTokens(WRITE_TOKENS)
    const draft = await ctx.agent("draft", "drafter", {
      system: drafterSystem,
      user: drafterUser(truncateMiddle(input.task, ctx.room(maxTokens, drafterSystem + drafterUser("")))),
      maxTokens,
      temperature: 0.7,
      label: "drafter",
    })
    const final = await improve(ctx, ctx.quorum("draft", [draft], 1)[0].text, 1, [])
    return { text: final.text.trim(), data: { rounds: final.rounds, critiques: final.reviews } }
  },
})

/** One round of critique and revision, then the next, until the rounds are used up or the critics are content. */
async function improve(
  ctx: Context<Input>,
  draft: string,
  round: number,
  earlier: Review[],
): Promise<{ text: string; rounds: number; reviews: Review[] }> {
  if (round > ctx.input.rounds) return { text: draft, rounds: round - 1, reviews: earlier }

  const critiqueTokens = ctx.replyTokens(400)
  const critiques = await ctx.parallel(LENSES.slice(0, ctx.input.critics), async (lens, index) => {
    const system = criticSystem(lens)
    const room = ctx.room(critiqueTokens, system + criticUser("", ""))
    const task = truncateMiddle(ctx.input.task, Math.floor(room / 4))
    const result = await ctx.agent<Critique>(`critique ${round}`, `critic: ${lens.name}`, {
      system,
      user: criticUser(task, truncateMiddle(draft, room - estimateTokens(task))),
      schema: CRITIQUE,
      maxTokens: critiqueTokens,
      temperature: TEMPERATURES[index % TEMPERATURES.length],
      label: "critic",
    })
    return { lens: lens.name, result }
  })
  // One critique is enough to revise with; a critic that failed only narrows the review.
  ctx.quorum(
    `critique ${round}`,
    critiques.map((critique) => critique.result),
    1,
  )
  const reviews = critiques.flatMap((critique) =>
    critique.result.ok
      ? [
          {
            round,
            lens: critique.lens,
            problems: critique.result.data.problems.slice(0, POINTS),
            suggestions: critique.result.data.suggestions.slice(0, POINTS),
          },
        ]
      : [],
  )
  const points = [
    ...new Set(
      reviews.flatMap((review) => [
        ...review.problems.map((problem) => `- (${review.lens}) Problem: ${problem.trim()}`),
        ...review.suggestions.map((suggestion) => `- (${review.lens}) Fix: ${suggestion.trim()}`),
      ]),
    ),
  ]
  // Nothing to fix: the draft stands, and the remaining stages stay unused.
  if (points.length === 0) return { text: draft, rounds: round - 1, reviews: [...earlier, ...reviews] }

  const maxTokens = ctx.replyTokens(WRITE_TOKENS)
  const room = ctx.room(maxTokens, reviserSystem + reviserUser("", "", ""))
  const task = truncateMiddle(ctx.input.task, Math.floor(room / 4))
  const review = truncateMiddle(points.join("\n"), Math.floor(room / 3))
  const revised = await ctx.agent(`revise ${round}`, "reviser", {
    system: reviserSystem,
    user: reviserUser(task, truncateMiddle(draft, room - estimateTokens(task) - estimateTokens(review)), review),
    maxTokens,
    temperature: 0.4,
    label: "reviser",
  })
  return improve(ctx, ctx.quorum(`revise ${round}`, [revised], 1)[0].text, round + 1, [...earlier, ...reviews])
}
