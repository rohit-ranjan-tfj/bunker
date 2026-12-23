import { describe, expect, test } from "bun:test"
import type { CompleteRequest, Run } from "../src/types"
import { board, byLabel, promptTokens, setup, system, user } from "./fixture"

const ITEMS = [
  { id: "a", title: "Alpha  meeting", text: "Alpha decided to ship on Monday." },
  { id: "b", text: "Beta decided to hire two people." },
  { id: "c", title: "Gamma", text: "Gamma talked about the weather." },
]
const INPUT = { items: ITEMS, map: "List the decisions.", reduce: "Write one list of all decisions." }

/** The source ids a prompt mentions, in order, each once. */
const cited = (text: string) => [...new Set([...text.matchAll(/\[(\w+)\]/g)].map((match) => match[1]))]
const within = (call: CompleteRequest, contextTokens: number) =>
  promptTokens(call) <= contextTokens - (call.maxTokens ?? 0) - 256
const stage = (run: Run, name: string) => run.stages.find((entry) => entry.name === name)

describe("mapReduce", () => {
  test("maps every text, then reduces the notes into one text that cites its sources", async () => {
    const context = setup({
      reply: byLabel({
        map(request) {
          if (user(request).includes("Alpha decided")) return "Ship on Monday."
          if (user(request).includes("Beta decided")) return "Hire two people.\n"
          return "Nothing relevant."
        },
        reduce: () => "Decisions: ship on Monday [a], hire two people [b].",
      }),
    })
    const done = await context.swarm.wait(context.swarm.start({ template: "mapReduce", input: INPUT, model: "m" }).id)

    expect(done.status).toBe("done")
    expect(board(done)).toEqual(["map=done[map: a:done, map: b:done, map: c:done]", "reduce 1=done[reducer:done]"])
    expect(context.calls.slice(0, 3).map(user)).toEqual([
      "Instruction:\nList the decisions.\n\nSource [a] Alpha meeting:\nAlpha decided to ship on Monday.",
      "Instruction:\nList the decisions.\n\nSource [b]:\nBeta decided to hire two people.",
      "Instruction:\nList the decisions.\n\nSource [c] Gamma:\nGamma talked about the weather.",
    ])
    // Each note carries its source id; the note that found nothing is left out.
    expect(user(context.calls[3])).toBe(
      "Instruction:\nWrite one list of all decisions.\n\nNotes:\n[a] Ship on Monday.\n\n[b] Hire two people.",
    )
    expect(system(context.calls[3])).toContain("This is the final text.")
    expect(done.result).toEqual({
      text: "Decisions: ship on Monday [a], hire two people [b].",
      data: { sources: ["a", "b", "c"], cited: ["a", "b"], parts: 3, mapped: 3, reduceLevels: 1 },
    })
  })

  test("the board shows the map wave first and the reduce stage waiting behind it", async () => {
    const context = setup({ reply: byLabel({ map: () => "A note.", reduce: () => "All notes." }), limit: () => 2 })
    await context.swarm.wait(context.swarm.start({ template: "mapReduce", input: INPUT, model: "m" }).id)
    const boards = context.states().map((state) => board(state).join(" | "))
    expect(boards).toContain("map=running[map: a:queued, map: b:queued, map: c:queued] | reduce 1=queued[]")
    expect(boards).toContain("map=running[map: a:done, map: b:running, map: c:queued] | reduce 1=queued[]")
    expect(boards).toContain("map=done[map: a:done, map: b:done, map: c:done] | reduce 1=running[reducer:running]")
    expect(boards.at(-1)).toBe("map=done[map: a:done, map: b:done, map: c:done] | reduce 1=done[reducer:done]")
  })

  test("splits a text that is over the budget and maps every part", async () => {
    const paragraphs = Array.from({ length: 14 }, (_, index) =>
      `MARK${index} ${"lorem ipsum dolor ".repeat(16)}`.trim(),
    )
    const context = setup({
      reply: byLabel({
        map: (request) =>
          `Saw ${user(request)
            .match(/MARK\d+/g)
            ?.join(" ")}.`,
        reduce: () => "Done [big].",
      }),
      contextTokens: () => 1024,
    })
    const done = await context.swarm.wait(
      context.swarm.start({
        template: "mapReduce",
        input: {
          ...INPUT,
          items: [
            { id: "big", title: "The big one", text: paragraphs.join("\n\n") },
            { id: "small", text: "A short text." },
          ],
        },
        model: "m",
      }).id,
    )
    const maps = context.calls.filter((call) => call.label === "swarm:map")

    expect(done.status).toBe("done")
    expect(stage(done, "map")?.agents.map((agent) => agent.role)).toEqual([
      "map: big (1/5)",
      "map: big (2/5)",
      "map: big (3/5)",
      "map: big (4/5)",
      "map: big (5/5)",
      "map: small",
    ])
    expect(maps.length).toBe(6)
    expect(user(maps[1])).toContain("Source [big] The big one (part 2 of 5):\nMARK")
    expect(user(maps[5])).toContain("Source [small]:\nA short text.")
    // Every paragraph went to exactly one mapper, in order, and no prompt is over the budget.
    expect(maps.flatMap((call) => user(call).match(/MARK\d+/g) ?? [])).toEqual(
      paragraphs.map((_, index) => `MARK${index}`),
    )
    expect(maps.every((call) => within(call, 1024))).toBe(true)
    expect(maps.slice(0, 5).every((call) => !user(call).includes("left out"))).toBe(true)
    expect(done.result?.data).toMatchObject({ parts: 6, mapped: 6, sources: ["big", "small"], cited: ["big"] })
    // Every part's note reaches the reducer under the id of its source.
    expect(cited(user(context.calls.at(-1)!))).toEqual(["big", "small"])
    expect(user(context.calls.at(-1)!).match(/\[big\] Saw MARK/g)?.length).toBe(5)
  })

  test("reduces in batches, level after level, until one text is left", async () => {
    const items = Array.from({ length: 12 }, (_, index) => ({
      id: `s${String(index + 1).padStart(2, "0")}`,
      text: `Source number ${index + 1}.`,
    }))
    const filler = (length: number) => "padding ".repeat(Math.ceil(length / 8)).slice(0, length)
    const context = setup({
      reply: byLabel({
        // About 200 tokens per note, so only a few fit one reduce call at this context size.
        map: () => `A finding. ${filler(690)}`,
        // A merged text names every source it was given, and is long enough to need another level.
        reduce: (request) =>
          `${cited(user(request))
            .map((id) => `[${id}]`)
            .join(" ")} ${filler(1400)} end.`,
      }),
      contextTokens: () => 2048,
      limit: () => 3,
    })
    const done = await context.swarm.wait(
      context.swarm.start({ template: "mapReduce", input: { ...INPUT, items }, model: "m" }).id,
    )
    const reduces = context.calls.filter((call) => call.label === "swarm:reduce")
    const ids = items.map((item) => item.id)

    expect(done.status).toBe("done")
    expect(board(done).slice(1)).toEqual([
      "reduce 1=done[reducer 1:done, reducer 2:done, reducer 3:done]",
      "reduce 2=done[reducer 1:done, reducer 2:done]",
      "reduce 3=done[reducer:done]",
    ])
    // Level one: every note in exactly one batch, in order.
    expect(reduces.slice(0, 3).map((call) => cited(user(call)))).toEqual([
      ids.slice(0, 4),
      ids.slice(4, 8),
      ids.slice(8, 12),
    ])
    // Level two merges the three texts two and one; level three merges those two.
    expect(reduces.slice(3).map((call) => cited(user(call)))).toEqual([ids.slice(0, 8), ids.slice(8, 12), ids])
    expect(reduces.map((call) => system(call).includes("This is one batch of several."))).toEqual([
      true,
      true,
      true,
      true,
      true,
      false,
    ])
    expect(reduces.every((call) => within(call, 2048))).toBe(true)
    expect(context.flight.peak).toBe(3)
    expect(cited(done.result?.text ?? "")).toEqual(ids)
    expect(done.result?.data).toMatchObject({ parts: 12, mapped: 12, reduceLevels: 3, cited: ids })
  })

  test("goes on when at least 80% of the mappers answer", async () => {
    const items = ["a", "b", "c", "d", "e"].map((id) => ({ id, text: `Text ${id}.` }))
    const failing = (ids: string[]) =>
      byLabel({
        map(request) {
          if (ids.some((id) => user(request).includes(`Source [${id}]`))) throw new Error("engine hiccup")
          return "A note."
        },
        reduce: () => "All notes.",
      })

    const one = setup({ reply: failing(["c"]) })
    const done = await one.swarm.wait(
      one.swarm.start({ template: "mapReduce", input: { ...INPUT, items }, model: "m" }).id,
    )
    expect(done.status).toBe("done")
    expect(board(done)[0]).toBe("map=done[map: a:done, map: b:done, map: c:failed, map: d:done, map: e:done]")
    expect(cited(user(one.calls.at(-1)!))).toEqual(["a", "b", "d", "e"])
    expect(done.result?.data).toMatchObject({ parts: 5, mapped: 4 })

    const two = setup({ reply: failing(["c", "e"]) })
    const failed = await two.swarm.wait(
      two.swarm.start({ template: "mapReduce", input: { ...INPUT, items }, model: "m" }).id,
    )
    expect(failed.status).toBe("failed")
    expect(failed.error).toBe("The map step needs 4 of its 5 agents, and only 3 answered. map: c: engine hiccup")
    expect(board(failed)).toEqual([
      "map=failed[map: a:done, map: b:done, map: c:failed, map: d:done, map: e:failed]",
      "reduce 1=skipped[]",
    ])
  })

  test("a failed reducer fails the run, and a resume runs only that reducer again", async () => {
    const reducer = { fails: true }
    const context = setup({
      reply: byLabel({
        map: () => "A note.",
        reduce() {
          if (reducer.fails) throw new Error("engine hiccup")
          return "All notes [a]."
        },
      }),
    })
    const run = context.swarm.start({ template: "mapReduce", input: INPUT, model: "m" })
    const failed = await context.swarm.wait(run.id)
    expect(failed).toMatchObject({ status: "failed", error: "The reduce 1 step failed. reducer: engine hiccup" })

    reducer.fails = false
    await context.swarm.resume(run.id)
    const done = await context.swarm.wait(run.id)
    expect(done.result?.text).toBe("All notes [a].")
    expect(context.calls.map((call) => call.label)).toEqual([
      "swarm:map",
      "swarm:map",
      "swarm:map",
      "swarm:reduce",
      "swarm:reduce",
    ])
  })

  test("still reduces when no mapper found anything, so the result can say so", async () => {
    const context = setup({
      reply: byLabel({ map: () => "Nothing relevant.", reduce: () => "The sources record no decisions." }),
    })
    const done = await context.swarm.wait(context.swarm.start({ template: "mapReduce", input: INPUT, model: "m" }).id)
    expect(user(context.calls[3])).toContain("[a] Nothing relevant.\n\n[b] Nothing relevant.\n\n[c] Nothing relevant.")
    expect(done.result?.text).toBe("The sources record no decisions.")
  })

  test("ignores empty texts, and fails clearly when there is nothing else", async () => {
    const context = setup({ reply: byLabel({ map: () => "A note.", reduce: () => "All notes." }) })
    const items = [
      { id: "blank", text: "  \n " },
      { id: "real", text: "Something." },
    ]
    const done = await context.swarm.wait(
      context.swarm.start({ template: "mapReduce", input: { ...INPUT, items }, model: "m" }).id,
    )
    expect(board(done)[0]).toBe("map=done[map: real:done]")

    const failed = await context.swarm.wait(
      context.swarm.start({ template: "mapReduce", input: { ...INPUT, items: [items[0]] }, model: "m" }).id,
    )
    expect(failed).toMatchObject({ status: "failed", error: "Every text is empty, so there is nothing to map." })
  })
})
