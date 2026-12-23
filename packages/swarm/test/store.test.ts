import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createFileStore, createMemoryStore } from "../src/store"
import { createSwarm } from "../src/swarm"
import type { Run } from "../src/types"
import { ballot } from "./fixture"

const cleanup: string[] = []
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function folder() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bunker-swarm-"))
  cleanup.push(dir)
  return path.join(dir, "runs")
}

const run = (id: string, createdAt = 1): Run => ({
  id,
  template: "vote",
  title: "A run",
  input: { question: "Why?" },
  model: "m",
  status: "done",
  stages: [],
  createdAt,
  updatedAt: createdAt,
  tokens: { prompt: 0, completion: 0 },
})

describe("memory store", () => {
  test("keeps its own copies", async () => {
    const store = createMemoryStore()
    const saved = run("a")
    await store.save(saved)
    saved.title = "Changed after saving"
    const loaded = await store.load("a")
    expect(loaded?.title).toBe("A run")
    if (loaded) loaded.title = "Changed after loading"
    expect((await store.load("a"))?.title).toBe("A run")
    expect((await store.list()).map((entry) => entry.id)).toEqual(["a"])
    await store.remove("a")
    expect(await store.load("a")).toBeUndefined()
  })
})

describe("file store", () => {
  test("saves, loads, lists and removes runs as files", async () => {
    const directory = await folder()
    const store = createFileStore(directory)
    expect(await store.list()).toEqual([])
    expect(await store.load("a")).toBeUndefined()
    await store.save(run("a", 1))
    await store.save(run("b", 2))
    await store.save({ ...run("a", 1), title: "Saved again" })
    expect((await readdir(directory)).toSorted()).toEqual(["a.json", "b.json"])
    expect(await store.load("a")).toEqual({ ...run("a", 1), title: "Saved again" })
    expect((await store.list()).map((entry) => entry.id).toSorted()).toEqual(["a", "b"])
    // A second store on the same folder is what a restarted process sees.
    expect(await createFileStore(directory).load("b")).toEqual(run("b", 2))
    await store.remove("a")
    await store.remove("never-there")
    expect(await store.load("a")).toBeUndefined()
    expect(await readdir(directory)).toEqual(["b.json"])
  })

  test("treats an id that is not a plain name as a run that does not exist", async () => {
    const directory = await folder()
    const store = createFileStore(directory)
    await Bun.write(path.join(directory, "..", "outside.json"), JSON.stringify(run("outside")))
    expect(await store.load("../outside")).toBeUndefined()
    await store.remove("../outside")
    expect(await Bun.file(path.join(directory, "..", "outside.json")).exists()).toBe(true)
    expect(
      await store.save(run("../escape")).then(
        () => "saved",
        (error: Error) => error.message,
      ),
    ).toBe("Not a usable run id: ../escape")
  })

  test("skips files that are not runs", async () => {
    const directory = await folder()
    const store = createFileStore(directory)
    await store.save(run("a"))
    await Bun.write(path.join(directory, "broken.json"), "{ not json")
    await Bun.write(path.join(directory, "notes.txt"), "hello")
    expect((await store.list()).map((entry) => entry.id)).toEqual(["a"])
  })

  test("a swarm on a file store leaves a finished run on disk", async () => {
    const directory = await folder()
    const swarm = createSwarm({
      complete: async () => ({ text: ballot("yes") }),
      store: createFileStore(directory),
      limit: () => 2,
      contextTokens: () => 4096,
      id: () => "run-on-disk",
    })
    const done = await swarm.wait(
      swarm.start({ template: "vote", input: { question: "Is it?", options: ["yes", "no"], voters: 3 }, model: "m" })
        .id,
    )
    expect(done.status).toBe("done")
    expect(await readdir(directory)).toEqual(["run-on-disk.json"])
    expect(await createFileStore(directory).load("run-on-disk")).toEqual(JSON.parse(JSON.stringify(done)))
  })
})
