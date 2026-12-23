import { describe, expect, test } from "bun:test"
import { LENSES, TEMPERATURES } from "../src/prompts"
import type { CompleteRequest } from "../src/types"
import { board, byLabel, promptTokens, setup, system, user } from "./fixture"

const TASK = { task: "Write a welcome note for new volunteers." }

const lensOf = (request: CompleteRequest) =>
  LENSES.find((lens) => system(request).includes(`only: ${lens.name}.`))?.name
const critique = (problems: string[], suggestions: string[]) => JSON.stringify({ problems, suggestions })

describe("draftCritiqueRevise", () => {
  test("drafts, has each critic look through its own lens, then revises with their points", async () => {
    const context = setup({
      reply: byLabel({
        drafter: () => "Welcome! We are glad you are here.",
        critic: (request) =>
          critique(
            [`The ${lensOf(request)} is off.`],
            lensOf(request) === "clarity" ? [] : [`Fix the ${lensOf(request)}.`],
          ),
        reviser: () => "  Welcome, volunteers! Here is what happens on your first day.\n",
      }),
    })
    const done = await context.swarm.wait(
      context.swarm.start({ template: "draftCritiqueRevise", input: TASK, model: "m" }).id,
    )

    expect(done.status).toBe("done")
    expect(board(done)).toEqual([
      "draft=done[drafter:done]",
      "critique 1=done[critic: correctness:done, critic: clarity:done, critic: completeness:done]",
      "revise 1=done[reviser:done]",
    ])
    expect(context.calls.map((call) => call.label)).toEqual([
      "swarm:drafter",
      "swarm:critic",
      "swarm:critic",
      "swarm:critic",
      "swarm:reviser",
    ])
    expect(user(context.calls[0])).toBe("Task:\nWrite a welcome note for new volunteers.")
    // Critics see the task and the draft, and differ by lens and by temperature.
    const critics = context.calls.slice(1, 4)
    expect(critics.map(lensOf)).toEqual(["correctness", "clarity", "completeness"])
    expect(critics.map((call) => call.temperature)).toEqual(TEMPERATURES.slice(0, 3))
    expect(
      critics.every((call) => user(call) === `${user(context.calls[0])}\n\nDraft:\nWelcome! We are glad you are here.`),
    ).toBe(true)
    expect(user(context.calls[4])).toBe(
      [
        "Task:",
        "Write a welcome note for new volunteers.",
        "",
        "Draft:",
        "Welcome! We are glad you are here.",
        "",
        "Reviewers' points:",
        "- (correctness) Problem: The correctness is off.",
        "- (correctness) Fix: Fix the correctness.",
        "- (clarity) Problem: The clarity is off.",
        "- (completeness) Problem: The completeness is off.",
        "- (completeness) Fix: Fix the completeness.",
      ].join("\n"),
    )
    expect(done.result).toEqual({
      text: "Welcome, volunteers! Here is what happens on your first day.",
      data: {
        rounds: 1,
        critiques: [
          {
            round: 1,
            lens: "correctness",
            problems: ["The correctness is off."],
            suggestions: ["Fix the correctness."],
          },
          { round: 1, lens: "clarity", problems: ["The clarity is off."], suggestions: [] },
          {
            round: 1,
            lens: "completeness",
            problems: ["The completeness is off."],
            suggestions: ["Fix the completeness."],
          },
        ],
      },
    })
  })

  test("the board shows every stage from the start, and they fill in order", async () => {
    const context = setup({
      reply: byLabel({
        drafter: () => "Draft.",
        critic: () => critique(["Too short."], []),
        reviser: () => "Longer draft.",
      }),
      limit: () => 2,
    })
    await context.swarm.wait(
      context.swarm.start({ template: "draftCritiqueRevise", input: { ...TASK, critics: 2 }, model: "m" }).id,
    )
    const boards = context.states().map((state) => board(state).join(" | "))
    expect(boards).toContain("draft=queued[] | critique 1=queued[] | revise 1=queued[]")
    expect(boards).toContain("draft=running[drafter:running] | critique 1=queued[] | revise 1=queued[]")
    expect(boards).toContain(
      "draft=done[drafter:done] | critique 1=running[critic: correctness:running, critic: clarity:running] | revise 1=queued[]",
    )
    expect(boards).toContain(
      "draft=done[drafter:done] | critique 1=done[critic: correctness:done, critic: clarity:done] | revise 1=running[reviser:running]",
    )
  })

  test("each further round critiques the revision before it", async () => {
    const context = setup({
      reply: byLabel({
        drafter: () => "Version 1.",
        critic: (request) => critique([`Seen: ${user(request).split("Draft:\n")[1]}`], []),
        reviser: (request) => `Version ${Number(user(request).match(/Draft:\nVersion (\d)/)?.[1]) + 1}.`,
      }),
    })
    const done = await context.swarm.wait(
      context.swarm.start({ template: "draftCritiqueRevise", input: { ...TASK, critics: 1, rounds: 3 }, model: "m" })
        .id,
    )
    expect(board(done).map((line) => line.split("=")[0])).toEqual([
      "draft",
      "critique 1",
      "revise 1",
      "critique 2",
      "revise 2",
      "critique 3",
      "revise 3",
    ])
    expect(done.result?.text).toBe("Version 4.")
    expect(done.result?.data).toMatchObject({
      rounds: 3,
      critiques: [
        { round: 1, problems: ["Seen: Version 1."] },
        { round: 2, problems: ["Seen: Version 2."] },
        { round: 3, problems: ["Seen: Version 3."] },
      ],
    })
  })

  test("goes on with the critics that answered", async () => {
    const context = setup({
      reply: byLabel({
        drafter: () => "Draft.",
        critic(request) {
          if (lensOf(request) !== "completeness") return "Looks fine to me!"
          return critique(["Nothing about parking."], ["Say where to park."])
        },
        reviser: () => "Draft, with parking.",
      }),
    })
    const done = await context.swarm.wait(
      context.swarm.start({ template: "draftCritiqueRevise", input: TASK, model: "m" }).id,
    )
    expect(done.status).toBe("done")
    expect(board(done)[1]).toBe(
      "critique 1=done[critic: correctness:failed, critic: clarity:failed, critic: completeness:done]",
    )
    expect(user(context.calls.at(-1)!)).toContain(
      "Reviewers' points:\n- (completeness) Problem: Nothing about parking.\n- (completeness) Fix: Say where to park.",
    )
    expect(done.result?.text).toBe("Draft, with parking.")
  })

  test("fails when no critic answers, and when the drafter does not", async () => {
    const silent = setup({ reply: byLabel({ drafter: () => "Draft.", critic: () => "Looks fine to me!" }) })
    const first = await silent.swarm.wait(
      silent.swarm.start({ template: "draftCritiqueRevise", input: TASK, model: "m" }).id,
    )
    expect(first.status).toBe("failed")
    expect(first.error).toBe(
      "The critique 1 step needs 1 of its 3 agents, and only 0 answered. critic: correctness: There is no JSON in the reply.",
    )
    expect(board(first)).toEqual([
      "draft=done[drafter:done]",
      "critique 1=failed[critic: correctness:failed, critic: clarity:failed, critic: completeness:failed]",
      "revise 1=skipped[]",
    ])

    const blank = setup({ reply: byLabel({ drafter: () => "" }) })
    const second = await blank.swarm.wait(
      blank.swarm.start({ template: "draftCritiqueRevise", input: TASK, model: "m" }).id,
    )
    expect(second.error).toBe("The draft step failed. drafter: The reply was empty.")
    expect(board(second)).toEqual(["draft=failed[drafter:failed]", "critique 1=skipped[]", "revise 1=skipped[]"])
  })

  test("keeps the draft when the critics find nothing, and leaves the later stages unused", async () => {
    const context = setup({
      reply: byLabel({ drafter: () => "A fine draft.", critic: () => critique([], []) }),
    })
    const done = await context.swarm.wait(
      context.swarm.start({ template: "draftCritiqueRevise", input: { ...TASK, rounds: 2 }, model: "m" }).id,
    )
    expect(done.status).toBe("done")
    expect(done.result).toMatchObject({ text: "A fine draft.", data: { rounds: 0 } })
    expect(context.calls.length).toBe(4)
    expect(board(done)).toEqual([
      "draft=done[drafter:done]",
      "critique 1=done[critic: correctness:done, critic: clarity:done, critic: completeness:done]",
      "revise 1=skipped[]",
      "critique 2=skipped[]",
      "revise 2=skipped[]",
    ])
  })

  test("uses a different lens for each of up to eight critics, and cuts long lists of points", async () => {
    const many = Array.from({ length: 9 }, (_, index) => `Point ${index + 1}.`)
    const context = setup({
      reply: byLabel({ drafter: () => "Draft.", critic: () => critique(many, many), reviser: () => "Better." }),
      limit: () => 8,
    })
    const done = await context.swarm.wait(
      context.swarm.start({ template: "draftCritiqueRevise", input: { ...TASK, critics: 8 }, model: "m" }).id,
    )
    expect(context.calls.slice(1, 9).map(lensOf)).toEqual(LENSES.map((lens) => lens.name))
    expect(done.result?.data).toMatchObject({
      critiques: Array.from({ length: 8 }, () => ({ problems: many.slice(0, 5) })),
    })
  })

  test("cuts a long task and a long draft to fit a small context", async () => {
    const context = setup({
      reply: byLabel({
        drafter: () => `Opening. ${"A long sentence in the draft. ".repeat(300)}Closing.`,
        critic: () => critique(["Too long."], ["Cut it."]),
        reviser: () => "Short.",
      }),
      contextTokens: () => 2048,
    })
    const done = await context.swarm.wait(
      context.swarm.start({
        template: "draftCritiqueRevise",
        input: { task: `Summarise this. ${"Background detail. ".repeat(600)}Keep it short.` },
        model: "m",
      }).id,
    )
    expect(done.status).toBe("done")
    expect(context.calls.every((call) => promptTokens(call) <= 2048 - (call.maxTokens ?? 0) - 256)).toBe(true)
    expect(context.calls.every((call) => user(call).includes("characters left out here to fit"))).toBe(true)
    expect(user(context.calls.at(-1)!)).toContain("Reviewers' points:\n- (correctness) Problem: Too long.")
  })
})
