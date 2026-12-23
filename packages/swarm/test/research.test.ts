import { describe, expect, test } from "bun:test"
import { board, byLabel, promptTokens, setup, system, user } from "./fixture"

const SOURCES = [
  { id: "tides", title: "Tides", text: "Tides are caused by the gravity of the moon pulling on the ocean." },
  { id: "bread", title: "Baking bread", text: "Bread rises because yeast produces carbon dioxide in the dough." },
  { id: "volcano", title: "Volcanoes", text: "Volcanoes erupt when magma pushes up through the crust." },
]
const QUESTION = "How do the moon and yeast each do their work?"
const plan = (...subquestions: string[]) => JSON.stringify({ subquestions })

describe("research with sources", () => {
  test("plans, answers each part from the sources that match it, and writes one cited answer", async () => {
    const context = setup({
      reply: byLabel({
        planner: () => plan("What causes tides?", "Why does bread rise?"),
        researcher: (request) =>
          user(request).includes("What causes tides?") ? "The moon's gravity [tides]." : "Yeast makes gas [bread].",
        synthesizer: () =>
          "The moon moves the sea [tides]; yeast lifts the dough [bread].\n\nWhat is uncertain\nHow strong each effect is.",
      }),
    })
    const done = await context.swarm.wait(
      context.swarm.start({ template: "research", input: { question: QUESTION, sources: SOURCES }, model: "m" }).id,
    )

    expect(done.status).toBe("done")
    expect(board(done)).toEqual([
      "plan=done[planner:done]",
      "research=done[worker 1: What causes tides?:done, worker 2: Why does bread rise?:done]",
      "synthesize=done[synthesizer:done]",
    ])
    // The planner sees what sources there are, by title.
    expect(user(context.calls[0])).toBe(
      `Question:\n${QUESTION}\n\nSources:\n[tides] Tides\n[bread] Baking bread\n[volcano] Volcanoes`,
    )
    expect(system(context.calls[0])).toContain("at most 4 smaller questions")
    // Each worker gets only the source that shares words with its sub-question.
    expect(user(context.calls[1])).toBe(
      [
        "Question:",
        "What causes tides?",
        "",
        "It is one part of this larger question:",
        QUESTION,
        "",
        "Source excerpts:",
        "[tides] Tides",
        "Tides are caused by the gravity of the moon pulling on the ocean.",
      ].join("\n"),
    )
    expect(user(context.calls[2])).toContain("Source excerpts:\n[bread] Baking bread\nBread rises because yeast")
    expect(user(context.calls[2])).not.toContain("[tides]")
    expect(system(context.calls[1])).toContain("using only the source excerpts")
    expect(user(context.calls[3])).toBe(
      [
        "Main question:",
        QUESTION,
        "",
        "Findings:",
        "Question: What causes tides?",
        "Finding: The moon's gravity [tides].",
        "",
        "Question: Why does bread rise?",
        "Finding: Yeast makes gas [bread].",
      ].join("\n"),
    )
    expect(system(context.calls[3])).toContain('"What is uncertain"')
    expect(done.result).toEqual({
      text: "The moon moves the sea [tides]; yeast lifts the dough [bread].\n\nWhat is uncertain\nHow strong each effect is.",
      data: {
        planned: true,
        subquestions: [
          { question: "What causes tides?", answered: true },
          { question: "Why does bread rise?", answered: true },
        ],
        cited: ["tides", "bread"],
      },
    })
  })

  test("the board shows the three stages from the start and the workers side by side", async () => {
    const context = setup({
      reply: byLabel({
        planner: () => plan("What causes tides?", "Why does bread rise?"),
        researcher: () => "A finding.",
        synthesizer: () => "An answer.",
      }),
    })
    await context.swarm.wait(
      context.swarm.start({ template: "research", input: { question: QUESTION, sources: SOURCES }, model: "m" }).id,
    )
    const boards = context.states().map((state) => board(state).join(" | "))
    expect(boards).toContain("plan=running[planner:running] | research=queued[] | synthesize=queued[]")
    expect(boards).toContain(
      "plan=done[planner:done] | research=running[worker 1: What causes tides?:running, worker 2: Why does bread rise?:running] | synthesize=queued[]",
    )
  })

  test("picks the passages of a long source that share words with the question, within the budget", async () => {
    const paragraphs = Array.from({ length: 40 }, (_, index) =>
      index === 23
        ? `Paragraph 23 is the one about the zebra, which grazes on grass all day. ${"More on grazing. ".repeat(12)}`
        : `Paragraph ${index} says something general about the savanna. ${"Sun, dust and wind. ".repeat(12)}`,
    )
    const context = setup({
      reply: byLabel({
        planner: () => plan("What does a zebra eat?"),
        researcher: () => "Grass [savanna].",
        synthesizer: () => "Grass [savanna].\n\nWhat is uncertain\nNothing.",
      }),
      contextTokens: () => 2048,
    })
    const done = await context.swarm.wait(
      context.swarm.start({
        template: "research",
        input: { question: "What do animals eat?", sources: [{ id: "savanna", text: paragraphs.join("\n\n") }] },
        model: "m",
      }).id,
    )
    const worker = user(context.calls[1])
    expect(done.status).toBe("done")
    expect(worker).toContain("Paragraph 23 is the one about the zebra")
    expect(worker).not.toContain("Paragraph 0 says")
    expect(worker).toMatch(/\[savanna\] \(part \d+ of \d+\)\n/)
    expect(worker.match(/\[savanna\]/g)?.length).toBe(1)
    expect(context.calls.every((call) => promptTokens(call) <= 2048 - (call.maxTokens ?? 0) - 256)).toBe(true)
  })

  test("shows at most six passages, the best matches, in reading order", async () => {
    const sources = Array.from({ length: 10 }, (_, index) => ({
      id: `n${index}`,
      // The later notes share more words with the question, so they rank higher.
      text: `Note ${index}. The otter swims.${index >= 5 ? " An otter eats fish, as its keeper knows." : ""}`,
    }))
    const context = setup({
      reply: byLabel({
        planner: () => plan("What does the otter keeper say about fish?"),
        researcher: () => "Fish.",
        synthesizer: () => "Fish.",
      }),
    })
    await context.swarm.wait(
      context.swarm.start({ template: "research", input: { question: "Otters?", sources }, model: "m" }).id,
    )
    expect([...user(context.calls[1]).matchAll(/\[(n\d)\]/g)].map((match) => match[1])).toEqual([
      "n0",
      "n5",
      "n6",
      "n7",
      "n8",
      "n9",
    ])
  })

  test("falls back to the main question's words, then to the opening passages", async () => {
    const context = setup({
      reply: byLabel({
        planner: () => plan("Qu'est-ce que c'est?", "Et alors?"),
        researcher: () => "Unclear.",
        synthesizer: () => "Unclear.",
      }),
    })
    await context.swarm.wait(
      context.swarm.start({
        template: "research",
        input: { question: "Tell me about yeast.", sources: SOURCES },
        model: "m",
      }).id,
    )
    expect(user(context.calls[1])).toContain("Source excerpts:\n[bread] Baking bread")
    expect(user(context.calls[1])).not.toContain("[tides]")

    const nothing = setup({
      reply: byLabel({ planner: () => plan("Et alors?"), researcher: () => "Unclear.", synthesizer: () => "Unclear." }),
    })
    await nothing.swarm.wait(
      nothing.swarm.start({ template: "research", input: { question: "Hm?", sources: SOURCES }, model: "m" }).id,
    )
    expect([...user(nothing.calls[1]).matchAll(/\[(\w+)\]/g)].map((match) => match[1])).toEqual([
      "tides",
      "bread",
      "volcano",
    ])
  })
})

describe("research without sources", () => {
  test("workers answer from what they know and are told to say when unsure", async () => {
    const context = setup({
      reply: byLabel({
        planner: () => plan("What causes tides?", "Why does bread rise?"),
        researcher: () => "Not sure: the details.",
        synthesizer: () => "An answer.\n\nWhat is uncertain\nThe details.",
      }),
    })
    const done = await context.swarm.wait(
      context.swarm.start({ template: "research", input: { question: QUESTION }, model: "m" }).id,
    )
    expect(user(context.calls[0])).toBe(`Question:\n${QUESTION}`)
    expect(system(context.calls[0])).not.toContain("sources")
    expect(system(context.calls[1])).toContain('write "Not sure:"')
    expect(user(context.calls[1])).toBe(
      `Question:\nWhat causes tides?\n\nIt is one part of this larger question:\n${QUESTION}`,
    )
    expect(system(context.calls[3])).not.toContain("source ids")
    expect(done.result?.data).toMatchObject({ cited: [] })
  })

  test("keeps to the limit of sub-questions and drops repeats and blanks", async () => {
    const context = setup({
      reply: byLabel({
        planner: () => plan("One?", " One? ", "", "Two?", "Three?", "Four?"),
        researcher: () => "A finding.",
        synthesizer: () => "An answer.",
      }),
    })
    const done = await context.swarm.wait(
      context.swarm.start({ template: "research", input: { question: QUESTION, maxSubquestions: 2 }, model: "m" }).id,
    )
    expect(system(context.calls[0])).toContain("at most 2 smaller questions")
    expect(board(done)[1]).toBe("research=done[worker 1: One?:done, worker 2: Two?:done]")
  })

  test("researches the question as it stands when the planner fails", async () => {
    const context = setup({
      reply: byLabel({
        planner: () => "Let me think about how to split this...",
        researcher: () => "A direct answer.",
        synthesizer: () => "A direct answer.\n\nWhat is uncertain\nMuch.",
      }),
    })
    const done = await context.swarm.wait(
      context.swarm.start({ template: "research", input: { question: QUESTION }, model: "m" }).id,
    )
    expect(done.status).toBe("done")
    expect(board(done)).toEqual([
      "plan=failed[planner:failed]",
      `research=done[worker 1: ${QUESTION}:done]`,
      "synthesize=done[synthesizer:done]",
    ])
    // Two tries at a plan, then one worker on the whole question, with no larger question to point at.
    expect(context.calls.map((call) => call.label)).toEqual([
      "swarm:planner",
      "swarm:planner",
      "swarm:researcher",
      "swarm:synthesizer",
    ])
    expect(user(context.calls[2])).toBe(`Question:\n${QUESTION}`)
    expect(done.result?.data).toMatchObject({ planned: false, subquestions: [{ question: QUESTION, answered: true }] })
  })

  test("goes on when half of the workers answer, and tells the synthesizer what is missing", async () => {
    const failing = (count: number) =>
      byLabel({
        planner: () => plan("Q1?", "Q2?", "Q3?", "Q4?"),
        researcher(request) {
          if (Number(user(request).match(/Question:\nQ(\d)/)?.[1]) <= count) throw new Error("engine hiccup")
          return "Found it."
        },
        synthesizer: () => "A partial answer.",
      })

    const half = setup({ reply: failing(2) })
    const done = await half.swarm.wait(
      half.swarm.start({ template: "research", input: { question: QUESTION }, model: "m" }).id,
    )
    expect(done.status).toBe("done")
    expect(user(half.calls.at(-1)!)).toContain(
      "Question: Q1?\nFinding: No answer was found.\n\nQuestion: Q2?\nFinding: No answer was found.\n\nQuestion: Q3?\nFinding: Found it.",
    )
    expect(done.result?.data).toMatchObject({
      subquestions: [{ answered: false }, { answered: false }, { answered: true }, { answered: true }],
    })

    const fewer = setup({ reply: failing(3) })
    const failed = await fewer.swarm.wait(
      fewer.swarm.start({ template: "research", input: { question: QUESTION }, model: "m" }).id,
    )
    expect(failed.status).toBe("failed")
    expect(failed.error).toBe(
      "The research step needs 2 of its 4 agents, and only 1 answered. worker 1: Q1?: engine hiccup",
    )
    expect(board(failed)[2]).toBe("synthesize=skipped[]")
  })
})
