import { describe, expect, test } from "bun:test"
import { templates } from "../src/templates"
import type { Run } from "../src/types"
import { ballot, byLabel, setup } from "./fixture"

const named = (name: string) => {
  const found = templates.find((template) => template.name === name)
  if (!found) throw new Error(`no template ${name}`)
  return found
}
const shapeOf = (run: Run) => ({
  agents: run.stages.reduce((sum, stage) => sum + stage.agents.length, 0),
  stages: run.stages.length,
})

describe("template metadata", () => {
  test("lists the five templates with what a form needs", () => {
    expect(templates.map((template) => [template.name, template.title, template.needsSessions])).toEqual([
      ["vote", "Vote", false],
      ["mapReduce", "Map and reduce", false],
      ["draftCritiqueRevise", "Draft, critique, revise", false],
      ["research", "Research", false],
      ["exploreThenImplement", "Explore, then implement", true],
    ])
    expect(
      templates.every((template) => template.description.length > 20 && !template.description.includes("\n")),
    ).toBe(true)
    expect(
      templates.map((template) =>
        template.fields.map((field) => `${field.name}:${field.type}${field.required ? "!" : ""}`).join(" "),
      ),
    ).toEqual([
      "question:longtext! options:strings voters:integer",
      "items:documents! map:longtext! reduce:longtext!",
      "task:longtext! critics:integer rounds:integer",
      "question:longtext! sources:documents maxSubquestions:integer",
      "task:longtext! directory:directory! explorers:integer",
    ])
    expect(templates.every((template) => template.fields.every((field) => field.label.length > 0))).toBe(true)
  })

  test("every integer field has a default inside its bounds", () => {
    const integers = templates.flatMap((template) => template.fields.filter((field) => field.type === "integer"))
    expect(integers.map((field) => [field.name, field.default, field.min, field.max])).toEqual([
      ["voters", 5, 1, 15],
      ["critics", 3, 1, 8],
      ["rounds", 1, 1, 3],
      ["maxSubquestions", 4, 1, 8],
      ["explorers", 3, 1, 5],
    ])
  })

  test("fills in defaults and drops what a template does not know", () => {
    expect(named("vote").parse({ question: "Why?", options: null, colour: "red" })).toEqual({
      question: "Why?",
      voters: 5,
    })
    expect(named("draftCritiqueRevise").parse({ task: "Write.", rounds: 2 })).toEqual({
      task: "Write.",
      critics: 3,
      rounds: 2,
    })
    expect(named("research").parse({ question: "Why?" })).toEqual({ question: "Why?", maxSubquestions: 4 })
    expect(named("exploreThenImplement").parse({ task: "Fix.", directory: "/p" })).toEqual({
      task: "Fix.",
      directory: "/p",
      explorers: 3,
    })
  })

  test("says what is wrong with an input, field by field", () => {
    const parse = (name: string, input: unknown) => () => named(name).parse(input)
    expect(parse("vote", { question: "Why?", voters: 0 })).toThrow("voters must be at least 1.")
    expect(parse("vote", { question: "Why?", voters: 2.5 })).toThrow("voters must be a whole number.")
    expect(parse("vote", { question: "Why?", options: ["a", 2] })).toThrow("options[1] must be a string.")
    expect(parse("mapReduce", { items: [{ id: "a" }], map: "x", reduce: "" })).toThrow(
      '"items[0].text" is missing. Then combine is empty.',
    )
    expect(parse("exploreThenImplement", { task: "Fix." })).toThrow("Project folder is required.")
    expect(parse("research", [])).toThrow("The input must be an object.")
    expect(parse("research", { question: "Why?" })).not.toThrow()
  })
})

describe("estimates", () => {
  test("give agents, stages and rounds of calls for the limit", () => {
    expect(named("vote").estimate({ question: "Why?", options: ["a", "b"] }, 2)).toEqual({
      agents: 5,
      stages: 1,
      waves: 3,
    })
    expect(named("vote").estimate({ question: "Why?", voters: 7 }, 4)).toEqual({ agents: 8, stages: 2, waves: 3 })
    expect(named("draftCritiqueRevise").estimate({ task: "Write.", critics: 4, rounds: 2 }, 2)).toEqual({
      agents: 11,
      stages: 5,
      waves: 7,
    })
    expect(named("research").estimate({ question: "Why?" }, 8)).toEqual({ agents: 6, stages: 3, waves: 3 })
    expect(named("exploreThenImplement").estimate({ task: "Fix.", directory: "/p", explorers: 5 }, 2)).toEqual({
      agents: 7,
      stages: 3,
      waves: 5,
    })
  })

  test("work from a half-filled form without throwing", () => {
    expect(named("vote").estimate({}, 4)).toEqual({ agents: 6, stages: 2, waves: 3 })
    expect(named("vote").estimate(undefined, 0)).toEqual({ agents: 6, stages: 2, waves: 6 })
    expect(named("vote").estimate({ voters: "many" }, 4)).toEqual({ agents: 6, stages: 2, waves: 3 })
    expect(named("mapReduce").estimate({ items: "none yet" }, 4)).toEqual({ agents: 1, stages: 2, waves: 1 })
    expect(named("research").estimate(null, 1)).toEqual({ agents: 6, stages: 3, waves: 6 })
  })

  test("match what a run really does", async () => {
    const host = { runSession: async () => ({ text: "Text." }) }
    const reply = byLabel({
      voter: () => ballot("a"),
      "vote-judge": () => JSON.stringify({ groups: [{ answer: "a", voters: [1, 2, 3, 4, 5, 6, 7] }], winner: 1 }),
      drafter: () => "Draft.",
      critic: () => JSON.stringify({ problems: ["One."], suggestions: [] }),
      reviser: () => "Better.",
      "plan-judge": () => "The plan.",
    })
    const cases = [
      { template: "vote", input: { question: "Why?", options: ["a", "b"] } },
      { template: "vote", input: { question: "Why?", voters: 7 } },
      { template: "draftCritiqueRevise", input: { task: "Write.", critics: 4, rounds: 2 } },
      { template: "exploreThenImplement", input: { task: "Fix.", directory: "/p", explorers: 4 } },
    ]
    const context = setup({ reply, ...host })
    const runs = await Promise.all(
      cases.map((entry) => context.swarm.wait(context.swarm.start({ ...entry, model: "m" }).id)),
    )
    expect(runs.map((run) => run.status)).toEqual(["done", "done", "done", "done"])
    expect(runs.map(shapeOf)).toEqual(
      cases.map((entry) => {
        const estimate = named(entry.template).estimate(entry.input, 4)
        return { agents: estimate.agents, stages: estimate.stages }
      }),
    )
  })

  test("count the parts and reduce levels of a mapReduce at the given context size", async () => {
    const filler = (length: number) => "padding ".repeat(Math.ceil(length / 8)).slice(0, length)
    const input = {
      items: [
        {
          id: "big",
          text: Array.from({ length: 30 }, (_, index) => `Paragraph ${index}. ${filler(300)}`).join("\n\n"),
        },
        ...Array.from({ length: 6 }, (_, index) => ({ id: `s${index}`, text: `Short text ${index}.` })),
      ],
      map: "List the facts.",
      reduce: "Write one summary.",
    }
    const sizes = [2048, 8192]
    const runs = await Promise.all(
      sizes.map((contextTokens) => {
        const context = setup({
          // Replies of half the size they may have, which is what the estimate assumes.
          reply: (request) => filler(((request.maxTokens ?? 0) * 3.5) / 2),
          contextTokens: () => contextTokens,
        })
        return context.swarm.wait(context.swarm.start({ template: "mapReduce", input, model: "m" }).id)
      }),
    )
    expect(runs.map((run) => run.status)).toEqual(["done", "done"])
    // In the small context the big text is cut into three parts and the notes need three levels.
    expect(runs.map((run) => run.stages.map((stage) => stage.agents.length))).toEqual([
      [9, 3, 2, 1],
      [7, 1],
    ])
    expect(sizes.map((contextTokens) => named("mapReduce").estimate(input, 4, contextTokens))).toEqual([
      { agents: 15, stages: 4, waves: 6 },
      { agents: 8, stages: 2, waves: 3 },
    ])
    // Smaller still, and there is more of everything. Where the text is cut depends on its paragraphs, so
    // from here the estimate is close to a real run, not equal to it.
    expect(named("mapReduce").estimate(input, 4, 1024)).toEqual({ agents: 30, stages: 5, waves: 9 })
    // Without a context size the estimate assumes 8192 tokens.
    expect(named("mapReduce").estimate(input, 4)).toEqual({ agents: 8, stages: 2, waves: 3 })
  })
})
