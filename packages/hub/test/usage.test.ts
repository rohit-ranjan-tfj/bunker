import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { UsageInfo } from "../src/api"
import { createDb } from "../src/db"
import { createRouter } from "../src/router"
import { createUsage, dayOf, workOf, type Served } from "../src/usage"

const DAY = 86_400_000

describe("usage", () => {
  const cleanup: (() => Promise<unknown>)[] = []
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((stop) => stop()))
  })

  async function start(at = new Date(2026, 11, 24, 10, 0).getTime()) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "bunker-usage-"))
    const db = createDb(dir)
    const router = createRouter("/api/bunker")
    const clock = { now: at }
    const make = () =>
      createUsage({
        db,
        router: createRouter("/api/bunker"),
        name: (id) => (id === "mlx/a" ? "Model A" : undefined),
        now: () => clock.now,
      })
    const usage = createUsage({
      db,
      router,
      name: (id) => (id === "mlx/a" ? "Model A" : undefined),
      now: () => clock.now,
    })
    cleanup.push(async () => {
      db.close()
      await rm(dir, { recursive: true, force: true })
    })
    const served = (input: Partial<Served>): Served => ({
      model: "mlx/a",
      ok: true,
      promptTokens: 100,
      completionTokens: 20,
      waitMs: 500,
      totalMs: 2_500,
      at: clock.now,
      agent: "chat",
      ...input,
    })
    const get = async (query = "") =>
      (await (await router.fetch(new Request(`http://bunker.test/api/bunker/usage${query}`))).json()) as UsageInfo
    return { usage, clock, served, get, make, router }
  }

  test("requests are counted by day, by model and by what they were for", async () => {
    const { usage, clock, served, get } = await start()
    usage.record(served({}))
    usage.record(served({ agent: "code", promptTokens: 1000, completionTokens: 300 }))
    usage.record(served({ kind: "title", promptTokens: 50, completionTokens: 8 }))
    usage.record(served({ model: "gguf/b", agent: undefined, ok: false, completionTokens: 0 }))
    usage.record(served({ at: clock.now - DAY, promptTokens: 10, completionTokens: 5 }))

    const info = await get("?days=3")
    expect(info.days.map((day) => [day.day, day.requests])).toEqual([
      ["2026-12-22", 0],
      ["2026-12-23", 1],
      ["2026-12-24", 4],
    ])
    expect(info.total).toEqual({ requests: 5, failed: 1, promptTokens: 1260, completionTokens: 333, busyMs: 10_000 })
    expect(info.models.map((model) => [model.name, model.requests, model.failed])).toEqual([
      ["Model A", 4, 0],
      ["b", 1, 1],
    ])
    expect(info.work.map((item) => [item.work, item.requests])).toEqual([
      ["code", 1],
      ["chat", 2],
      ["features", 1],
      ["housekeeping", 1],
    ])
    expect(info.since).toBe("2026-12-23")
  })

  test("a span leaves out what is older, and the tally survives a restart", async () => {
    const { usage, clock, served, get, make } = await start()
    usage.record(served({ at: clock.now - 40 * DAY }))
    usage.record(served({}))
    expect((await get("?days=30")).total.requests).toBe(1)
    expect((await get("?days=60")).total.requests).toBe(2)
    expect((await get()).days).toHaveLength(30)
    expect((await make().info(60)).total.requests).toBe(2)
  })

  test("days older than the history kept are dropped at start", async () => {
    const { usage, clock, served, make } = await start()
    usage.record(served({ at: clock.now - 500 * DAY }))
    usage.record(served({}))
    expect((await make().info(366)).since).toBe("2026-12-24")
  })

  test("clearing forgets everything", async () => {
    const { usage, served, get, router } = await start()
    usage.record(served({}))
    await router.fetch(new Request("http://bunker.test/api/bunker/usage", { method: "DELETE" }))
    const info = await get()
    expect(info.total.requests).toBe(0)
    expect(info.since).toBeUndefined()
  })

  test("a day is the day on this Mac's clock, and work is named by pane", () => {
    expect(dayOf(new Date(2026, 0, 5, 23, 59).getTime())).toBe("2026-01-05")
    expect(workOf({ agent: "explore" })).toBe("work")
    expect(workOf({ agent: "summary" })).toBe("housekeeping")
    expect(workOf({ kind: "compaction", agent: "code" })).toBe("housekeeping")
    expect(workOf({})).toBe("features")
    expect(workOf({ kind: "generate", agent: "personal" })).toBe("voice")
  })
})
