import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { launch } from "../src/process"

describe("a started program's log", () => {
  test("is added to, never written over, and the last lines are the last thing that happened", async () => {
    const folder = await mkdtemp(path.join(os.tmpdir(), "bunker-log-"))
    const logPath = path.join(folder, "logs", "engine.log")
    const run = (word: string) =>
      launch({ command: ["/bin/sh", "-c", `echo ${word}; echo ${word}-again >&2`], logPath }).exited
    await run("first")
    await run("second")
    const lines = (await readFile(logPath, "utf8")).split("\n").filter((line) => line && !line.startsWith("---"))
    expect(lines).toEqual(["first", "first-again", "second", "second-again"])
    await rm(folder, { recursive: true })
  })

  test("keeps keys on the command line out of the file", async () => {
    const folder = await mkdtemp(path.join(os.tmpdir(), "bunker-log-"))
    const logPath = path.join(folder, "engine.log")
    await launch({ command: ["/bin/sh", "-c", "true", "--api-key", "not-for-the-log"], logPath }).exited
    const text = await readFile(logPath, "utf8")
    expect(text).toContain("--api-key (hidden)")
    expect(text).not.toContain("not-for-the-log")
    await rm(folder, { recursive: true })
  })

  test("a log that has grown large is set aside when the next program starts", async () => {
    const folder = await mkdtemp(path.join(os.tmpdir(), "bunker-log-"))
    const logPath = path.join(folder, "engine.log")
    await writeFile(logPath, "x".repeat(9 * 1024 * 1024))
    await launch({ command: ["/bin/sh", "-c", "echo fresh"], logPath }).exited
    expect(existsSync(`${logPath}.1`)).toBe(true)
    const text = await readFile(logPath, "utf8")
    expect(text.length).toBeLessThan(500)
    expect(text).toContain("fresh")
    await rm(folder, { recursive: true })
  })
})
