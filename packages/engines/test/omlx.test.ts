import { afterEach, expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { environmentCommand } from "../src/omlx"

const made: string[] = []
afterEach(async () => {
  await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function folder() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bunker-omlx-"))
  made.push(dir)
  return dir
}

test("a script of a Python environment runs through the Python beside it", async () => {
  const bin = path.join(await folder(), "bin")
  await mkdir(bin, { recursive: true })
  await writeFile(path.join(bin, "python"), "")
  expect(environmentCommand(path.join(bin, "omlx"))).toEqual([path.join(bin, "python"), path.join(bin, "omlx")])
})

test("a script with no Python beside it runs as it is", async () => {
  const script = path.join(await folder(), "omlx")
  expect(environmentCommand(script)).toEqual([script])
})
