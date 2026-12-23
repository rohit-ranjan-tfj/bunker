import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { EngineCache } from "../src/api"
import { createHub } from "../src/hub"

describe("the engine's cache on disk", () => {
  const made: string[] = []
  const closers: Array<() => Promise<void>> = []
  afterEach(async () => {
    await Promise.all(closers.splice(0).map((close) => close()))
    await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  async function start() {
    const dir = await mkdtemp(path.join(os.tmpdir(), "bunker-cache-"))
    made.push(dir)
    const hub = await createHub({ home: dir, fake: true, sampleEveryMs: 60_000 })
    closers.push(() => hub.close())
    const call = async (method: string) => {
      const response = await hub.fetch(new Request(`http://bunker.test/api/bunker/engines/cache`, { method }))
      expect(response?.status).toBe(200)
      return (await response!.json()) as EngineCache
    }
    return { dir, call }
  }

  test("nothing kept is reported as nothing, with the limit", async () => {
    const { call } = await start()
    expect(await call("GET")).toEqual({ bytes: 0, limitBytes: 4 * 1024 ** 3 })
  })

  test("what is kept is counted, and clearing removes it", async () => {
    const { dir, call } = await start()
    const folder = path.join(dir, "state", "omlx", "cache")
    await mkdir(path.join(folder, "a"), { recursive: true })
    await writeFile(path.join(folder, "a", "block"), new Uint8Array(300_000))
    expect((await call("GET")).bytes).toBeGreaterThanOrEqual(300_000)
    expect((await call("DELETE")).bytes).toBe(0)
    expect(existsSync(folder)).toBe(false)
  })
})
