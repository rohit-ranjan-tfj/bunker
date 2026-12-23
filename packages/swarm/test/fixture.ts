// A swarm wired to a scripted model. Nothing here touches the network or waits on a clock.

import { estimateTokens } from "../src/budget"
import { PERSPECTIVES } from "../src/prompts"
import { createMemoryStore } from "../src/store"
import { createSwarm } from "../src/swarm"
import type { SwarmOptions } from "../src/swarm"
import type { CompleteRequest, Run, RunSession, Store, SwarmEvent } from "../src/types"

export type Script = (request: CompleteRequest, index: number) => string | Promise<string>

/** Routes a call to the reply for its kind of agent, e.g. `voter` for the label "swarm:voter". */
export const byLabel =
  (replies: Record<string, Script>): Script =>
  (request, index) => {
    const reply = replies[(request.label ?? "").replace("swarm:", "")]
    if (!reply) throw new Error(`The script has no reply for ${request.label}`)
    return reply(request, index)
  }

export const system = (request: CompleteRequest) => request.messages[0].content
export const user = (request: CompleteRequest) => request.messages[1].content
export const promptTokens = (request: CompleteRequest) =>
  estimateTokens(request.messages.map((message) => message.content).join(""))

/** Which voter a call belongs to, from 0, read off the perspective line in its system prompt. */
export const voterIndex = (request: CompleteRequest) =>
  PERSPECTIVES.findIndex((perspective) => system(request).includes(perspective))

export const ballot = (answer: string, confidence = 0.8, reason = `I think it is ${answer}.`) =>
  JSON.stringify({ answer, reason, confidence })

/** Holds replies back until the test lets them through, oldest first. */
export function gate() {
  const waiting: (() => void)[] = []
  return {
    wait: () => new Promise<void>((resolve) => waiting.push(resolve)),
    held: () => waiting.length,
    open: (count = waiting.length) => waiting.splice(0, count).forEach((resolve) => resolve()),
  }
}

/** Waits for the swarm to reach a state. Bounded in real time, and returns as soon as the state holds. */
export async function until(check: () => boolean, label = "the expected state") {
  const deadline = Date.now() + 5000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`)
    await Bun.sleep(0)
  }
}

/** The board as one line per stage, e.g. "vote=running[voter 1:done, voter 2:running]". */
export const board = (run: Run) =>
  run.stages.map(
    (stage) =>
      `${stage.name}=${stage.status}[${stage.agents.map((agent) => `${agent.role}:${agent.status}`).join(", ")}]`,
  )

export function setup(
  input: {
    reply?: Script
    limit?: () => number
    contextTokens?: () => number
    runSession?: RunSession
    store?: Store
    usage?: boolean
  } & Pick<SwarmOptions, "templates" | "agents"> = {},
) {
  const calls: CompleteRequest[] = []
  const flight = { now: 0, peak: 0 }
  const events: SwarmEvent[] = []
  const saves: Run[] = []
  const store = input.store ?? createMemoryStore()
  const clock = { now: 1000 }
  const ids = { next: 0 }
  const swarm = createSwarm({
    async complete(request) {
      const index = calls.push(request) - 1
      flight.now += 1
      flight.peak = Math.max(flight.peak, flight.now)
      const text = await Promise.resolve()
        .then(() => (input.reply ?? (() => "ok"))(request, index))
        .finally(() => {
          flight.now -= 1
        })
      return input.usage === false ? { text } : { text, promptTokens: 100, completionTokens: 20 }
    },
    runSession: input.runSession,
    store: {
      ...store,
      async save(run) {
        saves.push(structuredClone(run))
        await store.save(run)
      },
    },
    limit: input.limit ?? (() => 4),
    contextTokens: input.contextTokens ?? (() => 8192),
    now: () => (clock.now += 1),
    id: () => `run-${(ids.next += 1)}`,
    emit: (event) => events.push(event),
    templates: input.templates,
    agents: input.agents,
  })
  /** Every state the whole run went through, oldest first. */
  const states = () => events.flatMap((event) => (event.type === "run.updated" ? [event.run] : []))
  return { swarm, calls, flight, events, saves, store, states }
}
