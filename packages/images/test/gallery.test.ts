import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { createGallery } from "../src"
import type { ImageRecord } from "../src"
import { klein, start } from "./harness"

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((stop) => stop()))
})

/** An engine whose clock moves one second with every reading, so pictures have an order. */
async function setup() {
  const clock = { at: 1_800_000_000_000 }
  return start(cleanup, { now: () => (clock.at += 1_000) })
}

describe("gallery", () => {
  test("keeps every picture as a PNG with a sidecar that says how it was made", async () => {
    const { images, home, events } = await setup()
    const job = await images.generate({
      model: klein,
      prompt: "a lighthouse at dusk",
      seed: 7,
      width: 768,
      height: 512,
    })
    const done = await images.jobs.wait(job.id)
    const folder = path.join(home, "files", "images")
    expect((await readdir(folder)).toSorted()).toEqual([`${job.id}.json`, `${job.id}.png`])
    expect([...(await Bun.file(path.join(folder, `${job.id}.png`)).bytes()).slice(0, 8)]).toEqual(PNG_SIGNATURE)

    const record: ImageRecord = {
      id: job.id,
      path: path.join(folder, `${job.id}.png`),
      kind: "generate",
      prompt: "a lighthouse at dusk",
      negativePrompt: undefined,
      model: klein.id,
      variant: "flux3-image-klein",
      seed: 7,
      steps: 16,
      guidance: undefined,
      width: 768,
      height: 512,
      references: [],
      strength: undefined,
      scale: undefined,
      seconds: 0.02,
      created: expect.any(Number),
      from: undefined,
    }
    expect(done.output).toEqual(record)
    expect(await images.gallery.get(job.id)).toEqual(record)
    // The sidecar holds the record without the path, which follows from where the folder is.
    expect(await Bun.file(path.join(folder, `${job.id}.json`)).json()).toEqual({
      version: 1,
      id: job.id,
      kind: "generate",
      prompt: "a lighthouse at dusk",
      model: klein.id,
      variant: "flux3-image-klein",
      seed: 7,
      steps: 16,
      width: 768,
      height: 512,
      references: [],
      seconds: 0.02,
      created: done.output?.created,
    })
    expect(events.filter((event) => event.type === "gallery")).toEqual([
      { type: "gallery", action: "added", id: job.id },
    ])
  })

  test("lists the newest first, rebuilt from the sidecars", async () => {
    const { images, home } = await setup()
    const jobs = [
      await images.generate({ model: klein, prompt: "first" }),
      await images.generate({ model: klein, prompt: "second" }),
      await images.generate({ model: klein, prompt: "third" }),
    ]
    await Promise.all(jobs.map((job) => images.jobs.wait(job.id)))
    expect((await images.gallery.list()).map((record) => record.prompt)).toEqual(["third", "second", "first"])

    // Another gallery over the same folder sees the same pictures: nothing is kept in memory.
    const again = createGallery({ dir: path.join(home, "files", "images") })
    expect((await again.list()).map((record) => record.id)).toEqual(jobs.map((job) => job.id).toReversed())
  })

  test("remove deletes the picture and its sidecar", async () => {
    const { images, home, events } = await setup()
    const kept = await images.jobs.wait((await images.generate({ model: klein, prompt: "kept" })).id)
    const gone = await images.jobs.wait((await images.generate({ model: klein, prompt: "gone" })).id)

    expect(await images.gallery.remove(gone.id)).toBe(true)
    expect((await readdir(path.join(home, "files", "images"))).toSorted()).toEqual([
      `${kept.id}.json`,
      `${kept.id}.png`,
    ])
    expect((await images.gallery.list()).map((record) => record.id)).toEqual([kept.id])
    expect(await images.gallery.get(gone.id)).toBeUndefined()
    expect(events.at(-1)).toEqual({ type: "gallery", action: "removed", id: gone.id })
    expect(await images.gallery.remove(gone.id)).toBe(false)
  })

  test("an edit that starts from a gallery picture records where it came from", async () => {
    const { images, home, commands } = await setup()
    const original = await images.jobs.wait((await images.generate({ model: klein, prompt: "a fox" })).id)
    const extra = path.join(home, "scarf.png")
    await Bun.write(extra, "stands in for a picture")
    const edit = await images.edit({
      model: klein,
      prompt: "wearing the scarf",
      from: original.id,
      references: [extra],
    })
    const done = await images.jobs.wait(edit.id)

    const source = original.output?.path
    expect(commands().findLast((command) => command.cmd === "generate")).toMatchObject({ references: [source, extra] })
    expect(done.output).toMatchObject({ kind: "edit", from: original.id, references: [source, extra] })
    // The fake reports 640 x 480 when no size is asked for; the record takes what the worker reports.
    expect(done.output).toMatchObject({ width: 640, height: 480 })
    expect((await images.gallery.list()).map((record) => record.from)).toEqual([original.id, undefined])
  })

  test("ignores what is not a picture with a sidecar, and ids that are not ids", async () => {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), "bunker-gallery-")))
    cleanup.push(() => rm(dir, { recursive: true, force: true }))
    const changes: string[] = []
    const gallery = createGallery({ dir, onChange: (action, id) => changes.push(`${action} ${id}`) })
    expect(await gallery.list()).toEqual([])

    const record = (id: string, created: number): ImageRecord => ({
      id,
      path: gallery.file(id),
      kind: "generate",
      prompt: id,
      model: klein.id,
      variant: "flux3-image-klein",
      seed: 1,
      steps: 16,
      width: 512,
      height: 512,
      references: [],
      seconds: 60,
      created,
    })
    await Bun.write(gallery.file("older"), "png")
    await gallery.add(record("older", 100))
    await Bun.write(gallery.file("newer"), "png")
    await gallery.add(record("newer", 200))
    // A sidecar whose picture is gone, a picture without a sidecar, a sidecar that is not one, a stray file.
    await gallery.add(record("orphan", 300))
    await Bun.write(gallery.file("copied-in"), "png")
    await Bun.write(gallery.file("garbled"), "png")
    await Bun.write(path.join(dir, "garbled.json"), "{ not json")
    await Bun.write(path.join(dir, "notes.txt"), "hello")

    expect((await gallery.list()).map((item) => item.id)).toEqual(["newer", "older"])
    expect(await gallery.get("orphan")).toBeUndefined()
    expect(await gallery.get("garbled")).toBeUndefined()
    expect(await gallery.get("../older")).toBeUndefined()
    expect(await gallery.remove("../older")).toBe(false)
    expect(() => gallery.file("../../etc/passwd")).toThrow("Not a picture id")
    expect(existsSync(gallery.file("older"))).toBe(true)
    expect(changes).toEqual(["added older", "added newer", "added orphan"])
  })
})
