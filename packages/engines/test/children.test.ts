import { afterAll, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { adopt, noted, startedAt, track } from "../src/children"

const folder = await mkdtemp(path.join(os.tmpdir(), "bunker-children-"))
const sleeper = () => Bun.spawn(["/bin/sleep", "60"], { stdout: "ignore", stderr: "ignore" })
const extra: { kill(): void }[] = []

afterAll(async () => {
  extra.forEach((child) => child.kill())
  await rm(folder, { recursive: true, force: true })
})

describe("programs the server starts", () => {
  test("one left running by a server that died is stopped by the next", async () => {
    const orphan = sleeper()
    extra.push(orphan)
    const file = path.join(folder, "left.json")
    await Bun.write(
      file,
      JSON.stringify([
        { pid: orphan.pid, started: await startedAt(orphan.pid), command: "sleep" },
        // The same number given to a different, later program: not ours to stop.
        { pid: process.pid, started: "Thu Jan  1 00:00:00 2026", command: "someone else" },
        { pid: 999_999, started: "Thu Jan  1 00:00:00 2026", command: "long gone" },
      ]),
    )
    const stopped = await adopt(file)
    expect(stopped.map((entry) => entry.pid)).toEqual([orphan.pid])
    expect(await orphan.exited).not.toBe(0)
    expect(await noted()).toEqual([])
  })

  test("a program is noted while it runs and forgotten when it ends", async () => {
    await adopt(path.join(folder, "now.json"))
    const child = sleeper()
    extra.push(child)
    await track(child, "sleep")
    const entries = await noted()
    expect(entries.map((entry) => [entry.pid, entry.command])).toEqual([[child.pid, "sleep"]])
    expect(entries[0].started).toBe(await startedAt(child.pid))
    child.kill()
    await child.exited
    await Bun.sleep(50)
    expect(await noted()).toEqual([])
  })

  test("a program this server is running is never stopped as a leftover", async () => {
    const file = path.join(folder, "mine.json")
    await adopt(file)
    const child = sleeper()
    extra.push(child)
    await track(child, "sleep")
    expect(await adopt(file)).toEqual([])
    expect(await startedAt(child.pid)).not.toBe("")
    expect((await noted()).map((entry) => entry.pid)).toEqual([child.pid])
    child.kill()
    await child.exited
  })
})
