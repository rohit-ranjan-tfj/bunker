import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, realpath, rm, symlink } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createStore, StoreError } from "../src/store"

const cleanup: string[] = []

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const TREE: Record<string, number> = {
  "mlx/mlx-community/Tiny-4bit/config.json": 300,
  "mlx/mlx-community/Tiny-4bit/model.safetensors": 5000,
  "mlx/mlx-community/Tiny-4bit/tokenizer/vocab.json": 700,
  // A download that has not finished: only partial weights so far.
  "mlx/mlx-community/Half-8bit/model.safetensors.part": 4000,
  "mlx/mlx-community/Half-8bit/model.safetensors.part.json": 60,
  "mlx/lonely/Config-Only/config.json": 10,
  "image/mflux-community/flux-mflux-q4/model_index.json": 40,
  "image/mflux-community/flux-mflux-q4/transformer/0.safetensors": 9000,
  "image/mflux-community/flux-mflux-q4/vae/0.safetensors": 1000,
  "gguf/unsloth/Tiny-GGUF/Tiny-Q4_K_M.gguf": 2000,
  "gguf/unsloth/Tiny-GGUF/Tiny-Q8_0-00001-of-00002.gguf": 3000,
  "gguf/unsloth/Tiny-GGUF/Tiny-Q8_0-00002-of-00002.gguf": 1500,
  "gguf/unsloth/Tiny-GGUF/mmproj-F16.gguf": 600,
  "gguf/unsloth/Tiny-GGUF/Tiny-Q2_K.gguf.part": 900,
  "gguf/acme/Solo-GGUF/solo-iq4_xs.gguf": 800,
  "gguf/acme/Solo-GGUF/mmproj-solo-f16.gguf": 200,
  "other/acme/thing/pytorch_model.bin": 1200,
  "other/acme/thing/README.md": 50,
}

async function prepare() {
  // The canonical path, so the paths the store reports can be compared as they are.
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "bunker-store-")))
  cleanup.push(dir)
  const root = path.join(dir, "models")
  await Promise.all(Object.entries(TREE).map(([file, size]) => Bun.write(path.join(root, file), "x".repeat(size))))
  return { dir, root, store: createStore({ root, freeBytes: async () => 123_456 }) }
}

describe("list", () => {
  test("finds every installed model and nothing that is still downloading", async () => {
    const context = await prepare()
    const found = await context.store.list()
    expect(found.map((model) => [model.id, model.format, model.quant, model.bytes])).toEqual([
      ["gguf/acme/Solo-GGUF/solo-iq4_xs.gguf", "gguf", "IQ4_XS", 800],
      ["gguf/unsloth/Tiny-GGUF/Tiny-Q4_K_M.gguf", "gguf", "Q4_K_M", 2000],
      ["gguf/unsloth/Tiny-GGUF/Tiny-Q8_0-00001-of-00002.gguf", "gguf", "Q8_0", 4500],
      ["mflux/mflux-community/flux-mflux-q4", "mflux", "q4", 10040],
      ["mlx/mlx-community/Tiny-4bit", "mlx", "4bit", 6000],
      ["other/acme/thing", "other", undefined, 1250],
    ])
  })

  test("reports where each model lives and what sits beside it", async () => {
    const context = await prepare()
    const found = await context.store.list()
    const byId = new Map(found.map((model) => [model.id, model]))
    expect(byId.get("mlx/mlx-community/Tiny-4bit")).toMatchObject({
      repo: "mlx-community/Tiny-4bit",
      path: path.join(context.root, "mlx/mlx-community/Tiny-4bit"),
      companions: [],
    })
    expect(byId.get("mflux/mflux-community/flux-mflux-q4")?.path).toBe(
      path.join(context.root, "image/mflux-community/flux-mflux-q4"),
    )
    expect(byId.get("gguf/unsloth/Tiny-GGUF/Tiny-Q8_0-00001-of-00002.gguf")).toMatchObject({
      repo: "unsloth/Tiny-GGUF",
      path: path.join(context.root, "gguf/unsloth/Tiny-GGUF/Tiny-Q8_0-00001-of-00002.gguf"),
      companions: [path.join(context.root, "gguf/unsloth/Tiny-GGUF/mmproj-F16.gguf")],
    })
    expect(byId.get("gguf/acme/Solo-GGUF/solo-iq4_xs.gguf")?.companions).toEqual([
      path.join(context.root, "gguf/acme/Solo-GGUF/mmproj-solo-f16.gguf"),
    ])
    expect(found.every((model) => model.modified > 0)).toBe(true)
  })

  test("an empty or missing root has nothing installed", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "bunker-store-"))
    cleanup.push(dir)
    expect(await createStore({ root: path.join(dir, "nothing-here") }).list()).toEqual([])
  })
})

describe("remove", () => {
  test("deletes a model folder and the folders it leaves empty", async () => {
    const context = await prepare()
    expect(await context.store.remove("other/acme/thing")).toEqual({ freedBytes: 1250 })
    expect(await readdir(context.root)).not.toContain("other")
    expect(await context.store.remove("mlx/mlx-community/Tiny-4bit")).toEqual({ freedBytes: 6000 })
    // The org folder still holds another repository, so it stays.
    expect(await readdir(path.join(context.root, "mlx/mlx-community"))).toEqual(["Half-8bit"])
    expect((await context.store.list()).map((model) => model.format)).toEqual(["gguf", "gguf", "gguf", "mflux"])
  })

  test("deletes one gguf model and keeps the projector while another model may need it", async () => {
    const context = await prepare()
    const folder = path.join(context.root, "gguf/unsloth/Tiny-GGUF")
    expect(await context.store.remove("gguf/unsloth/Tiny-GGUF/Tiny-Q4_K_M.gguf")).toEqual({ freedBytes: 2000 })
    expect((await readdir(folder)).toSorted()).toEqual([
      "Tiny-Q2_K.gguf.part",
      "Tiny-Q8_0-00001-of-00002.gguf",
      "Tiny-Q8_0-00002-of-00002.gguf",
      "mmproj-F16.gguf",
    ])
    // The last model takes every part of its split set and the projector with it; the unfinished download stays.
    expect(await context.store.remove("gguf/unsloth/Tiny-GGUF/Tiny-Q8_0-00001-of-00002.gguf")).toEqual({
      freedBytes: 3000 + 1500 + 600,
    })
    expect(await readdir(folder)).toEqual(["Tiny-Q2_K.gguf.part"])
  })

  test("removing the only gguf model clears its folders away", async () => {
    const context = await prepare()
    expect(await context.store.remove("gguf/acme/Solo-GGUF/solo-iq4_xs.gguf")).toEqual({ freedBytes: 1000 })
    expect(await readdir(path.join(context.root, "gguf"))).toEqual(["unsloth"])
  })

  test("download bookkeeping left beside a removed model goes with it", async () => {
    const context = await prepare()
    await Bun.write(path.join(context.root, "gguf/acme/Solo-GGUF/.cache/huggingface/CACHEDIR.TAG"), "tag")
    await context.store.remove("gguf/acme/Solo-GGUF/solo-iq4_xs.gguf")
    expect(await readdir(path.join(context.root, "gguf"))).toEqual(["unsloth"])
  })

  test("refuses anything outside the root", async () => {
    const context = await prepare()
    const outside = path.join(context.dir, "outside")
    await Bun.write(path.join(outside, "keep.safetensors"), "precious")
    await mkdir(path.join(context.root, "mlx/evil"), { recursive: true })
    await symlink(outside, path.join(context.root, "mlx/evil/link"))

    const refused = await Promise.all(
      ["mlx/../../outside", "gguf/../../outside/keep.safetensors", "mlx/evil/link", "other/acme/../../../outside"].map(
        (id) => context.store.remove(id).catch((cause: unknown) => cause),
      ),
    )
    refused.forEach((error) => {
      expect(error).toBeInstanceOf(StoreError)
      expect(error).toMatchObject({ reason: "outside" })
    })
    expect(await Bun.file(path.join(outside, "keep.safetensors")).text()).toBe("precious")
  })

  test("refuses ids that name more than one model, and reports what is not there", async () => {
    const context = await prepare()
    const reasons = await Promise.all(
      [
        "mlx/mlx-community",
        "mlx/mlx-community/Tiny-4bit/..",
        "mlx/mlx-community/Tiny-4bit/config.json",
        "gguf/unsloth/Tiny-GGUF",
        "weights/acme/thing",
        "mlx/mlx-community/Gone-4bit",
        "gguf/unsloth/Tiny-GGUF/Gone-Q4_K_M.gguf",
        "gguf/unsloth/Tiny-GGUF/mmproj-F16.gguf",
      ].map((id) =>
        context.store.remove(id).then(
          () => "removed",
          (cause: unknown) => (cause instanceof StoreError ? cause.reason : "unexpected"),
        ),
      ),
    )
    expect(reasons).toEqual(["invalid", "invalid", "invalid", "invalid", "invalid", "missing", "missing", "missing"])
    expect((await context.store.list()).length).toBe(6)
  })
})

describe("usage and dest", () => {
  test("adds up everything under the root, partial files included", async () => {
    const context = await prepare()
    const usage = await context.store.usage()
    expect(usage.modelsBytes).toBe(Object.values(TREE).reduce((sum, size) => sum + size, 0))
    expect(usage.freeBytes).toBe(123_456)
    expect(usage.totalBytes).toBeGreaterThan(usage.modelsBytes)
  })

  test("reads the real disk when no probe is injected, even before the root exists", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "bunker-store-"))
    cleanup.push(dir)
    const usage = await createStore({ root: path.join(dir, "not/yet/there") }).usage()
    expect(usage.modelsBytes).toBe(0)
    expect(usage.freeBytes).toBeGreaterThan(0)
    expect(usage.totalBytes).toBeGreaterThanOrEqual(usage.freeBytes)
  })

  test("each format has its own folder", async () => {
    const context = await prepare()
    expect(context.store.dest({ repo: "mlx-community/Tiny-4bit", format: "mlx" })).toBe(
      path.join(context.root, "mlx/mlx-community/Tiny-4bit"),
    )
    expect(context.store.dest({ repo: "unsloth/Tiny-GGUF", format: "gguf" })).toBe(
      path.join(context.root, "gguf/unsloth/Tiny-GGUF"),
    )
    expect(context.store.dest({ repo: "mflux-community/flux-mflux-q4", format: "mflux" })).toBe(
      path.join(context.root, "image/mflux-community/flux-mflux-q4"),
    )
    expect(context.store.dest({ repo: "acme/thing", format: "other" })).toBe(
      path.join(context.root, "other/acme/thing"),
    )
  })

  test("refuses repository ids that are not <org>/<name>", async () => {
    const context = await prepare()
    const invalid = ["../etc", "acme/../thing", "acme", "a/b/c", "acme/", "acme/na me"]
    invalid.forEach((repo) => expect(() => context.store.dest({ repo, format: "mlx" })).toThrow(StoreError))
  })
})
