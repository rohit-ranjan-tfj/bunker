import { describe, expect, test } from "bun:test"
import { defineTemplate } from "../src/define"
import { createMemoryStore } from "../src/store"
import { templates } from "../src/templates"
import { SwarmError } from "../src/types"
import type { JsonSchema, Run } from "../src/types"
import { ballot, board, byLabel, gate, promptTokens, setup, until, voterIndex } from "./fixture"

const YES_NO = { question: "Is water wet?", options: ["yes", "no"] }

/** One plain call, or one call with a schema: the smallest runs that exercise the runner. */
const OK: JsonSchema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] }
const single = defineTemplate<{ text: string; structured?: string }>({
  name: "single",
  title: "Single",
  description: "One call.",
  fields: [
    { name: "text", label: "Text", type: "longtext", required: true },
    { name: "structured", label: "Structured", type: "text", required: false },
  ],
  shape: () => [1],
  async run(ctx) {
    const result = await ctx.agent("only", "writer", {
      system: "Write.",
      user: ctx.input.text,
      schema: ctx.input.structured ? OK : undefined,
      maxTokens: 100,
      label: "writer",
    })
    return { text: ctx.quorum("only", [result], 1)[0].text }
  },
})

const agentsOf = (run: Run) => run.stages.flatMap((stage) => stage.agents)
const distinct = <Item>(items: Item[]) => items.filter((item, index) => index === 0 || item !== items[index - 1])

describe("the board", () => {
  test("a run is handed back queued, then runs and finishes", async () => {
    const context = setup({ reply: () => ballot("yes"), limit: () => 2 })
    const run = context.swarm.start({ template: "vote", input: { ...YES_NO, voters: 3 }, model: "small" })
    expect(run).toMatchObject({
      id: "run-1",
      template: "vote",
      title: "Is water wet?",
      model: "small",
      status: "queued",
      stages: [],
      input: { question: "Is water wet?", options: ["yes", "no"], voters: 3 },
      tokens: { prompt: 0, completion: 0 },
    })
    expect(context.swarm.active()).toEqual(["run-1"])
    expect((await context.swarm.get("run-1"))?.status).toBe("queued")

    const done = await context.swarm.wait(run.id)
    expect(done.status).toBe("done")
    expect(done.finishedAt).toBeGreaterThan(done.createdAt)
    expect(context.swarm.active()).toEqual([])
    expect(await context.swarm.get("run-1")).toEqual(done)
    expect(distinct(context.states().map((state) => state.status))).toEqual(["queued", "running", "done"])
  })

  test("shows the whole wave as queued before any agent starts, and each agent through its states", async () => {
    const context = setup({ reply: () => ballot("yes"), limit: () => 2 })
    const done = await context.swarm.wait(
      context.swarm.start({ template: "vote", input: { ...YES_NO, voters: 4 }, model: "m" }).id,
    )
    const states = context.states()
    expect(states.map((state) => board(state).join(" "))).toContain(
      "vote=running[voter 1:queued, voter 2:queued, voter 3:queued, voter 4:queued]",
    )
    expect(board(done)).toEqual(["vote=done[voter 1:done, voter 2:done, voter 3:done, voter 4:done]"])
    const history = (id: string) =>
      distinct(states.flatMap((state) => agentsOf(state).flatMap((agent) => (agent.id === id ? [agent.status] : []))))
    expect(agentsOf(done).map((agent) => agent.id)).toEqual([
      "vote/voter-1",
      "vote/voter-2",
      "vote/voter-3",
      "vote/voter-4",
    ])
    expect(agentsOf(done).map((agent) => history(agent.id))).toEqual(
      Array.from({ length: 4 }, () => ["queued", "running", "done"]),
    )
    // The limit shows on the board too: never more than two cards running.
    expect(
      Math.max(...states.map((state) => agentsOf(state).filter((agent) => agent.status === "running").length)),
    ).toBe(2)
  })

  test("an agent's card carries what it did", async () => {
    const context = setup({ reply: () => `Here it is:\n${ballot("yes", 0.9, "It  is\nwet.")}` })
    const done = await context.swarm.wait(
      context.swarm.start({ template: "vote", input: { ...YES_NO, voters: 1 }, model: "m" }).id,
    )
    const agent = agentsOf(done)[0]
    expect(agent).toMatchObject({
      id: "vote/voter-1",
      role: "voter 1",
      kind: "call",
      status: "done",
      attempts: 1,
      promptTokens: 100,
      completionTokens: 20,
      output: 'Here it is:\n{"answer":"yes","reason":"It  is\\nwet.","confidence":0.9}',
      preview: '{"answer":"yes","reason":"It is\\nwet.","confidence":0.9}',
      data: { answer: "yes", reason: "It  is\nwet.", confidence: 0.9 },
    })
    expect(agent.endedAt).toBeGreaterThan(agent.startedAt ?? Infinity)
    expect(done.tokens).toEqual({ prompt: 100, completion: 20 })
  })

  test("previews a long plain reply by its first 200 characters on one line", async () => {
    const context = setup({ reply: () => `First line.\n\n${"word ".repeat(100)}`, templates: [single] })
    const done = await context.swarm.wait(
      context.swarm.start({ template: "single", input: { text: "go" }, model: "m" }).id,
    )
    expect(agentsOf(done)[0].preview).toBe(`First line. ${"word ".repeat(100)}`.slice(0, 200))
    expect(agentsOf(done)[0].data).toBeUndefined()
  })

  test("estimates tokens when the engine reports none", async () => {
    const context = setup({ reply: () => "x".repeat(35), templates: [single], usage: false })
    const done = await context.swarm.wait(
      context.swarm.start({ template: "single", input: { text: "y".repeat(64) }, model: "m" }).id,
    )
    // "Write." and 64 characters are 70 characters, 20 tokens; the reply is 35 characters, 10 tokens.
    expect(done.tokens).toEqual({ prompt: 20, completion: 10 })
  })

  test("titles a run by its question unless it is given a title", async () => {
    const context = setup({ reply: () => ballot("yes") })
    const long = `Is it\n true that ${"very ".repeat(40)}long questions are cut?`
    const titled = context.swarm.start({ template: "vote", input: YES_NO, model: "m", title: "  Wet?  " })
    const untitled = context.swarm.start({ template: "vote", input: { ...YES_NO, question: long }, model: "m" })
    expect(titled.title).toBe("Wet?")
    expect(untitled.title).toBe(long.replace(/\s+/g, " ").slice(0, 80))
    await Promise.all([context.swarm.wait(titled.id), context.swarm.wait(untitled.id)])
  })
})

describe("events and the store", () => {
  test("emits the agent and then the whole run on every change of an agent", async () => {
    const context = setup({ reply: () => ballot("yes") })
    const done = await context.swarm.wait(
      context.swarm.start({ template: "vote", input: { ...YES_NO, voters: 2 }, model: "m" }).id,
    )
    const changes = context.events.flatMap((event, index) => (event.type === "agent.updated" ? [{ event, index }] : []))
    expect(
      changes.map((change) => `${change.event.stage} ${change.event.agent.role} ${change.event.agent.status}`),
    ).toEqual([
      "vote voter 1 queued",
      "vote voter 2 queued",
      "vote voter 1 running",
      "vote voter 2 running",
      "vote voter 1 done",
      "vote voter 2 done",
    ])
    // Each is followed at once by the run that contains exactly that agent state.
    expect(
      changes.every((change) => {
        const next = context.events[change.index + 1]
        return (
          next.type === "run.updated" &&
          change.event.runID === next.run.id &&
          Bun.deepEquals(
            agentsOf(next.run).find((agent) => agent.id === change.event.agent.id),
            change.event.agent,
          )
        )
      }),
    ).toBe(true)
    const last = context.events.at(-1)
    expect(last).toEqual({ type: "run.updated", run: done })
  })

  test("events carry copies, so a later change does not rewrite an earlier event", async () => {
    const context = setup({ reply: () => ballot("yes") })
    await context.swarm.wait(context.swarm.start({ template: "vote", input: YES_NO, model: "m" }).id)
    expect(context.states()[0]).toMatchObject({ status: "queued", stages: [] })
  })

  test("writes the run to the store after every agent that finishes", async () => {
    const context = setup({
      reply: byLabel({
        voter: (request) => (voterIndex(request) === 2 ? "no idea" : ballot("yes")),
      }),
      limit: () => 2,
    })
    const done = await context.swarm.wait(
      context.swarm.start({ template: "vote", input: { ...YES_NO, voters: 5 }, model: "m" }).id,
    )
    const finished = (run: Run) =>
      agentsOf(run).filter((agent) => agent.status === "done" || agent.status === "failed").length
    // Queued, running, then one write per agent as it finishes, then the end of the run.
    expect(context.saves.map((save) => `${save.status} ${finished(save)}`)).toEqual([
      "queued 0",
      "running 0",
      "running 1",
      "running 2",
      "running 3",
      "running 4",
      "running 5",
      "done 5",
    ])
    expect(agentsOf(done).map((agent) => agent.status)).toEqual(["done", "done", "failed", "done", "done"])
    expect(await context.store.load(done.id)).toEqual(done)
  })

  test("a store that fails is reported and does not stop the run", async () => {
    const memory = createMemoryStore()
    const writes = { count: 0 }
    const context = setup({
      reply: () => ballot("yes"),
      store: {
        ...memory,
        async save(run) {
          writes.count += 1
          if (writes.count === 3) throw new Error("disk full")
          await memory.save(run)
        },
      },
    })
    const done = await context.swarm.wait(context.swarm.start({ template: "vote", input: YES_NO, model: "m" }).id)
    expect(done.status).toBe("done")
    expect(context.events.filter((event) => event.type === "store.failed")).toEqual([
      { type: "store.failed", runID: "run-1", message: "disk full" },
    ])
    expect(await memory.load("run-1")).toEqual(done)
  })

  test("lists runs newest first, with running ones as they are now", async () => {
    const hold = gate()
    const context = setup({
      reply: async () => {
        await hold.wait()
        return ballot("yes")
      },
    })
    const first = context.swarm.start({ template: "vote", input: { ...YES_NO, voters: 1 }, model: "m" })
    await until(() => hold.held() === 1)
    hold.open()
    await context.swarm.wait(first.id)
    const second = context.swarm.start({ template: "vote", input: { ...YES_NO, voters: 1 }, model: "m" })
    await until(() => hold.held() === 1)
    expect((await context.swarm.list()).map((run) => `${run.id} ${run.status} ${board(run).join("")}`)).toEqual([
      "run-2 running vote=running[voter 1:running]",
      "run-1 done vote=done[voter 1:done]",
    ])
    hold.open()
    await context.swarm.wait(second.id)
  })

  test("remove cancels a running run, deletes it and says so", async () => {
    const hold = gate()
    const context = setup({
      reply: async () => {
        await hold.wait()
        return ballot("yes")
      },
    })
    const run = context.swarm.start({ template: "vote", input: YES_NO, model: "m" })
    await until(() => hold.held() === 4)
    await context.swarm.remove(run.id)
    expect(context.calls.every((call) => call.signal?.aborted)).toBe(true)
    expect(await context.swarm.get(run.id)).toBeUndefined()
    expect(await context.swarm.list()).toEqual([])
    expect(context.events.at(-1)).toEqual({ type: "run.removed", runID: "run-1" })
  })
})

describe("the parallel limit", () => {
  test("never has more calls in flight than the limit", async () => {
    const hold = gate()
    const context = setup({
      reply: async () => {
        await hold.wait()
        return ballot("yes")
      },
      limit: () => 3,
    })
    const run = context.swarm.start({ template: "vote", input: { ...YES_NO, voters: 10 }, model: "m" })
    await until(() => hold.held() === 3)
    // Give a fourth call every chance to start; it must not.
    await Bun.sleep(1)
    expect(context.calls.length).toBe(3)
    const done = context.swarm.wait(run.id).then((result) => result.status)
    const seen: number[] = []
    while (context.calls.length < 10 || hold.held() > 0) {
      await until(() => hold.held() > 0)
      seen.push(context.flight.now)
      hold.open(1)
      await Bun.sleep(0)
    }
    expect(await done).toBe("done")
    expect(context.calls.length).toBe(10)
    expect(context.flight.peak).toBe(3)
    // Full for as long as there was work to fill it with.
    expect(seen.slice(0, 8)).toEqual(Array.from({ length: 8 }, () => 3))
  })

  test("follows a limit that changes while the run is going", async () => {
    const hold = gate()
    const limit = { value: 2 }
    const context = setup({
      reply: async () => {
        await hold.wait()
        return ballot("yes")
      },
      limit: () => limit.value,
    })
    const run = context.swarm.start({ template: "vote", input: { ...YES_NO, voters: 12 }, model: "m" })
    await until(() => hold.held() === 2)

    // Raised: the next slot that frees is refilled up to the new limit.
    limit.value = 4
    hold.open(1)
    await until(() => hold.held() === 4)
    await Bun.sleep(1)
    expect(context.flight.now).toBe(4)
    expect(context.calls.length).toBe(5)

    // Lowered: calls in flight finish, and no new one starts until the count is under the new limit.
    limit.value = 1
    hold.open(3)
    await Bun.sleep(1)
    expect(context.flight.now).toBe(1)
    expect(context.calls.length).toBe(5)
    hold.open(1)
    await until(() => hold.held() === 1)
    expect(context.calls.length).toBe(6)

    const done = context.swarm.wait(run.id)
    const seen: number[] = []
    while (context.calls.length < 12 || hold.held() > 0) {
      await until(() => hold.held() > 0)
      seen.push(context.flight.now)
      hold.open(1)
      await Bun.sleep(0)
    }
    expect((await done).status).toBe("done")
    expect(seen.every((count) => count === 1)).toBe(true)
    expect(context.flight.peak).toBe(4)
  })

  test("treats a limit below one as one", async () => {
    const context = setup({ reply: () => ballot("yes"), limit: () => 0 })
    const done = await context.swarm.wait(context.swarm.start({ template: "vote", input: YES_NO, model: "m" }).id)
    expect(done.status).toBe("done")
    expect(context.flight.peak).toBe(1)
  })
})

describe("structured replies", () => {
  test("repairs fenced JSON with trailing commas without another call", async () => {
    const context = setup({
      reply: () => 'Here is my vote:\n```json\n{"answer": "yes", "reason": "Water is wet.", "confidence": 0.7,}\n```',
    })
    const done = await context.swarm.wait(
      context.swarm.start({ template: "vote", input: { ...YES_NO, voters: 3 }, model: "m" }).id,
    )
    expect(context.calls.length).toBe(3)
    expect(agentsOf(done).map((agent) => [agent.status, agent.attempts, agent.data])).toEqual(
      Array.from({ length: 3 }, () => ["done", 1, { answer: "yes", reason: "Water is wet.", confidence: 0.7 }]),
    )
    // The schema goes to the engine as well, for engines that can enforce it.
    expect(context.calls[0].schema).toMatchObject({ type: "object", required: ["answer", "reason", "confidence"] })
  })

  test("asks once more, with the reason, when the reply cannot be repaired", async () => {
    const tries = { second: 0 }
    const context = setup({
      reply: byLabel({
        voter(request) {
          if (voterIndex(request) !== 1) return ballot("yes")
          tries.second += 1
          return tries.second === 1 ? "I would go with yes." : ballot("no")
        },
      }),
    })
    const done = await context.swarm.wait(
      context.swarm.start({ template: "vote", input: { ...YES_NO, voters: 3 }, model: "m" }).id,
    )
    expect(context.calls.length).toBe(4)
    const retry = context.calls[3]
    expect(retry.messages.map((message) => message.role)).toEqual(["system", "user", "assistant", "user"])
    expect(retry.messages.slice(0, 2)).toEqual(context.calls[1].messages)
    expect(retry.messages[2].content).toBe("I would go with yes.")
    expect(retry.messages[3].content).toBe(
      "Your reply was not valid: There is no JSON in the reply. Reply with only the JSON.",
    )
    expect(agentsOf(done)[1]).toMatchObject({ status: "done", attempts: 2, data: { answer: "no" } })
    // Both calls are paid for.
    expect(agentsOf(done)[1].promptTokens).toBe(200)
  })

  test("fails the agent, not the run, after a second invalid reply", async () => {
    const context = setup({
      reply: byLabel({ voter: (request) => ballot(voterIndex(request) === 0 ? "maybe" : "yes") }),
    })
    const done = await context.swarm.wait(
      context.swarm.start({ template: "vote", input: { ...YES_NO, voters: 3 }, model: "m" }).id,
    )
    expect(context.calls.length).toBe(4)
    expect(agentsOf(done)[0]).toMatchObject({
      status: "failed",
      attempts: 2,
      error: 'answer must be one of "yes", "no".',
    })
    expect(agentsOf(done)[0].output).toBeUndefined()
    expect(done.status).toBe("done")
    expect(done.result?.data).toMatchObject({ answer: "yes", voters: { asked: 3, answered: 2 } })
  })

  test("asks again as before when the correction would not fit the context", async () => {
    // 700 characters of prompt are 200 tokens. With 100 for the reply and the margin of 256, a context of 561
    // leaves 5 spare: enough for the prompt, not for the prompt plus the correction.
    const context = setup({ reply: () => "not json", templates: [single], contextTokens: () => 561 })
    const done = await context.swarm.wait(
      context.swarm.start({ template: "single", input: { text: "x".repeat(694), structured: "yes" }, model: "m" }).id,
    )
    expect(context.calls.length).toBe(2)
    expect(context.calls[1].messages).toEqual(context.calls[0].messages)
    expect(done.status).toBe("failed")
    expect(done.error).toBe("The only step failed. writer: There is no JSON in the reply.")
  })
})

describe("plain replies and failures", () => {
  test("asks again when a plain reply is empty", async () => {
    const context = setup({ reply: (_, index) => (index === 0 ? "  \n" : "A real answer."), templates: [single] })
    const done = await context.swarm.wait(
      context.swarm.start({ template: "single", input: { text: "go" }, model: "m" }).id,
    )
    expect(context.calls.length).toBe(2)
    expect(context.calls[1].messages).toEqual(context.calls[0].messages)
    expect(done.result?.text).toBe("A real answer.")
    expect(agentsOf(done)[0].attempts).toBe(2)
  })

  test("leaves a reasoning model's thinking out of the reply", async () => {
    const plain = setup({ reply: () => "<think>\nShould I say {yes}?\n</think>\n\nYes, it is.", templates: [single] })
    const first = await plain.swarm.wait(
      plain.swarm.start({ template: "single", input: { text: "go" }, model: "m" }).id,
    )
    expect(agentsOf(first)[0]).toMatchObject({ status: "done", attempts: 1, output: "Yes, it is." })

    const structured = setup({ reply: () => '<think>Maybe {"ok": "no"}?</think>{"ok": true}', templates: [single] })
    const second = await structured.swarm.wait(
      structured.swarm.start({ template: "single", input: { text: "go", structured: "yes" }, model: "m" }).id,
    )
    expect(agentsOf(second)[0]).toMatchObject({ status: "done", attempts: 1, data: { ok: true } })

    // Thinking that never ends used up the reply: there is no answer, so it is asked again.
    const endless = setup({
      reply: (_, index) => (index === 0 ? "<think>Let me consider every angle of" : "Yes."),
      templates: [single],
    })
    const third = await endless.swarm.wait(
      endless.swarm.start({ template: "single", input: { text: "go" }, model: "m" }).id,
    )
    expect(agentsOf(third)[0]).toMatchObject({ status: "done", attempts: 2, output: "Yes." })
  })

  test("fails the run when its only agent gives nothing twice", async () => {
    const context = setup({ reply: () => "", templates: [single] })
    const done = await context.swarm.wait(
      context.swarm.start({ template: "single", input: { text: "go" }, model: "m" }).id,
    )
    expect(done).toMatchObject({ status: "failed", error: "The only step failed. writer: The reply was empty." })
    expect(board(done)).toEqual(["only=failed[writer:failed]"])
    expect(done.result).toBeUndefined()
    expect(done.finishedAt).toBeDefined()
  })

  test("a call that throws fails its agent with the engine's message", async () => {
    const context = setup({
      reply: () => {
        throw new Error("engine out of memory")
      },
      templates: [single],
    })
    const done = await context.swarm.wait(
      context.swarm.start({ template: "single", input: { text: "go" }, model: "m" }).id,
    )
    expect(context.calls.length).toBe(1)
    expect(agentsOf(done)[0]).toMatchObject({ status: "failed", attempts: 1, error: "engine out of memory" })
    expect(done.error).toBe("The only step failed. writer: engine out of memory")
  })

  test("never sends a prompt that is over the budget", async () => {
    const context = setup({ reply: () => "ok", templates: [single], contextTokens: () => 1024 })
    const done = await context.swarm.wait(
      context.swarm.start({ template: "single", input: { text: "x".repeat(4000) }, model: "m" }).id,
    )
    expect(context.calls.length).toBe(0)
    expect(agentsOf(done)[0].error).toBe("The prompt needs about 1145 tokens and only 668 fit the model's context.")
    expect(done.status).toBe("failed")
  })

  test("the built-in templates keep every prompt inside the budget of a small context", async () => {
    const long = `${"A long question about many things. ".repeat(400)}What is the answer?`
    const context = setup({
      reply: byLabel({
        voter: () => ballot("yes"),
        "vote-judge": () => JSON.stringify({ groups: [{ answer: "yes", voters: [1, 2, 3, 4, 5] }], winner: 1 }),
      }),
      contextTokens: () => 2048,
    })
    const done = await context.swarm.wait(
      context.swarm.start({ template: "vote", input: { question: long }, model: "m" }).id,
    )
    expect(done.status).toBe("done")
    expect(context.calls.length).toBe(6)
    expect(context.calls.every((call) => promptTokens(call) <= 2048 - (call.maxTokens ?? 0) - 256)).toBe(true)
    // The model is told that the middle is gone, and still sees the start and the end.
    const asked = context.calls[0].messages[1].content
    expect(asked).toContain("characters left out here to fit")
    expect(asked).toContain("Question:\nA long question about many things.")
    expect(asked.endsWith("What is the answer?")).toBe(true)
  })

  test("refuses to start what it cannot run", async () => {
    const context = setup()
    const refusal = (template: string, input: unknown) =>
      Promise.resolve()
        .then(() => context.swarm.start({ template, input, model: "m" }))
        .then(
          () => "started",
          (error: unknown) => (error instanceof SwarmError ? `${error.code}: ${error.message}` : String(error)),
        )
    expect(await refusal("nope", {})).toBe('unknown_template: There is no swarm template named "nope".')
    expect(await refusal("vote", "a question")).toBe("invalid_input: The input must be an object.")
    expect(await refusal("vote", {})).toBe("invalid_input: Question is required.")
    expect(await refusal("vote", { question: "  ", options: "yes or no", voters: 99 })).toBe(
      "invalid_input: Question is empty. options must be a list. voters must be at most 15.",
    )
    expect(await refusal("mapReduce", { items: [], map: "a", reduce: "b" })).toBe(
      "invalid_input: items needs at least 1 items.",
    )
    expect(context.events).toEqual([])
    expect(context.swarm.active()).toEqual([])
  })

  test("says so when a run does not exist", async () => {
    const context = setup()
    expect(await context.swarm.get("ghost")).toBeUndefined()
    const failures = await Promise.all(
      [context.swarm.resume("ghost"), context.swarm.cancel("ghost"), context.swarm.wait("ghost")].map((attempt) =>
        attempt.then(
          () => "resolved",
          (error: unknown) => (error instanceof SwarmError ? `${error.code}: ${error.message}` : String(error)),
        ),
      ),
    )
    expect(failures).toEqual(Array.from({ length: 3 }, () => 'not_found: There is no swarm run with the id "ghost".'))
  })

  test("offers the built-in templates", () => {
    expect(setup().swarm.templates).toBe(templates)
  })
})

describe("cancel", () => {
  const OPEN = { question: "What is the capital of France?" }

  test("aborts the calls in flight and skips everything not finished", async () => {
    const hold = gate()
    const context = setup({
      reply: async () => {
        await hold.wait()
        return ballot("Paris")
      },
      limit: () => 2,
    })
    const run = context.swarm.start({ template: "vote", input: OPEN, model: "m" })
    await until(() => hold.held() === 2)
    hold.open(1)
    await until(() => context.calls.length === 3)
    expect(context.calls.map((call) => call.signal?.aborted)).toEqual([false, false, false])

    const cancelled = await context.swarm.cancel(run.id)
    expect(cancelled.status).toBe("cancelled")
    expect(cancelled.error).toBeUndefined()
    expect(cancelled.finishedAt).toBeDefined()
    expect(board(cancelled)).toEqual([
      "vote=skipped[voter 1:done, voter 2:skipped, voter 3:skipped, voter 4:skipped, voter 5:skipped]",
      "judge=skipped[]",
    ])
    expect(context.calls.map((call) => call.signal?.aborted)).toEqual([true, true, true])
    expect(context.swarm.active()).toEqual([])
    expect(await context.store.load(run.id)).toEqual(cancelled)

    // The replies that were held come in after all. They change nothing, and no further call is made.
    hold.open()
    await Bun.sleep(1)
    expect(context.calls.length).toBe(3)
    expect(await context.swarm.get(run.id)).toEqual(cancelled)
    expect(context.events.at(-1)).toEqual({ type: "run.updated", run: cancelled })
  })

  test("does not wait for a call that ignores its abort signal", async () => {
    const context = setup({ reply: () => new Promise<string>(() => undefined) })
    const run = context.swarm.start({ template: "vote", input: OPEN, model: "m" })
    await until(() => context.calls.length === 4)
    expect((await context.swarm.cancel(run.id)).status).toBe("cancelled")
  })

  test("a cancelled run can be resumed and keeps what it had", async () => {
    const hold = gate()
    const context = setup({
      reply: byLabel({
        async voter() {
          await hold.wait()
          return ballot("Paris")
        },
        "vote-judge": () => JSON.stringify({ groups: [{ answer: "Paris", voters: [1, 2, 3, 4, 5] }], winner: 1 }),
      }),
      limit: () => 2,
    })
    const run = context.swarm.start({ template: "vote", input: OPEN, model: "m" })
    await until(() => hold.held() === 2)
    hold.open(1)
    await until(() => context.calls.length === 3)
    await context.swarm.cancel(run.id)
    hold.open()

    const resumed = await context.swarm.resume(run.id)
    expect(resumed.status).toBe("queued")
    expect(board(resumed)).toEqual([
      "vote=queued[voter 1:done, voter 2:queued, voter 3:queued, voter 4:queued, voter 5:queued]",
      "judge=queued[]",
    ])
    const settled = context.swarm.wait(run.id)
    while (context.swarm.active().length > 0) {
      hold.open()
      await Bun.sleep(0)
    }
    const done = await settled
    expect(done.status).toBe("done")
    expect(done.result?.data).toMatchObject({ answer: "Paris", voters: { asked: 5, answered: 5 } })
    // Three calls before the cancel, then the four voters that had not finished and the judge.
    expect(context.calls.length).toBe(3 + 4 + 1)
    expect(board(done)).toEqual([
      "vote=done[voter 1:done, voter 2:done, voter 3:done, voter 4:done, voter 5:done]",
      "judge=done[judge:done]",
    ])
  })

  test("a shutdown puts a run down as cut off, to be resumed, and not as failed", async () => {
    const hold = gate()
    const context = setup({
      reply: byLabel({
        async voter() {
          await hold.wait()
          return ballot("Paris")
        },
        "vote-judge": () => JSON.stringify({ groups: [{ answer: "Paris", voters: [1, 2, 3, 4, 5] }], winner: 1 }),
      }),
      limit: () => 2,
    })
    const run = context.swarm.start({ template: "vote", input: OPEN, model: "m" })
    await until(() => hold.held() === 2)
    hold.open(1)
    await until(() => context.calls.length === 3)
    await context.swarm.shutdown()
    hold.open()

    expect(context.swarm.active()).toEqual([])
    const stored = await context.store.load(run.id)
    expect(stored?.status).toBe("running")
    expect(stored?.error).toBeUndefined()
    expect(stored ? board(stored) : []).toEqual([
      "vote=queued[voter 1:done, voter 2:queued, voter 3:queued, voter 4:queued, voter 5:queued]",
      "judge=queued[]",
    ])

    await context.swarm.resume(run.id)
    const settled = context.swarm.wait(run.id)
    while (context.swarm.active().length > 0) {
      hold.open()
      await Bun.sleep(0)
    }
    expect((await settled).status).toBe("done")
  })

  test("cancelling a run that already ended changes nothing", async () => {
    const context = setup({ reply: () => ballot("yes") })
    const done = await context.swarm.wait(context.swarm.start({ template: "vote", input: YES_NO, model: "m" }).id)
    expect(await context.swarm.cancel(done.id)).toEqual(done)
  })
})

describe("resume", () => {
  const OPEN = { question: "What is the capital of France?" }
  const answers = ["Paris", "Paris", "Lyon", "Paris", "Lyon"]
  const reply = byLabel({
    voter: (request) => ballot(answers[voterIndex(request)], 0.5 + voterIndex(request) / 10),
    "vote-judge": () =>
      JSON.stringify({
        groups: [
          { answer: "Paris", voters: [1, 2, 4] },
          { answer: "Lyon", voters: [3, 5] },
        ],
        winner: 1,
      }),
  })

  /** What the store held at the moment three voters had finished: the state a crash right then leaves behind. */
  async function crashed() {
    const whole = setup({ reply, limit: () => 2 })
    const finished = await whole.swarm.wait(whole.swarm.start({ template: "vote", input: OPEN, model: "m" }).id)
    const snapshot = whole.saves.find((save) => agentsOf(save).filter((agent) => agent.status === "done").length === 3)
    if (!snapshot) throw new Error("no such save")
    const store = createMemoryStore()
    await store.save(snapshot)
    return { finished, snapshot, store }
  }

  test("after a crash, runs only the agents that had not finished and ends with the same result", async () => {
    const before = await crashed()
    expect(before.snapshot.status).toBe("running")
    expect(board(before.snapshot)).toEqual([
      "vote=running[voter 1:done, voter 2:done, voter 3:done, voter 4:running, voter 5:queued]",
      "judge=queued[]",
    ])

    const context = setup({ reply, limit: () => 2, store: before.store })
    // Nothing is in flight in the new process: the stored "running" is only what the crash left.
    expect(context.swarm.active()).toEqual([])
    expect((await context.swarm.get(before.snapshot.id))?.status).toBe("running")

    const resumed = await context.swarm.resume(before.snapshot.id)
    expect(resumed.status).toBe("queued")
    expect(context.swarm.active()).toEqual([before.snapshot.id])
    const done = await context.swarm.wait(before.snapshot.id)

    expect(done.status).toBe("done")
    expect(done.result).toEqual(before.finished.result)
    expect(context.calls.map((call) => call.label)).toEqual(["swarm:voter", "swarm:voter", "swarm:vote-judge"])
    expect(context.calls.slice(0, 2).map(voterIndex)).toEqual([3, 4])
    // The three that were done are untouched; the one that was cut off shows both of its attempts.
    expect(agentsOf(done).slice(0, 3)).toEqual(agentsOf(before.snapshot).slice(0, 3))
    expect(agentsOf(done).map((agent) => agent.attempts)).toEqual([1, 1, 1, 2, 1, 1])
    expect(done.createdAt).toBe(before.snapshot.createdAt)
  })

  test("resuming a run that is already running starts nothing twice", async () => {
    const before = await crashed()
    const context = setup({ reply, limit: () => 2, store: before.store })
    await Promise.all([context.swarm.resume(before.snapshot.id), context.swarm.resume(before.snapshot.id)])
    await context.swarm.resume(before.snapshot.id)
    const done = await context.swarm.wait(before.snapshot.id)
    expect(done.status).toBe("done")
    expect(context.calls.length).toBe(3)
    // And once it is done, a resume hands it back without running anything.
    expect(await context.swarm.resume(before.snapshot.id)).toEqual(done)
    expect(context.calls.length).toBe(3)
  })

  test("runs a finished agent again when its prompt is no longer the one it answered", async () => {
    const before = await crashed()
    await before.store.save({
      ...before.snapshot,
      input: { ...OPEN, question: "What is the capital of Italy?", voters: 5 },
    })
    const context = setup({ reply, limit: () => 2, store: before.store })
    await context.swarm.resume(before.snapshot.id)
    const done = await context.swarm.wait(before.snapshot.id)
    expect(done.status).toBe("done")
    expect(context.calls.filter((call) => call.label === "swarm:voter").length).toBe(5)
    expect(context.calls[0].messages[1].content).toBe("Question:\nWhat is the capital of Italy?")
  })

  test("a failed run picks up where it failed", async () => {
    const judge = { fails: true }
    const flaky = byLabel({
      voter: (request) => ballot(answers[voterIndex(request)]),
      "vote-judge"(request, index) {
        if (judge.fails) throw new Error("engine restarted")
        return reply(request, index)
      },
    })
    const context = setup({ reply: flaky })
    const run = context.swarm.start({ template: "vote", input: OPEN, model: "m" })
    const failed = await context.swarm.wait(run.id)
    expect(failed).toMatchObject({ status: "failed", error: "The judge step failed. judge: engine restarted" })
    expect(board(failed)[1]).toBe("judge=failed[judge:failed]")

    judge.fails = false
    await context.swarm.resume(run.id)
    const done = await context.swarm.wait(run.id)
    expect(done.status).toBe("done")
    expect(done.error).toBeUndefined()
    expect(done.result?.data).toMatchObject({ answer: "Paris" })
    // Five voters and the judge the first time; only the judge the second time.
    expect(context.calls.map((call) => call.label).slice(6)).toEqual(["swarm:vote-judge"])
    expect(agentsOf(done).at(-1)).toMatchObject({ status: "done", attempts: 2 })
    expect(agentsOf(done).at(-1)?.error).toBeUndefined()
  })

  test("drops agents that an earlier attempt left and this one did not need", async () => {
    const planner = { works: false }
    const script = byLabel({
      planner: () =>
        planner.works ? JSON.stringify({ subquestions: ["Why is the sky blue?", "Why are sunsets red?"] }) : "no plan",
      researcher: () => "Because of scattering.",
      synthesizer() {
        if (!planner.works) throw new Error("engine restarted")
        return "Scattering explains both.\n\nWhat is uncertain\nNothing."
      },
    })
    const context = setup({ reply: script })
    const run = context.swarm.start({
      template: "research",
      input: { question: "Why does the sky change colour?" },
      model: "m",
    })
    const failed = await context.swarm.wait(run.id)
    expect(board(failed)).toEqual([
      "plan=failed[planner:failed]",
      "research=done[worker 1: Why does the sky change colour?:done]",
      "synthesize=failed[synthesizer:failed]",
    ])

    planner.works = true
    await context.swarm.resume(run.id)
    const done = await context.swarm.wait(run.id)
    expect(done.status).toBe("done")
    expect(board(done)).toEqual([
      "plan=done[planner:done]",
      "research=done[worker 1: Why is the sky blue?:done, worker 2: Why are sunsets red?:done]",
      "synthesize=done[synthesizer:done]",
    ])
  })

  test("a run cut off by a crash can be cancelled instead", async () => {
    const before = await crashed()
    const context = setup({ reply, store: before.store })
    const cancelled = await context.swarm.cancel(before.snapshot.id)
    expect(cancelled.status).toBe("cancelled")
    expect(board(cancelled)).toEqual([
      "vote=skipped[voter 1:done, voter 2:done, voter 3:done, voter 4:skipped, voter 5:skipped]",
      "judge=skipped[]",
    ])
    expect(context.calls.length).toBe(0)
    expect(await before.store.load(before.snapshot.id)).toEqual(cancelled)
    expect(context.events).toEqual([{ type: "run.updated", run: cancelled }])
  })

  test("a run whose template is gone cannot be resumed", async () => {
    const before = await crashed()
    const context = setup({ reply, store: before.store, templates: [single] })
    const error = await context.swarm.resume(before.snapshot.id).then(
      () => undefined,
      (cause: unknown) => cause,
    )
    expect(error).toBeInstanceOf(SwarmError)
    expect(error).toMatchObject({ code: "unknown_template" })
  })
})
