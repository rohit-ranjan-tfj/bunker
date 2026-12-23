// research: a planner splits the question, workers answer the parts in parallel, a synthesizer writes it up.
//
// With sources, a worker sees only the passages that share words with its sub-question. That is crude next to
// an embedding search, but it needs no second model in memory, and a small model answers far better from four
// relevant passages than from a context filled with everything.

import { estimateTokens, splitText, truncateMiddle } from "../budget"
import { defineTemplate } from "../define"
import type { SourceDocument } from "../define"
import { plannerSystem, plannerUser, synthesizerSystem, synthesizerUser, workerSystem, workerUser } from "../prompts"
import type { JsonSchema } from "../types"

export type ResearchInput = { question: string; sources?: SourceDocument[]; maxSubquestions?: number }

type Input = ResearchInput & { maxSubquestions: number }
type Plan = { subquestions: string[] }
type Passage = { order: number; excerpt: string; words: Set<string> }

const PLAN: JsonSchema = {
  type: "object",
  properties: { subquestions: { type: "array", items: { type: "string" }, minItems: 1 } },
  required: ["subquestions"],
}

/** The most passages one worker is shown. A small model answers better from a few than from a full context. */
const PASSAGES = 6

const STOPWORDS = new Set(
  "the and for are but not you all any can had her his was one our out has have how its may that this with from they what when where which who why will would there their about into than then them these those does did been being were your".split(
    " ",
  ),
)

/** The words of `text` that can tell one passage from another. */
const keywords = (text: string) =>
  new Set((text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter((word) => !STOPWORDS.has(word)))

const shared = (terms: Set<string>, words: Set<string>) => [...terms].filter((term) => words.has(term)).length

const oneLine = (text: string, max: number) => text.replace(/\s+/g, " ").trim().slice(0, max)

export const research = defineTemplate<Input>({
  name: "research",
  title: "Research",
  description:
    "Splits a question into parts, answers each part in parallel, and writes one answer that says what is uncertain.",
  fields: [
    { name: "question", label: "Question", type: "longtext", required: true },
    {
      name: "sources",
      label: "Sources",
      type: "documents",
      required: false,
      help: "Texts to answer from, cited as [id]. Without sources the model answers from what it knows.",
    },
    { name: "maxSubquestions", label: "Sub-questions", type: "integer", required: false, default: 4, min: 1, max: 8 },
  ],
  shape: (input) => [1, input.maxSubquestions, 1],

  async run(ctx) {
    const input = ctx.input
    const sources = (input.sources ?? []).filter((source) => source.text.trim() !== "")
    const sourced = sources.length > 0
    ctx.stages(["plan", "research", "synthesize"])

    const planTokens = ctx.replyTokens(300)
    const planSystem = plannerSystem(input.maxSubquestions, sourced)
    const planRoom = ctx.room(planTokens, planSystem + plannerUser("", sourced ? "" : undefined))
    const planQuestion = truncateMiddle(input.question, Math.floor(planRoom / 2))
    const plan = await ctx.agent<Plan>("plan", "planner", {
      system: planSystem,
      user: plannerUser(
        planQuestion,
        sourced
          ? truncateMiddle(
              sources.map((source) => `[${source.id}] ${oneLine(source.title ?? source.text, 80)}`).join("\n"),
              planRoom - estimateTokens(planQuestion),
            )
          : undefined,
      ),
      schema: PLAN,
      maxTokens: planTokens,
      temperature: 0.3,
      label: "planner",
    })
    // A plan is a help, not a need: without one the question is researched as it stands.
    const planned = plan.ok
      ? [...new Set(plan.data.subquestions.map((question) => question.trim()).filter(Boolean))]
      : []
    const questions = planned.length > 0 ? planned.slice(0, input.maxSubquestions) : [input.question.trim()]

    const workTokens = ctx.replyTokens(400)
    const workSystem = workerSystem(sourced)
    const workRoom = ctx.room(workTokens, workSystem + workerUser("", "", sourced ? "" : undefined))
    const main = truncateMiddle(input.question, Math.floor(workRoom / 4))
    // Passages are a third of a worker's room at most, so a worker always gets to compare a few.
    const passageTokens = Math.max(40, Math.min(500, Math.floor(workRoom / 3)) - 40)
    const passages = sources
      .flatMap((source) =>
        splitText(source.text, passageTokens).map((text, index, all) => ({
          excerpt: `[${source.id}]${source.title ? ` ${oneLine(source.title, 80)}` : ""}${all.length > 1 ? ` (part ${index + 1} of ${all.length})` : ""}\n${text}`,
          words: keywords(`${source.title ?? ""} ${text}`),
        })),
      )
      .map((passage, order): Passage => ({ ...passage, order }))

    const answers = await ctx.parallel(questions, (question, index) => {
      const asked = truncateMiddle(question, Math.floor(workRoom / 4))
      // The planner fell back to the question itself: there is no larger question to mention.
      const larger = planned.length > 0 ? main : undefined
      const room = workRoom - estimateTokens(asked) - estimateTokens(larger ?? "")
      return ctx.agent("research", `worker ${index + 1}: ${oneLine(question, 60)}`, {
        system: workSystem,
        user: workerUser(
          asked,
          larger,
          sourced
            ? relevant(passages, question, input.question, room)
                .map((passage) => passage.excerpt)
                .join("\n\n")
            : undefined,
        ),
        maxTokens: workTokens,
        temperature: 0.2,
        label: "researcher",
      })
    })
    // Half the parts answered is enough to write something honest; the rest goes under "What is uncertain".
    ctx.quorum("research", answers, Math.ceil(questions.length / 2))

    const maxTokens = ctx.replyTokens(900)
    const system = synthesizerSystem(sourced)
    const room = ctx.room(maxTokens, system + synthesizerUser("", ""))
    const question = truncateMiddle(input.question, Math.floor(room / 4))
    const share = Math.floor((room - estimateTokens(question)) / questions.length) - 1
    const written = await ctx.agent("synthesize", "synthesizer", {
      system,
      user: synthesizerUser(
        question,
        questions
          .map((asked, index) => {
            const answer = answers[index]
            return truncateMiddle(
              `Question: ${asked}\nFinding: ${answer.ok ? answer.text.trim() : "No answer was found."}`,
              share,
            )
          })
          .join("\n\n"),
      ),
      maxTokens,
      temperature: 0.3,
      label: "synthesizer",
    })
    const text = ctx.quorum("synthesize", [written], 1)[0].text.trim()
    return {
      text,
      data: {
        planned: planned.length > 0,
        subquestions: questions.map((asked, index) => ({ question: asked, answered: answers[index].ok })),
        cited: [...new Set(sources.map((source) => source.id))].filter((id) => text.includes(`[${id}]`)),
      },
    }
  },
})

/**
 * The passages to show a worker: the ones that share most words with its question, as many as fit `room`, back
 * in reading order.
 */
function relevant(passages: Passage[], question: string, main: string, room: number) {
  const ranked = (terms: Set<string>) =>
    passages
      .map((passage) => ({ passage, score: shared(terms, passage.words) }))
      .filter((entry) => entry.score > 0)
      .toSorted((a, b) => b.score - a.score || a.passage.order - b.passage.order)
      .map((entry) => entry.passage)
  // Words of the sub-question decide. When it shares none with any passage, the main question's words do,
  // and when those share none either, the opening passages are the best guess left.
  const pool = [ranked(keywords(question)), ranked(keywords(main)), passages].find((list) => list.length > 0) ?? []
  const picked = pool.reduce<{ used: number; passages: Passage[] }>(
    (state, passage) => {
      const cost = estimateTokens(passage.excerpt) + 1
      if (state.passages.length >= PASSAGES || state.used + cost > room) return state
      return { used: state.used + cost, passages: [...state.passages, passage] }
    },
    { used: 0, passages: [] },
  ).passages
  // Too little room for even one passage: a cut one is still better than none.
  if (picked.length === 0)
    return pool.slice(0, 1).map((passage) => ({ ...passage, excerpt: truncateMiddle(passage.excerpt, room) }))
  return picked.toSorted((a, b) => a.order - b.order)
}
