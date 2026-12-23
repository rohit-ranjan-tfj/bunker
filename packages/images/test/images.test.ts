import { afterEach, describe, expect, test } from "bun:test"
import { ImagesError } from "../src"
import type { ImagesEvent, Job } from "../src"
import { broken, klein, slow, start, turbo } from "./harness"

const KLEIN = "load mflux-community/flux-3-image-klein-mflux-q4"
const TURBO = "load mflux-community/z-image-turbo-mflux-q8"

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((stop) => stop()))
})

/** Every state the job went through, as the engine announced it. */
const history = (events: readonly ImagesEvent[], id: string) =>
  events.flatMap((event) => (event.type === "job" && event.job.id === id ? [event.job] : []))
/** The statuses in order, each named once per run of it. */
const statuses = (jobs: readonly Job[]) =>
  jobs.map((job) => job.status).filter((status, index, all) => status !== all[index - 1])

describe("queue", () => {
  test("runs jobs one at a time, in the order they were asked for", async () => {
    const { images, until, open, trace } = await start(cleanup)
    const first = await images.generate({ model: klein, prompt: "hold:a first" })
    const second = await images.generate({ model: klein, prompt: "second" })
    const third = await images.generate({ model: klein, prompt: "third" })
    await until(() => images.jobs.get(first.id)?.step === 1)
    expect(images.jobs.list().map((job) => job.status)).toEqual(["running", "queued", "queued"])
    expect(images.state()).toEqual({
      status: "busy",
      model: klein.id,
      job: first.id,
      queued: 2,
      mflux: "0.0.0-fake",
    })

    await open("a")
    const done = await Promise.all([first, second, third].map((job) => images.jobs.wait(job.id)))
    expect(done.map((job) => job.status)).toEqual(["done", "done", "done"])
    expect(trace()).toEqual(["start", "claim", KLEIN, "generate hold:a first", "generate second", "generate third"])
    expect(images.state()).toMatchObject({ status: "idle", model: klein.id, queued: 0 })
    expect(images.state().job).toBeUndefined()
  })

  test("fills in what the job did not say and reports every step", async () => {
    const { images, events, commands } = await start(cleanup)
    const job = await images.generate({ model: klein, prompt: "a boat" })
    expect(job).toMatchObject({ kind: "generate", status: "queued", step: 0, steps: 16 })
    expect(job.input).toMatchObject({ variant: "flux3-image-klein", width: 1024, height: 1024, steps: 16 })
    expect(job.input.guidance).toBeUndefined()
    expect(Number.isInteger(job.input.seed)).toBe(true)

    const done = await images.jobs.wait(job.id)
    const seen = history(events, job.id)
    expect(statuses(seen)).toEqual(["queued", "loading", "running", "done"])
    expect([...new Set(seen.filter((item) => item.status === "running").map((item) => item.step))]).toEqual(
      Array.from({ length: 17 }, (_, step) => step),
    )
    expect(done).toMatchObject({ status: "done", step: 16, steps: 16, seconds: 0.02 })
    expect(done.output).toMatchObject({ id: job.id, seed: job.input.seed, width: 1024, height: 1024 })
    expect(commands().find((command) => command.cmd === "generate")).toMatchObject({
      id: job.id,
      prompt: "a boat",
      width: 1024,
      height: 1024,
      steps: 16,
      seed: job.input.seed,
      references: [],
    })
  })

  test("keeps the model for the next job that uses it and loads another when asked", async () => {
    const { images, trace } = await start(cleanup)
    const jobs = [
      await images.generate({ model: klein, prompt: "one" }),
      await images.generate({ model: klein, prompt: "two" }),
      await images.generate({ model: turbo, prompt: "three" }),
      await images.generate({ model: klein, prompt: "four" }),
    ]
    await Promise.all(jobs.map((job) => images.jobs.wait(job.id)))
    expect(trace()).toEqual([
      "start",
      "claim",
      KLEIN,
      "generate one",
      "generate two",
      TURBO,
      "generate three",
      KLEIN,
      "generate four",
    ])
    expect(images.state()).toMatchObject({ status: "idle", model: klein.id })
  })

  test("tells the worker what to load the model for", async () => {
    const { images, commands, home } = await start(cleanup)
    const source = `${home}/source.png`
    await Bun.write(source, "not really a picture")
    const edit = await images.edit({ model: klein, prompt: "add a scarf", references: [source] })
    const blend = await images.edit({ model: turbo, prompt: "as a sketch", references: [source], strength: 0.6 })
    await Promise.all([edit, blend].map((job) => images.jobs.wait(job.id)))
    expect(commands().filter((command) => command.cmd === "load")).toMatchObject([
      { variant: "flux3-image-klein", kind: "edit", max_reference_pixels: 1024 * 1024 },
      { variant: "z-image-turbo", kind: "image" },
    ])
    const [first, second] = commands().filter((command) => command.cmd === "generate")
    expect(first).toMatchObject({ references: [source], steps: 16 })
    // An edit that names no size leaves it to the worker, which takes it from the reference.
    expect(first).not.toHaveProperty("width")
    expect(first).not.toHaveProperty("strength")
    expect(second).toMatchObject({ references: [source], strength: 0.6, steps: 9 })
  })
})

describe("memory", () => {
  test("claims memory before the model is loaded and gives it back after the idle time", async () => {
    const { images, until, trace } = await start(cleanup, { idleUnloadMs: 20 })
    const job = await images.generate({ model: klein, prompt: "one" })
    await images.jobs.wait(job.id)
    await until(() => images.state().status === "stopped")
    expect(trace()).toEqual(["start", "claim", KLEIN, "generate one", "shutdown", "release"])
    expect(images.state()).toEqual({ status: "stopped", queued: 0, mflux: "0.0.0-fake" })
  })

  test("release() unloads at once, and the next job claims again", async () => {
    const { images, trace } = await start(cleanup)
    await images.jobs.wait((await images.generate({ model: klein, prompt: "one" })).id)
    expect(images.state().status).toBe("idle")

    await images.release()
    expect(images.state().status).toBe("stopped")
    expect(trace()).toEqual(["start", "claim", KLEIN, "generate one", "shutdown", "release"])

    await images.jobs.wait((await images.generate({ model: klein, prompt: "two" })).id)
    expect(trace().slice(6)).toEqual(["start", "claim", KLEIN, "generate two"])
  })

  test("release() while a job runs puts the job back at the front of the queue", async () => {
    const { images, events, until, open, trace } = await start(cleanup)
    const running = await images.generate({ model: klein, prompt: "hold:a one" })
    const waiting = await images.generate({ model: klein, prompt: "two" })
    await until(() => images.jobs.get(running.id)?.step === 1)

    await images.release()
    await open("a")
    const done = await Promise.all([running, waiting].map((job) => images.jobs.wait(job.id)))
    expect(done.map((job) => job.status)).toEqual(["done", "done"])
    expect(statuses(history(events, running.id))).toEqual([
      "queued",
      "loading",
      "running",
      "queued",
      "loading",
      "running",
      "done",
    ])
    expect(trace()).toEqual([
      "start",
      "claim",
      KLEIN,
      "generate hold:a one",
      "release",
      "start",
      "claim",
      KLEIN,
      "generate hold:a one",
      "generate two",
    ])
  })

  test("a claim the host refuses fails the job without loading anything", async () => {
    const { images, trace } = await start(cleanup, {
      claim: () => Promise.reject(new Error("the chat model is answering")),
    })
    const job = await images.jobs.wait((await images.generate({ model: klein, prompt: "one" })).id)
    expect(job.status).toBe("failed")
    expect(job.error).toBe("No memory could be set aside for the image model: the chat model is answering")
    // The worker was already on its way out; release() waits until it has gone.
    await images.release()
    expect(trace()).toEqual(["start", "shutdown"])
  })
})

describe("cancel", () => {
  test("a waiting job is cancelled at once and never reaches the worker", async () => {
    const { images, until, open, trace } = await start(cleanup)
    const running = await images.generate({ model: klein, prompt: "hold:a one" })
    const waiting = await images.generate({ model: klein, prompt: "two" })
    const last = await images.generate({ model: klein, prompt: "three" })
    await until(() => images.jobs.get(running.id)?.step === 1)

    expect(images.jobs.cancel(waiting.id)).toMatchObject({ status: "cancelled" })
    expect(images.state().queued).toBe(1)
    await open("a")
    await Promise.all([running, last].map((job) => images.jobs.wait(job.id)))
    expect(images.jobs.list().map((job) => job.status)).toEqual(["done", "cancelled", "done"])
    expect(trace()).toEqual(["start", "claim", KLEIN, "generate hold:a one", "generate three"])
  })

  test("a running job stops at its next step and the worker keeps its model", async () => {
    const { images, until, trace } = await start(cleanup)
    const running = await images.generate({ model: klein, prompt: "hold:never one" })
    const next = await images.generate({ model: klein, prompt: "two" })
    await until(() => images.jobs.get(running.id)?.step === 1)

    expect(images.jobs.cancel(running.id)).toMatchObject({ status: "running" })
    const cancelled = await images.jobs.wait(running.id)
    expect(cancelled).toMatchObject({ status: "cancelled", step: 1 })
    expect(cancelled.output).toBeUndefined()
    expect(await images.gallery.get(running.id)).toBeUndefined()
    expect((await images.jobs.wait(next.id)).status).toBe("done")
    expect(trace()).toEqual(["start", "claim", KLEIN, "generate hold:never one", "cancel", "generate two"])
  })

  test("a worker that does not stop in time is ended, and the next job starts a new one", async () => {
    const { images, until, trace } = await start(cleanup, { cancelGraceMs: 30 })
    const running = await images.generate({ model: klein, prompt: "stubborn" })
    const next = await images.generate({ model: klein, prompt: "two" })
    await until(() => images.jobs.get(running.id)?.step === 1)

    images.jobs.cancel(running.id)
    expect((await images.jobs.wait(running.id)).status).toBe("cancelled")
    expect((await images.jobs.wait(next.id)).status).toBe("done")
    expect(trace()).toEqual([
      "start",
      "claim",
      KLEIN,
      "generate stubborn",
      "cancel",
      "release",
      "start",
      "claim",
      KLEIN,
      "generate two",
    ])
  })

  test("a job cancelled while its model loads never starts, and the model stays", async () => {
    const { images, until, open, trace } = await start(cleanup)
    const loading = await images.generate({ model: slow, prompt: "one" })
    await until(() => images.state().model === slow.id)

    expect(images.jobs.cancel(loading.id)).toMatchObject({ status: "cancelled" })
    const next = await images.generate({ model: slow, prompt: "two" })
    await open("load")
    expect((await images.jobs.wait(next.id)).status).toBe("done")
    expect(trace()).toEqual(["start", "claim", "load slowload/flux-3-image-klein-mflux-q4", "generate two"])
  })

  test("cancelling a job that has finished changes nothing, and an unknown id is an error", async () => {
    const { images } = await start(cleanup)
    const job = await images.jobs.wait((await images.generate({ model: klein, prompt: "one" })).id)
    expect(images.jobs.cancel(job.id)).toEqual(job)
    expect(() => images.jobs.cancel("nope")).toThrow(ImagesError)
  })
})

describe("failure", () => {
  test("a crash fails the running job with the worker's last words, and the next job starts a new worker", async () => {
    const { images, trace } = await start(cleanup)
    const crashing = await images.generate({ model: klein, prompt: "crash" })
    const next = await images.generate({ model: klein, prompt: "after" })
    const [failed, done] = await Promise.all([crashing, next].map((job) => images.jobs.wait(job.id)))

    expect(failed.status).toBe("failed")
    expect(failed.error).toStartWith("The image worker stopped with exit code 7 while it was working.")
    expect(failed.error).toEndWith("MemoryError: the fake ran out of memory")
    expect(done.status).toBe("done")
    expect(trace()).toEqual([
      "start",
      "claim",
      KLEIN,
      "generate crash",
      "release",
      "start",
      "claim",
      KLEIN,
      "generate after",
    ])
  })

  test("an error from mflux fails that job only", async () => {
    const { images, trace } = await start(cleanup)
    const failing = await images.generate({ model: klein, prompt: "fail" })
    const next = await images.generate({ model: klein, prompt: "after" })
    const [failed, done] = await Promise.all([failing, next].map((job) => images.jobs.wait(job.id)))
    expect(failed).toMatchObject({ status: "failed", error: "RuntimeError: the fake was told to fail" })
    expect(done.status).toBe("done")
    expect(trace()).toEqual(["start", "claim", KLEIN, "generate fail", "generate after"])
  })

  test("a model that does not load fails its job, and the worker goes on to the next", async () => {
    const { images, trace } = await start(cleanup)
    const failing = await images.generate({ model: broken, prompt: "one" })
    const next = await images.generate({ model: klein, prompt: "two" })
    const [failed, done] = await Promise.all([failing, next].map((job) => images.jobs.wait(job.id)))
    expect(failed).toMatchObject({ status: "failed", error: "ValueError: no weights found in the transformer folder" })
    expect(done.status).toBe("done")
    expect(trace()).toEqual(["start", "claim", "load broken/flux-3-image-klein-mflux-q4", KLEIN, "generate two"])
  })

  test("with nothing loaded and nothing to do, the worker leaves and the claim goes back", async () => {
    const { images, trace } = await start(cleanup)
    await images.jobs.wait((await images.generate({ model: broken, prompt: "one" })).id)
    expect(images.state().status).toBe("stopped")
    // The worker was already on its way out; release() waits until it has gone.
    await images.release()
    expect(trace()).toEqual(["start", "claim", "load broken/flux-3-image-klein-mflux-q4", "shutdown", "release"])
  })

  test("a worker that cannot be started fails the job and says why", async () => {
    const { images, trace } = await start(cleanup, { python: "/nonexistent/bunker/python" })
    const job = await images.jobs.wait((await images.generate({ model: klein, prompt: "one" })).id)
    expect(job.status).toBe("failed")
    expect(job.error).toStartWith("The image worker could not be started with /nonexistent/bunker/python:")
    expect(trace()).toEqual([])
    expect(images.state().status).toBe("stopped")
  })
})

describe("close", () => {
  test("cancels what has not finished, gives the claim back and refuses new jobs", async () => {
    const { images, until, trace } = await start(cleanup)
    const running = await images.generate({ model: klein, prompt: "hold:never one" })
    const waiting = await images.generate({ model: klein, prompt: "two" })
    await until(() => images.jobs.get(running.id)?.step === 1)

    await images.close()
    expect(images.jobs.list().map((job) => job.status)).toEqual(["cancelled", "cancelled"])
    expect((await images.jobs.wait(waiting.id)).status).toBe("cancelled")
    expect(images.state()).toMatchObject({ status: "stopped", queued: 0 })
    expect(trace()).toEqual(["start", "claim", KLEIN, "generate hold:never one", "release"])
    expect(images.generate({ model: klein, prompt: "three" })).rejects.toMatchObject({ reason: "closed" })
  })
})

describe("waiting for memory", () => {
  test("a job cancelled while the host makes room never loads a model", async () => {
    const room = Promise.withResolvers<{ release(): void }>()
    const released: string[] = []
    const { images, until, trace } = await start(cleanup, { claim: () => room.promise })
    const job = await images.generate({ model: klein, prompt: "one" })
    await until(() => images.state().mflux !== undefined)

    expect(images.jobs.cancel(job.id)).toMatchObject({ status: "cancelled" })
    room.resolve({ release: () => released.push("release") })
    await images.jobs.wait(job.id)
    await images.release()
    expect(trace()).toEqual(["start", "shutdown"])
    expect(released).toEqual(["release"])
  })

  test("release() while the host makes room starts over with a new claim", async () => {
    const rooms = [Promise.withResolvers<{ release(): void }>(), Promise.withResolvers<{ release(): void }>()]
    const log: string[] = []
    const asked = { count: 0 }
    const { images, until, trace } = await start(cleanup, {
      claim: () => {
        log.push(`asked ${asked.count}`)
        return rooms[asked.count++].promise
      },
    })
    const job = await images.generate({ model: klein, prompt: "one" })
    await until(() => images.state().mflux !== undefined)

    await images.release()
    rooms[0].resolve({ release: () => log.push("released 0") })
    rooms[1].resolve({ release: () => log.push("released 1") })
    expect((await images.jobs.wait(job.id)).status).toBe("done")
    expect(log).toEqual(["asked 0", "released 0", "asked 1"])
    expect(trace()).toEqual(["start", "start", KLEIN, "generate one"])
  })
})
