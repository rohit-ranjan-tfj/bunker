import { describe, expect, test } from "bun:test"
import { PERSPECTIVES, TEMPERATURES } from "../src/prompts"
import { ballot, board, byLabel, setup, system, user, voterIndex } from "./fixture"

const COLOURS = { question: "Which colour should the button be?", options: ["red", "green", "blue"] }

describe("vote with options", () => {
  test("the majority wins, and the result carries the tally and the dissent", async () => {
    const picks = ["green", "red", "green", "green", "blue"]
    const context = setup({
      reply: (request) => ballot(picks[voterIndex(request)], 0.6, `Voter ${voterIndex(request) + 1} likes it.`),
    })
    const done = await context.swarm.wait(context.swarm.start({ template: "vote", input: COLOURS, model: "m" }).id)

    expect(done.status).toBe("done")
    expect(board(done)).toEqual(["vote=done[voter 1:done, voter 2:done, voter 3:done, voter 4:done, voter 5:done]"])
    expect(done.result?.data).toEqual({
      answer: "green",
      reason: "Voter 1 likes it.",
      tally: [
        { answer: "green", votes: 3, confidence: 1.8, voters: ["voter 1", "voter 3", "voter 4"] },
        { answer: "red", votes: 1, confidence: 0.6, voters: ["voter 2"] },
        { answer: "blue", votes: 1, confidence: 0.6, voters: ["voter 5"] },
      ],
      dissent: [
        { voter: "voter 2", answer: "red", reason: "Voter 2 likes it." },
        { voter: "voter 5", answer: "blue", reason: "Voter 5 likes it." },
      ],
      voters: { asked: 5, answered: 5 },
    })
    expect(done.result?.text).toBe(
      [
        "green",
        "",
        "3 of 5 voters chose this.",
        "Why: Voter 1 likes it.",
        "",
        "Dissent:",
        '- voter 2 chose "red": Voter 2 likes it.',
        '- voter 5 chose "blue": Voter 5 likes it.',
      ].join("\n"),
    )
  })

  test("a tie in votes goes to the side that is surer in sum", async () => {
    const picks = [
      { answer: "red", confidence: 0.9 },
      { answer: "green", confidence: 0.6 },
      { answer: "red", confidence: 0.2 },
      { answer: "green", confidence: 0.7 },
    ]
    const context = setup({
      reply: (request) => ballot(picks[voterIndex(request)].answer, picks[voterIndex(request)].confidence),
    })
    const done = await context.swarm.wait(
      context.swarm.start({ template: "vote", input: { ...COLOURS, voters: 4 }, model: "m" }).id,
    )
    // Two votes each: green has 1.3 of confidence against red's 1.1.
    expect(done.result?.data).toMatchObject({
      answer: "green",
      tally: [
        { answer: "green", votes: 2, confidence: 1.3 },
        { answer: "red", votes: 2, confidence: 1.1 },
        { answer: "blue", votes: 0, confidence: 0 },
      ],
    })
  })

  test("voters differ by a fixed perspective and temperature, the same on every run", async () => {
    const runOnce = async () => {
      const context = setup({ reply: () => ballot("red") })
      await context.swarm.wait(
        context.swarm.start({ template: "vote", input: { ...COLOURS, voters: 9 }, model: "small" }).id,
      )
      return context.calls
    }
    const calls = await runOnce()
    expect(calls.map((call) => PERSPECTIVES.findIndex((line) => system(call).includes(line)))).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7, 0,
    ])
    expect(calls.map((call) => call.temperature)).toEqual([...TEMPERATURES, TEMPERATURES[0], TEMPERATURES[1]])
    // The ninth voter shares its perspective with the first, but not its temperature.
    expect(new Set(calls.map((call) => `${system(call)} ${call.temperature}`)).size).toBe(9)
    expect(calls.every((call) => call.model === "small" && call.label === "swarm:voter")).toBe(true)
    expect(user(calls[0])).toBe("Question:\nWhich colour should the button be?\n\nOptions:\n- red\n- green\n- blue")
    expect((await runOnce()).map((call) => [call.messages, call.temperature])).toEqual(
      calls.map((call) => [call.messages, call.temperature]),
    )
  })

  test("an answer outside the options is sent back once, then dropped", async () => {
    const context = setup({
      reply: byLabel({
        voter(request) {
          if (voterIndex(request) !== 4) return ballot("red")
          return ballot(request.messages.length > 2 ? "blue" : "purple")
        },
      }),
    })
    const done = await context.swarm.wait(context.swarm.start({ template: "vote", input: COLOURS, model: "m" }).id)
    expect(context.calls.at(-1)?.messages.at(-1)?.content).toBe(
      'Your reply was not valid: answer must be one of "red", "green", "blue". Reply with only the JSON.',
    )
    expect(done.result?.data).toMatchObject({ answer: "red", dissent: [{ voter: "voter 5", answer: "blue" }] })
  })
})

describe("vote quorum", () => {
  const failing = (count: number) =>
    byLabel({ voter: (request) => (voterIndex(request) < count ? "I cannot decide." : ballot("red", 0.5)) })

  test("goes on when more than half of the voters answer", async () => {
    const context = setup({ reply: failing(2) })
    const done = await context.swarm.wait(context.swarm.start({ template: "vote", input: COLOURS, model: "m" }).id)
    expect(done.status).toBe("done")
    expect(board(done)).toEqual(["vote=done[voter 1:failed, voter 2:failed, voter 3:done, voter 4:done, voter 5:done]"])
    expect(done.result?.data).toMatchObject({ answer: "red", voters: { asked: 5, answered: 3 } })
    expect(done.result?.text).toContain("3 of 3 voters chose this; 2 more did not answer.")
  })

  test("fails the run when half or fewer answer", async () => {
    const context = setup({ reply: failing(3) })
    const done = await context.swarm.wait(context.swarm.start({ template: "vote", input: COLOURS, model: "m" }).id)
    expect(done.status).toBe("failed")
    expect(done.error).toBe(
      "The vote step needs 3 of its 5 agents, and only 2 answered. voter 1: There is no JSON in the reply.",
    )
    expect(board(done)).toEqual([
      "vote=failed[voter 1:failed, voter 2:failed, voter 3:failed, voter 4:done, voter 5:done]",
    ])
    expect(done.result).toBeUndefined()
  })

  test("with an even number of voters, half is not enough", async () => {
    const context = setup({ reply: failing(2) })
    const done = await context.swarm.wait(
      context.swarm.start({ template: "vote", input: { ...COLOURS, voters: 4 }, model: "m" }).id,
    )
    expect(done.status).toBe("failed")
  })
})

describe("vote without options", () => {
  const OPEN = { question: "What is the capital of Australia?" }
  const answers = ["Canberra", "Sydney", "The capital is Canberra.", "canberra", "Melbourne"]
  const voter = (request: Parameters<typeof voterIndex>[0]) =>
    ballot(answers[voterIndex(request)], 0.5, `Reason ${voterIndex(request) + 1}.`)

  test("a judge groups the answers that agree, and the largest group wins", async () => {
    const context = setup({
      reply: byLabel({
        voter,
        "vote-judge": () =>
          JSON.stringify({
            groups: [
              { answer: "Sydney", voters: [2] },
              { answer: "Canberra", voters: [1, 3, 4] },
              { answer: "Melbourne", voters: [5] },
            ],
            winner: 2,
          }),
      }),
      limit: () => 2,
    })
    const done = await context.swarm.wait(context.swarm.start({ template: "vote", input: OPEN, model: "m" }).id)

    expect(board(done)).toEqual([
      "vote=done[voter 1:done, voter 2:done, voter 3:done, voter 4:done, voter 5:done]",
      "judge=done[judge:done]",
    ])
    // The judge sees every answer, numbered, and the stage appears on the board before it starts.
    expect(user(context.calls[5])).toBe(
      [
        "Question:",
        "What is the capital of Australia?",
        "",
        "Answers:",
        "1. Canberra (confidence 0.5: Reason 1.)",
        "2. Sydney (confidence 0.5: Reason 2.)",
        "3. The capital is Canberra. (confidence 0.5: Reason 3.)",
        "4. canberra (confidence 0.5: Reason 4.)",
        "5. Melbourne (confidence 0.5: Reason 5.)",
      ].join("\n"),
    )
    expect(
      context.states().some((state) => board(state)[1] === "judge=queued[]" && board(state)[0].includes("running")),
    ).toBe(true)
    expect(done.result?.data).toEqual({
      answer: "Canberra",
      reason: "Reason 1.",
      tally: [
        { answer: "Canberra", votes: 3, confidence: 1.5, voters: ["voter 1", "voter 3", "voter 4"] },
        { answer: "Sydney", votes: 1, confidence: 0.5, voters: ["voter 2"] },
        { answer: "Melbourne", votes: 1, confidence: 0.5, voters: ["voter 5"] },
      ],
      dissent: [
        { voter: "voter 2", answer: "Sydney", reason: "Reason 2." },
        { voter: "voter 5", answer: "Melbourne", reason: "Reason 5." },
      ],
      voters: { asked: 5, answered: 5 },
    })
  })

  test("the count decides, not the judge's pick; the pick only breaks a full tie", async () => {
    const judged = (winner: number) =>
      byLabel({
        voter,
        "vote-judge": () =>
          JSON.stringify({
            groups: [
              { answer: "Sydney", voters: [2] },
              { answer: "Melbourne", voters: [5] },
              { answer: "Canberra", voters: [1, 3, 4] },
            ],
            winner,
          }),
      })
    const outvoted = setup({ reply: judged(1) })
    const first = await outvoted.swarm.wait(outvoted.swarm.start({ template: "vote", input: OPEN, model: "m" }).id)
    expect(first.result?.data).toMatchObject({ answer: "Canberra" })

    const tied = setup({ reply: judged(2) })
    const second = await tied.swarm.wait(
      tied.swarm.start({ template: "vote", input: { ...OPEN, voters: 2 }, model: "m" }).id,
    )
    // Two voters, one vote each at equal confidence: here the judge's pick settles it.
    expect(second.result?.data).toMatchObject({ answer: "Sydney" })
  })

  test("a sloppy judge cannot lose or double a ballot", async () => {
    const context = setup({
      reply: byLabel({
        voter,
        // Voter 1 twice, a voter 9 that does not exist, and voters 2 and 5 forgotten.
        "vote-judge": () =>
          JSON.stringify({
            groups: [
              { answer: "Canberra", voters: [1, 1, 3, 9] },
              { answer: "Canberra again", voters: [1, 4] },
              { answer: "Nobody", voters: [] },
            ],
            winner: 7,
          }),
      }),
    })
    const done = await context.swarm.wait(context.swarm.start({ template: "vote", input: OPEN, model: "m" }).id)
    expect(done.result?.data).toMatchObject({
      answer: "Canberra",
      tally: [
        { answer: "Canberra", votes: 2, voters: ["voter 1", "voter 3"] },
        { answer: "Canberra again", votes: 1, voters: ["voter 4"] },
        { answer: "Sydney", votes: 1, voters: ["voter 2"] },
        { answer: "Melbourne", votes: 1, voters: ["voter 5"] },
      ],
    })
  })

  test("the judge numbers only the voters that answered", async () => {
    const context = setup({
      reply: byLabel({
        voter: (request) => (voterIndex(request) === 0 ? "no" : voter(request)),
        "vote-judge": () => JSON.stringify({ groups: [{ answer: "Canberra", voters: [2, 3] }], winner: 1 }),
      }),
    })
    const done = await context.swarm.wait(context.swarm.start({ template: "vote", input: OPEN, model: "m" }).id)
    expect(user(context.calls.at(-1)!)).toContain("Answers:\n1. Sydney (confidence 0.5: Reason 2.)\n2. The capital")
    expect(done.result?.data).toMatchObject({
      answer: "Canberra",
      tally: [{ voters: ["voter 3", "voter 4"] }, { voters: ["voter 2"] }, { voters: ["voter 5"] }],
      voters: { asked: 5, answered: 4 },
    })
  })

  test("fewer than two options is an open question", async () => {
    const context = setup({
      reply: byLabel({
        voter,
        "vote-judge": () => JSON.stringify({ groups: [{ answer: "Canberra", voters: [1, 2, 3] }], winner: 1 }),
      }),
    })
    // Trimmed and without repeats, these three are one option, which is nothing to choose between.
    const options = ["Canberra", " Canberra ", ""]
    const done = await context.swarm.wait(
      context.swarm.start({ template: "vote", input: { ...OPEN, options, voters: 3 }, model: "m" }).id,
    )
    expect(board(done).map((line) => line.split("=")[0])).toEqual(["vote", "judge"])
    expect(context.calls[0].schema?.properties?.answer).toEqual({ type: "string" })
  })
})
