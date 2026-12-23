import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { parse, startWorker } from "../src/worker"
import type { WorkerEvent } from "../src/worker"

const PYTHON = path.join(homedir(), "Bunker", "tools", "mflux", "bin", "python")

describe("worker events", () => {
  test("reads the lines the worker writes", () => {
    expect(
      parse('{"event": "ready", "mflux_version": "0.25.0", "mlx_version": "0.32.5", "families": ["flux3"]}'),
    ).toEqual({
      event: "ready",
      mflux: "0.25.0",
      families: ["flux3"],
    })
    expect(parse('{"event": "loaded", "seconds": 12.5, "variant": "flux3-image-klein", "quantize": 4}')).toEqual({
      event: "loaded",
      seconds: 12.5,
    })
    expect(parse('{"event": "progress", "id": "a", "step": 3, "total": 16}')).toEqual({
      event: "progress",
      id: "a",
      step: 3,
      total: 16,
    })
    expect(
      parse(
        '{"event": "done", "id": "a", "path": "/x/a.png", "seed": 7, "seconds": 90.1, "width": 1024, "height": 768}',
      ),
    ).toEqual({ event: "done", id: "a", path: "/x/a.png", seed: 7, seconds: 90.1, width: 1024, height: 768 })
    expect(parse('{"event": "error", "message": "ValueError: no"}')).toEqual({
      event: "error",
      id: undefined,
      message: "ValueError: no",
    })
  })

  test("passes over anything that is not an event", () => {
    expect(parse("Loading weights: 100%")).toBeUndefined()
    expect(parse('{"event": "something-new"}')).toBeUndefined()
    expect(parse('{"event": "progress", "step": 1}')).toBeUndefined()
    expect(parse("[1, 2]")).toBeUndefined()
    expect(parse("null")).toBeUndefined()
  })
})

// Needs the mflux environment, and is skipped without it. It imports mflux and loads no model: the only load it
// asks for names a folder that does not exist.
describe.skipIf(!existsSync(PYTHON))("the real worker", () => {
  test("starts, reports what it can run, refuses a model that is not a folder, and leaves when asked", async () => {
    const scratch = await mkdtemp(path.join(tmpdir(), "bunker-worker-"))
    const events: WorkerEvent[] = []
    const turns: (() => void)[] = []
    const worker = startWorker({
      command: [PYTHON, path.join(import.meta.dir, "..", "worker", "worker.py")],
      logPath: path.join(scratch, "worker.log"),
      onEvent: (event) => {
        events.push(event)
        turns.splice(0).forEach((turn) => turn())
      },
    })
    /** The first event of this kind, waiting for it if it has not come yet. */
    const event = async (kind: WorkerEvent["event"]): Promise<WorkerEvent> => {
      const found = events.find((item) => item.event === kind)
      if (found) return found
      await new Promise<void>((resolve) => turns.push(resolve))
      return event(kind)
    }

    expect(await event("ready")).toEqual({
      event: "ready",
      mflux: expect.stringMatching(/^\d+\.\d+/),
      families: ["flux2", "flux3", "qwen", "seedvr2", "z-image"],
    })
    // mflux would download a bare repository name. The worker must refuse it before mflux sees it.
    worker.send({
      cmd: "load",
      model_path: "mflux-community/flux-3-image-klein-mflux-q4",
      variant: "flux3-image-klein",
      kind: "text",
    })
    expect(await event("error")).toEqual({
      event: "error",
      id: undefined,
      message: "The model folder does not exist: mflux-community/flux-3-image-klein-mflux-q4",
    })
    await worker.stop(10_000)
    expect(await event("exit")).toMatchObject({ event: "exit", code: 0 })
    expect(worker.alive()).toBe(false)
    expect(await Bun.file(path.join(scratch, "worker.log")).text()).toContain("worker.py")
    await rm(scratch, { recursive: true, force: true })
  }, 30_000)
})
