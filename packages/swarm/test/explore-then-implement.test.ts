import { describe, expect, test } from "bun:test"
import { ANGLES } from "../src/prompts"
import { SwarmError } from "../src/types"
import type { RunSession } from "../src/types"
import { board, byLabel, gate, setup, system, until, user } from "./fixture"

const INPUT = { task: "Add a --json flag to the status command.", directory: "/work/project" }

type SessionCall = Parameters<RunSession>[0]

/** A host that runs sessions from a script and records what it was asked. */
function sessions(reply: (request: SessionCall, index: number) => string | Promise<string>) {
  const calls: SessionCall[] = []
  const flight = { now: 0, peak: 0 }
  const runSession: RunSession = async (request) => {
    const index = calls.push(request) - 1
    flight.now += 1
    flight.peak = Math.max(flight.peak, flight.now)
    const text = await Promise.resolve()
      .then(() => reply(request, index))
      .finally(() => {
        flight.now -= 1
      })
    return { text, sessionID: `ses_${index + 1}` }
  }
  return { runSession, calls, flight }
}

const angleOf = (request: SessionCall) => ANGLES.find((angle) => request.prompt.includes(angle.hint))?.name

describe("exploreThenImplement", () => {
  test("explorers plan in parallel, a judge merges the plans, one implementer carries the plan out", async () => {
    const host = sessions((request) =>
      request.agent === "explore"
        ? `Plan from the ${angleOf(request)} angle.`
        : "Added the flag in status.ts and a test.",
    )
    const context = setup({
      reply: byLabel({ "plan-judge": () => "1. Edit src/status.ts\n2. Add a test\nRisks: output format." }),
      runSession: host.runSession,
    })
    const done = await context.swarm.wait(
      context.swarm.start({ template: "exploreThenImplement", input: INPUT, model: "small" }).id,
    )

    expect(done.status).toBe("done")
    expect(board(done)).toEqual([
      "explore=done[explorer: location:done, explorer: conventions:done, explorer: risks:done]",
      "plan=done[judge:done]",
      "implement=done[implementer:done]",
    ])
    // Three read-only sessions in the project, each with its own angle.
    expect(host.calls.slice(0, 3).map((call) => [call.agent, call.directory, call.model, angleOf(call)])).toEqual([
      ["explore", "/work/project", "small", "location"],
      ["explore", "/work/project", "small", "conventions"],
      ["explore", "/work/project", "small", "risks"],
    ])
    expect(
      host.calls.slice(0, 3).every((call) => call.prompt.includes("Do not edit, create or delete any file.")),
    ).toBe(true)
    expect(host.calls[0].prompt).toContain("Task:\nAdd a --json flag to the status command.")
    // The judge is a plain call that sees every plan.
    expect(context.calls.length).toBe(1)
    expect(system(context.calls[0])).toContain("Merge them into one plan.")
    expect(user(context.calls[0])).toBe(
      [
        "Task:",
        "Add a --json flag to the status command.",
        "",
        "Plans:",
        "Plan 1:",
        "Plan from the location angle.",
        "",
        "Plan 2:",
        "Plan from the conventions angle.",
        "",
        "Plan 3:",
        "Plan from the risks angle.",
      ].join("\n"),
    )
    // The implementer gets the merged plan and may change files.
    expect(host.calls[3]).toMatchObject({ agent: "build", directory: "/work/project", model: "small" })
    expect(host.calls[3].prompt).toContain("Follow this plan.")
    expect(host.calls[3].prompt).toContain("1. Edit src/status.ts\n2. Add a test\nRisks: output format.")
    expect(done.result).toEqual({
      text: "Added the flag in status.ts and a test.",
      data: {
        plan: "1. Edit src/status.ts\n2. Add a test\nRisks: output format.",
        sessionID: "ses_4",
        explorers: { asked: 3, answered: 3 },
      },
    })
    const cards = done.stages.flatMap((stage) => stage.agents)
    expect(cards.map((agent) => [agent.kind, agent.sessionID])).toEqual([
      ["session", "ses_1"],
      ["session", "ses_2"],
      ["session", "ses_3"],
      ["call", undefined],
      ["session", "ses_4"],
    ])
    expect(cards[0]).toMatchObject({ status: "done", attempts: 1, output: "Plan from the location angle." })
  })

  test("sessions count against the parallel limit like calls do", async () => {
    const hold = gate()
    const host = sessions(async () => {
      await hold.wait()
      return "A plan."
    })
    const context = setup({
      reply: byLabel({ "plan-judge": () => "The plan." }),
      runSession: host.runSession,
      limit: () => 2,
    })
    const run = context.swarm.start({ template: "exploreThenImplement", input: { ...INPUT, explorers: 5 }, model: "m" })
    await until(() => hold.held() === 2)
    await Bun.sleep(1)
    expect(host.calls.length).toBe(2)
    expect(board((await context.swarm.get(run.id))!)[0]).toBe(
      "explore=running[explorer: location:running, explorer: conventions:running, explorer: risks:queued, explorer: interfaces:queued, explorer: smallest change:queued]",
    )
    const done = context.swarm.wait(run.id)
    while (context.swarm.active().length > 0) {
      hold.open(1)
      await Bun.sleep(0)
    }
    expect((await done).status).toBe("done")
    expect(host.calls.length).toBe(6)
    expect(host.flight.peak).toBe(2)
  })

  test("fails clearly at the start when the host cannot run sessions", () => {
    const context = setup()
    const start = () => context.swarm.start({ template: "exploreThenImplement", input: INPUT, model: "m" })
    expect(start).toThrow(SwarmError)
    expect(start).toThrow(
      "This template runs agent sessions, and this host has not provided a way to run them (the `runSession` option).",
    )
    expect(context.events).toEqual([])
    expect(context.swarm.templates.find((template) => template.name === "exploreThenImplement")?.needsSessions).toBe(
      true,
    )
  })

  test("a stored run resumed on a host without sessions fails with the same clear error", async () => {
    const hold = gate()
    const host = sessions(async () => {
      await hold.wait()
      return "A plan."
    })
    const first = setup({ runSession: host.runSession })
    const run = first.swarm.start({ template: "exploreThenImplement", input: INPUT, model: "m" })
    await until(() => hold.held() === 3)
    await first.swarm.cancel(run.id)

    const second = setup({ store: first.store })
    await second.swarm.resume(run.id)
    const failed = await second.swarm.wait(run.id)
    expect(failed.status).toBe("failed")
    expect(failed.error).toBe(
      "This template runs agent sessions, and this host has not provided a way to run them (the `runSession` option).",
    )
  })

  test("uses the host's own agent names when it gives them", async () => {
    const host = sessions(() => "Text.")
    const context = setup({
      reply: byLabel({ "plan-judge": () => "The plan." }),
      runSession: host.runSession,
      agents: { explore: "scout", build: "coder" },
    })
    await context.swarm.wait(
      context.swarm.start({ template: "exploreThenImplement", input: { ...INPUT, explorers: 1 }, model: "m" }).id,
    )
    expect(host.calls.map((call) => call.agent)).toEqual(["scout", "coder"])
  })

  test("goes on with the explorers that came back with a plan", async () => {
    const host = sessions((request) => {
      if (angleOf(request) === "location") throw new Error("session crashed")
      if (angleOf(request) === "conventions") return "  "
      return request.agent === "explore" ? "The only plan." : "Done."
    })
    const context = setup({ reply: byLabel({ "plan-judge": () => "The plan." }), runSession: host.runSession })
    const done = await context.swarm.wait(
      context.swarm.start({ template: "exploreThenImplement", input: INPUT, model: "m" }).id,
    )
    expect(done.status).toBe("done")
    expect(board(done)[0]).toBe(
      "explore=done[explorer: location:failed, explorer: conventions:done, explorer: risks:done]",
    )
    expect(user(context.calls[0])).toBe(`Task:\n${INPUT.task}\n\nPlans:\nPlan 1:\nThe only plan.`)
    expect(done.result?.data).toMatchObject({ explorers: { asked: 3, answered: 1 } })
  })

  test("fails before any file is touched when no explorer has a plan, or the judge has none", async () => {
    const host = sessions(() => "")
    const blank = setup({ reply: byLabel({ "plan-judge": () => "The plan." }), runSession: host.runSession })
    const first = await blank.swarm.wait(
      blank.swarm.start({ template: "exploreThenImplement", input: INPUT, model: "m" }).id,
    )
    expect(first.status).toBe("failed")
    expect(first.error).toBe(
      "The explore step needs 1 of its 3 agents, and only 0 answered. explorer: location: The session ended without a plan.",
    )
    expect(blank.calls.length).toBe(0)
    expect(host.calls.every((call) => call.agent === "explore")).toBe(true)

    const other = sessions(() => "A plan.")
    const judge = setup({ reply: byLabel({ "plan-judge": () => "" }), runSession: other.runSession })
    const second = await judge.swarm.wait(
      judge.swarm.start({ template: "exploreThenImplement", input: INPUT, model: "m" }).id,
    )
    expect(second.error).toBe("The plan step failed. judge: The reply was empty.")
    expect(board(second)[2]).toBe("implement=skipped[]")
    expect(other.calls.every((call) => call.agent === "explore")).toBe(true)
  })

  test("an implementer that ends without a summary has still done its work", async () => {
    const host = sessions((request) => (request.agent === "explore" ? "A plan." : ""))
    const context = setup({ reply: byLabel({ "plan-judge": () => "The plan." }), runSession: host.runSession })
    const done = await context.swarm.wait(
      context.swarm.start({ template: "exploreThenImplement", input: { ...INPUT, explorers: 1 }, model: "m" }).id,
    )
    expect(done.status).toBe("done")
    expect(done.result?.text).toBe(
      "The implementer finished without a summary. Open its session to see what it changed.",
    )
    expect(done.result?.data).toMatchObject({ sessionID: "ses_2" })
  })

  test("cancel reaches the sessions through their abort signal", async () => {
    const host = sessions(() => new Promise<string>(() => undefined))
    const context = setup({ runSession: host.runSession })
    const run = context.swarm.start({ template: "exploreThenImplement", input: INPUT, model: "m" })
    await until(() => host.calls.length === 3)
    const cancelled = await context.swarm.cancel(run.id)
    expect(host.calls.map((call) => call.signal?.aborted)).toEqual([true, true, true])
    expect(board(cancelled)).toEqual([
      "explore=skipped[explorer: location:skipped, explorer: conventions:skipped, explorer: risks:skipped]",
      "plan=skipped[]",
      "implement=skipped[]",
    ])
  })
})
