// vote: several voters answer the same question alone, then the answers are counted.
//
// With a list of options the count is plain arithmetic. Without one, the answers are free text, so a judge
// first groups the ones that mean the same thing. Either way the winner is decided here, by votes, then by
// summed confidence; the judge's own pick only settles what is still tied after that.

import { estimateTokens, truncateMiddle } from "../budget"
import { defineTemplate } from "../define"
import type { Context } from "../define"
import { PERSPECTIVES, TEMPERATURES, voteJudgeSystem, voteJudgeUser, voterSystem, voterUser } from "../prompts"
import type { JsonSchema } from "../types"

export type VoteInput = { question: string; options?: string[]; voters?: number }

type Input = VoteInput & { voters: number }
type Ballot = { answer: string; reason: string; confidence: number }
type Cast = Ballot & { voter: string }
type Group = { answer: string; casts: Cast[]; picked: boolean }
type Grouping = { groups: { answer: string; voters: number[] }[]; winner: number }

const GROUPING: JsonSchema = {
  type: "object",
  properties: {
    groups: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        properties: { answer: { type: "string" }, voters: { type: "array", items: { type: "integer" } } },
        required: ["answer", "voters"],
      },
    },
    winner: { type: "integer" },
  },
  required: ["groups", "winner"],
}

const ballotSchema = (options: readonly string[]): JsonSchema => ({
  type: "object",
  properties: {
    answer: options.length > 0 ? { type: "string", enum: options } : { type: "string" },
    reason: { type: "string" },
    confidence: { type: "number", minimum: 0, maximum: 1 },
  },
  required: ["answer", "reason", "confidence"],
})

/** The options worth voting on: trimmed, without repeats. Fewer than two means the question is open. */
function choices(input: VoteInput) {
  const options = [...new Set((input.options ?? []).map((option) => option.trim()).filter(Boolean))]
  return options.length > 1 ? options : []
}

const confidence = (group: Group) => group.casts.reduce((sum, cast) => sum + cast.confidence, 0)

export const vote = defineTemplate<Input>({
  name: "vote",
  title: "Vote",
  description: "Several voters answer the same question independently and the majority wins.",
  fields: [
    { name: "question", label: "Question", type: "longtext", required: true },
    {
      name: "options",
      label: "Options",
      type: "strings",
      required: false,
      help: "Answers to choose from. Leave empty for a free answer, which a judge then groups.",
    },
    { name: "voters", label: "Voters", type: "integer", required: false, default: 5, min: 1, max: 15 },
  ],
  shape: (input) => (choices(input).length > 0 ? [input.voters] : [input.voters, 1]),

  async run(ctx) {
    const input = ctx.input
    const options = choices(input)
    ctx.stages(options.length > 0 ? ["vote"] : ["vote", "judge"])

    const maxTokens = ctx.replyTokens(200)
    const results = await ctx.parallel(
      Array.from({ length: input.voters }, (_, index) => index),
      (index) => {
        const system = voterSystem(PERSPECTIVES[index % PERSPECTIVES.length], options.length > 0)
        return ctx.agent<Ballot>("vote", `voter ${index + 1}`, {
          system,
          user: voterUser(
            truncateMiddle(input.question, ctx.room(maxTokens, system + voterUser("", options))),
            options,
          ),
          schema: ballotSchema(options),
          maxTokens,
          temperature: TEMPERATURES[index % TEMPERATURES.length],
          label: "voter",
        })
      },
    )
    // A majority of the voters asked, so the winner cannot be the view of a lucky few.
    const casts = ctx
      .quorum("vote", results, Math.floor(input.voters / 2) + 1)
      .map((result): Cast => ({ ...result.data, voter: result.role }))

    const groups =
      options.length > 0
        ? options.map((option) => ({
            answer: option,
            casts: casts.filter((cast) => cast.answer === option),
            picked: false,
          }))
        : await judge(ctx, casts)
    const ranked = groups.toSorted(
      (a, b) => b.casts.length - a.casts.length || confidence(b) - confidence(a) || Number(b.picked) - Number(a.picked),
    )
    const winner = ranked[0]
    const reason = winner.casts.toSorted((a, b) => b.confidence - a.confidence)[0].reason
    const dissent = ranked
      .slice(1)
      .flatMap((group) => group.casts.map((cast) => ({ voter: cast.voter, answer: cast.answer, reason: cast.reason })))
    const silent = input.voters - casts.length

    return {
      text: [
        winner.answer,
        "",
        `${winner.casts.length} of ${casts.length} voters chose this${silent > 0 ? `; ${silent} more did not answer` : ""}.`,
        `Why: ${reason}`,
        ...(dissent.length > 0
          ? ["", "Dissent:", ...dissent.map((cast) => `- ${cast.voter} chose "${cast.answer}": ${cast.reason}`)]
          : []),
      ].join("\n"),
      data: {
        answer: winner.answer,
        reason,
        tally: ranked.map((group) => ({
          answer: group.answer,
          votes: group.casts.length,
          confidence: Math.round(confidence(group) * 100) / 100,
          voters: group.casts.map((cast) => cast.voter),
        })),
        dissent,
        voters: { asked: input.voters, answered: casts.length },
      },
    }
  },
})

/** Has a judge group the free answers that agree. */
async function judge(ctx: Context<Input>, casts: Cast[]): Promise<Group[]> {
  const maxTokens = ctx.replyTokens(400)
  const room = ctx.room(maxTokens, voteJudgeSystem + voteJudgeUser("", ""))
  const question = truncateMiddle(ctx.input.question, Math.floor(room / 4))
  const share = Math.floor((room - estimateTokens(question)) / casts.length) - 1
  const result = await ctx.agent<Grouping>("judge", "judge", {
    system: voteJudgeSystem,
    user: voteJudgeUser(
      question,
      casts
        .map((cast, index) =>
          truncateMiddle(`${index + 1}. ${cast.answer} (confidence ${cast.confidence}: ${cast.reason})`, share),
        )
        .join("\n"),
    ),
    schema: GROUPING,
    maxTokens,
    temperature: 0.2,
    label: "vote-judge",
  })
  const judged = ctx.quorum("judge", [result], 1)[0].data
  // The judge is a small model too: a voter it lists twice counts once, and a number it made up is ignored.
  const placed = new Set<number>()
  const grouped = judged.groups.map((group, index) => {
    const members = [...new Set(group.voters)].filter(
      (number) => number >= 1 && number <= casts.length && !placed.has(number),
    )
    members.forEach((number) => placed.add(number))
    return {
      answer: group.answer,
      casts: members.map((number) => casts[number - 1]),
      picked: index + 1 === judged.winner,
    }
  })
  return [
    ...grouped.filter((group) => group.casts.length > 0),
    // A voter the judge left out stands alone, so no ballot disappears from the tally.
    ...casts
      .filter((_, index) => !placed.has(index + 1))
      .map((cast) => ({ answer: cast.answer, casts: [cast], picked: false })),
  ]
}
