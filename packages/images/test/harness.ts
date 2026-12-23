// What the test files share: the fixture models and an engine wired to the fake worker.

import { appendFileSync, existsSync, readFileSync } from "node:fs"
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { createImages } from "../src"
import type { ImagesEvent, ImagesOptions, InstalledModel } from "../src"

const MODELS = path.join(import.meta.dir, "fixture", "models")

/** A fixture folder as the library would list it. */
export function installed(folder: "image" | "other" | "mlx", repo: string): InstalledModel {
  const format = folder === "image" ? "mflux" : folder
  return { id: `${format}/${repo}`, repo, format, path: path.join(MODELS, folder, repo), bytes: 5_330_000_000 }
}

export const klein = installed("image", "mflux-community/flux-3-image-klein-mflux-q4")
export const turbo = installed("image", "mflux-community/z-image-turbo-mflux-q8")
export const sketchbook = installed("image", "someone/sketchbook")
export const renamed = installed("image", "someone/renamed")
export const krea = installed("image", "mflux-community/krea-2-turbo-mflux-q4")
export const mystery = installed("image", "someone/mystery")
export const partial = installed("image", "mflux-community/flux-3-image-klein-base-mflux-q4")
export const seedvr2 = installed("other", "numz/SeedVR2_comfyUI")
/** The fake worker waits for the `load` gate before this one counts as loaded. */
export const slow = installed("image", "slowload/flux-3-image-klein-mflux-q4")
/** The fake worker fails to load this one. */
export const broken = installed("image", "broken/flux-3-image-klein-mflux-q4")

/**
 * An engine in a temporary home, run by the fake worker. `trace()` is everything that happened to memory and to
 * the worker, in order: the worker's start, each command it received, and the claim being taken and given back.
 */
export async function start(cleanup: (() => unknown)[], options: Partial<ImagesOptions> = {}) {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), "bunker-images-")))
  const log = path.join(home, "fake.log")
  const events: ImagesEvent[] = []
  const watchers = new Set<() => void>()
  const note = (cmd: string) => appendFileSync(log, `${JSON.stringify({ cmd })}\n`)
  const images = createImages({
    home,
    python: process.execPath,
    worker: path.join(import.meta.dir, "fake-worker.ts"),
    env: { FAKE_LOG: log, FAKE_DIR: home },
    idleUnloadMs: 0,
    claim: async () => {
      note("claim")
      return { release: () => note("release") }
    },
    ...options,
    emit: (event) => {
      events.push(event)
      ;[...watchers].forEach((look) => look())
    },
  })
  cleanup.push(async () => {
    await images.close()
    await rm(home, { recursive: true, force: true })
  })

  const commands = (): Record<string, unknown>[] =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : []

  return {
    images,
    home,
    events,
    commands,
    trace: () =>
      commands().map((command) => {
        if (command.cmd === "load") return `load ${String(command.model_path).split(path.sep).slice(-2).join("/")}`
        if (command.cmd === "generate") return `generate ${command.prompt}`
        return String(command.cmd)
      }),
    /** Lets the fake worker past the gate of this name. */
    open: (gate: string) => writeFile(path.join(home, gate), ""),
    /** Resolves once `check` holds. It is looked at again after every event the engine emits, for at most 4 s. */
    until: (check: () => boolean) =>
      new Promise<void>((resolve, reject) => {
        if (check()) return resolve()
        const look = () => {
          if (!check()) return
          clearTimeout(late)
          watchers.delete(look)
          resolve()
        }
        const late = setTimeout(() => {
          watchers.delete(look)
          reject(new Error(`Still waiting after 4 s. State: ${JSON.stringify(images.state())}`))
        }, 4_000)
        watchers.add(look)
      }),
  }
}
