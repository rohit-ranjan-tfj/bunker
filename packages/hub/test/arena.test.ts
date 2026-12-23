import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { ArenaInfo, ArenaRun, HubEvent } from "../src/api"
import { createArena } from "../src/arena"
import type { StreamInput, StreamOutput } from "../src/complete"
import { createDb } from "../src/db"
import { createRouter } from "../src/router"

const prefix = "/api/bunker"
const models = [
  { id: "m/small", name: "Small", quant: "4bit" },
  { id: "m/large", name: "Large", quant: "4bit" },
  { id: "m/odd", name: "Odd" },
]

describe("arena", () => {
  const cleanup: (() => Promise<unknown>)[] = []
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((stop) => stop()))
  })

  async function start(input: { stream?: (request: StreamInput) => Promise<StreamOutput>; loaded?: string } = {}) {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "bunker-arena-")))
    const db = createDb(dir)
    const router = createRouter(prefix)
    const events: HubEvent[] = []
    const asked: string[] = []
    const arena = createArena({
      db,
      router,
      emit: (event) => events.push(event),
      models: async () => models,
      loaded: () => input.loaded,
      stream: async (request) => {
        asked.push(request.model)
        if (input.stream) return input.stream(request)
        request.onText(`Answer from ${request.model}`, "answer")
        return {
          text: `Answer from ${request.model}`,
          thinking: "",
          completionTokens: 40,
          firstMs: 300,
          writingMs: 2000,
          durationMs: 2300,
        }
      },
    })
    cleanup.push(async () => {
      arena.close()
      db.close()
      await rm(dir, { recursive: true, force: true })
    })
    const call = async <T>(method: string, route: string, body?: unknown) => {
      const response = await router.fetch(
        new Request(`http://localhost${prefix}${route}`, { method, body: body ? JSON.stringify(body) : undefined }),
      )
      return { status: response.status, body: (await response.json()) as T }
    }
    return { arena, call, events, asked, db, router }
  }

  test("each model answers in turn, the loaded one first, and the answers are kept", async () => {
    const hub = await start({ loaded: "m/large" })
    const made = await hub.call<ArenaRun>("POST", "/arena", {
      prompt: " Why is the sky blue? ",
      models: ["m/small", "m/large"],
    })
    expect(made.status).toBe(200)
    expect(made.body.prompt).toBe("Why is the sky blue?")
    await hub.arena.idle()
    expect(hub.asked).toEqual(["m/large", "m/small"])
    const run = (await hub.call<ArenaRun>("GET", `/arena/run?id=${made.body.id}`)).body
    expect(run.status).toBe("done")
    // Shown in the order they were chosen, whatever order they ran in.
    expect(run.answers.map((answer) => [answer.name, answer.status, answer.text])).toEqual([
      ["Small 4bit", "done", "Answer from m/small"],
      ["Large 4bit", "done", "Answer from m/large"],
    ])
    expect(run.answers[0].tokensPerSecond).toBe(20)
    expect(run.answers[0].firstMs).toBe(300)
    expect(hub.events.some((event) => event.type === "arena.updated")).toBe(true)
    const info = (await hub.call<ArenaInfo>("GET", "/arena")).body
    expect(info.running).toBeUndefined()
    expect(info.runs[0].models).toEqual(["Small 4bit", "Large 4bit"])
  })

  test("what cannot be compared is refused with a reason", async () => {
    const hub = await start()
    expect((await hub.call("POST", "/arena", { prompt: "", models: ["m/small", "m/large"] })).status).toBe(400)
    expect((await hub.call("POST", "/arena", { prompt: "x", models: ["m/small"] })).status).toBe(400)
    expect((await hub.call("POST", "/arena", { prompt: "x", models: ["m/small", "m/small"] })).status).toBe(400)
    expect((await hub.call("POST", "/arena", { prompt: "x", models: ["m/small", "m/gone"] })).status).toBe(400)
  })

  test("one model failing does not stop the others", async () => {
    const hub = await start({
      stream: async (request) => {
        if (request.model === "m/odd") throw new Error("The engine stopped.")
        return { text: "fine", thinking: "", writingMs: 0, durationMs: 10 }
      },
    })
    const made = await hub.call<ArenaRun>("POST", "/arena", { prompt: "x", models: ["m/odd", "m/small"] })
    await hub.arena.idle()
    const run = (await hub.call<ArenaRun>("GET", `/arena/run?id=${made.body.id}`)).body
    expect(run.answers.map((answer) => [answer.status, answer.error])).toEqual([
      ["failed", "The engine stopped."],
      ["done", undefined],
    ])
    expect(run.status).toBe("done")
  })

  test("only one comparison at a time, and stopping ends it", async () => {
    const gate = Promise.withResolvers<void>()
    const hub = await start({
      stream: (request) =>
        new Promise((resolve, reject) => {
          request.signal?.addEventListener("abort", () => reject(new Error("aborted")))
          void gate.promise.then(() => resolve({ text: "late", thinking: "", writingMs: 0, durationMs: 1 }))
        }),
    })
    const made = await hub.call<ArenaRun>("POST", "/arena", { prompt: "x", models: ["m/small", "m/large"] })
    expect((await hub.call("POST", "/arena", { prompt: "y", models: ["m/small", "m/large"] })).status).toBe(409)
    expect((await hub.call<ArenaInfo>("GET", "/arena")).body.running).toBe(made.body.id)
    await hub.call("POST", "/arena/stop")
    await hub.arena.idle()
    gate.resolve()
    const run = (await hub.call<ArenaRun>("GET", `/arena/run?id=${made.body.id}`)).body
    expect(run.status).toBe("stopped")
    expect(run.answers.map((answer) => answer.status)).toEqual(["stopped", "stopped"])
    expect(hub.asked).toEqual(["m/small"])
  })

  test("picks add up to a tally, and a comparison can be deleted", async () => {
    const hub = await start()
    const first = (await hub.call<ArenaRun>("POST", "/arena", { prompt: "a", models: ["m/small", "m/large"] })).body
    await hub.arena.idle()
    const second = (await hub.call<ArenaRun>("POST", "/arena", { prompt: "b", models: ["m/small", "m/large"] })).body
    await hub.arena.idle()
    await hub.call("POST", "/arena/pick", { id: first.id, model: "m/large" })
    await hub.call("POST", "/arena/pick", { id: second.id, model: "m/large" })
    expect((await hub.call("POST", "/arena/pick", { id: second.id, model: "m/odd" })).status).toBe(400)
    const info = (await hub.call<ArenaInfo>("GET", "/arena")).body
    expect(info.tally).toEqual([
      { model: "m/large", name: "Large 4bit", picked: 2, shown: 2 },
      { model: "m/small", name: "Small 4bit", picked: 0, shown: 2 },
    ])
    // Taking a pick back, then deleting.
    await hub.call("POST", "/arena/pick", { id: second.id })
    expect((await hub.call<ArenaInfo>("GET", "/arena")).body.tally[0].picked).toBe(1)
    const after = (await hub.call<ArenaInfo>("DELETE", "/arena", { id: first.id })).body
    expect(after.runs.map((run) => run.id)).toEqual([second.id])
  })

  test("a run cut short by a restart shows as stopped", async () => {
    const hub = await start()
    const record: ArenaRun = {
      id: "old",
      at: 1,
      prompt: "x",
      thinking: false,
      maxTokens: 100,
      status: "running",
      answers: [
        { model: "m/small", name: "Small", status: "done", text: "ok" },
        { model: "m/large", name: "Large", status: "writing", text: "half" },
      ],
    }
    hub.db.records<ArenaRun>("arena").put("old", record)
    createArena({
      db: hub.db,
      router: createRouter("/other"),
      emit: () => undefined,
      models: async () => models,
      loaded: () => undefined,
      stream: async () => ({ text: "", thinking: "", writingMs: 0, durationMs: 0 }),
    })
    const kept = hub.db.records<ArenaRun>("arena").get("old")
    expect(kept?.status).toBe("stopped")
    expect(kept?.answers.map((answer) => answer.status)).toEqual(["done", "stopped"])
  })
})
