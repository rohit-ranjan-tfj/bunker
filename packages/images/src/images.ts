// The image engine: a queue of picture jobs in front of one mflux worker process.
//
// Jobs run one at a time, in the order they were asked for. The worker is started for the first
// job and keeps its model in memory between jobs, so a second picture from the same model starts
// at once. Before a model is loaded into a fresh worker the host is asked for the memory
// (`claim`); the claim is given back when the worker process has ended, which is the only moment
// its memory is certain to be free again. The worker ends after `idleUnloadMs` without work, on
// `release()`, or by crashing. A crash fails the job that was running, with the worker's last
// words, and the next job starts a new worker.

import { homedir } from "node:os"
import path from "node:path"
import { models } from "./families"
import { createGallery } from "./gallery"
import { presets } from "./presets"
import { ImagesError } from "./types"
import type {
  Claim,
  EditInput,
  GenerateInput,
  ImageRecord,
  ImagesEvent,
  ImagesState,
  Job,
  JobInput,
  JobKind,
  Limits,
  UpscaleInput,
} from "./types"
import { editInput, generateInput, LIMITS, upscaleInput } from "./validate"
import { startWorker } from "./worker"
import type { Command, Mode, WorkerEvent, WorkerProcess } from "./worker"

export type ImagesOptions = {
  /** Bunker's home folder. Pictures are kept in `<home>/files/images`. */
  readonly home: string
  /** The Python of the mflux environment. Default `~/Bunker/tools/mflux/bin/python`. */
  readonly python?: string
  /** The worker script. Default `worker/worker.py` in this package. */
  readonly worker?: string
  /**
   * Asks the host for the memory an image model needs, for example by unloading the chat model. Awaited
   * before a model is loaded into a fresh worker; released once that worker has ended.
   */
  readonly claim?: () => Promise<Claim>
  /** The worker and its model are dropped after this long without a job. 0 keeps them until `release()`. Default 5 minutes. */
  readonly idleUnloadMs?: number | (() => number)
  readonly emit?: (event: ImagesEvent) => void
  readonly now?: () => number
  /** Everything the worker and mflux print is appended here. Default `<home>/logs/images.log`. */
  readonly logPath?: string
  /** Extra environment for the worker. */
  readonly env?: Readonly<Record<string, string | undefined>>
  /**
   * mflux's low-memory mode: the text encoder is dropped once the prompt is encoded and the transformer before
   * the picture is decoded, so every picture loads the model again. Default off.
   */
  readonly lowRam?: boolean
  /** Caps the memory MLX keeps for reuse, in GB. Default: MLX's own. */
  readonly cacheLimitGb?: number
  readonly limits?: Partial<Limits>
  /** A cancelled job gets this long to stop at its next step before the worker is ended. Default 60 s. */
  readonly cancelGraceMs?: number
  /** An idle worker gets this long to leave when asked. Default 5 s. */
  readonly stopGraceMs?: number
  /** A new worker gets this long to report that mflux is ready. Default 120 s. */
  readonly startTimeoutMs?: number
  /** Finished jobs remembered for `jobs.list()`. Default 200. */
  readonly historyLimit?: number
}

export type Images = ReturnType<typeof createImages>

type Entry = {
  job: Job
  /** Set once someone has asked for the job to stop, and by whom. */
  stop?: "cancel" | "release" | "close"
  /** The worker has been given the job. */
  sent: boolean
  grace?: ReturnType<typeof setTimeout>
  readonly settled: PromiseWithResolvers<Job>
}

type Exit = Extract<WorkerEvent, { event: "exit" }>
type Inbox = ReturnType<typeof createInbox>

const DEFAULT_IDLE_MS = 5 * 60_000
const FINAL: readonly Job["status"][] = ["done", "failed", "cancelled"]
const final = (job: Job) => FINAL.includes(job.status)
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

export function createImages(options: ImagesOptions) {
  const now = options.now ?? Date.now
  const home = path.resolve(options.home)
  const limits: Limits = { ...LIMITS, ...options.limits }
  const python = options.python ?? path.join(homedir(), "Bunker", "tools", "mflux", "bin", "python")
  const script = options.worker ?? path.join(import.meta.dir, "..", "worker", "worker.py")
  const logPath = options.logPath ?? path.join(home, "logs", "images.log")
  const entries = new Map<string, Entry>()
  /** Ids of the jobs that wait, next first. */
  const queue: string[] = []
  const state: {
    closed: boolean
    worker?: WorkerProcess
    inbox?: Inbox
    /** The worker has reported that mflux is imported. */
    ready: boolean
    mflux?: string
    claim?: Claim
    /** The job whose model the worker holds, or is loading. */
    loaded?: JobInput
    /** A model is on its way into memory. */
    loading: boolean
    current?: Entry
    pump?: Promise<void>
    stopping?: Promise<void>
    idle?: ReturnType<typeof setTimeout>
    announced: string
  } = { closed: false, ready: false, loading: false, announced: "" }

  const emit = (event: ImagesEvent) => {
    try {
      options.emit?.(event)
    } catch {
      // A listener that throws must not stop the queue.
    }
  }

  const snapshot = (): ImagesState => {
    // A job that has just finished no longer counts, even in the moment before the queue moves on.
    const current = state.current && !final(state.current.job) ? state.current.job.id : undefined
    return {
      status: current || state.loading ? "busy" : state.worker && state.loaded ? "idle" : "stopped",
      model: state.loaded?.model.id,
      job: current,
      queued: queue.length,
      mflux: state.mflux,
    }
  }

  const changed = () => {
    const next = snapshot()
    const text = JSON.stringify(next)
    if (text === state.announced) return
    state.announced = text
    emit({ type: "state", state: next })
  }

  const gallery = createGallery({
    dir: path.join(home, "files", "images"),
    onChange: (action, id) => emit({ type: "gallery", action, id }),
  })

  const context = {
    limits,
    seed: () => crypto.getRandomValues(new Uint32Array(1))[0],
    picture: gallery.get,
  }

  const update = (entry: Entry, patch: Partial<Job>) => {
    entry.job = { ...entry.job, ...patch }
    emit({ type: "job", job: entry.job })
  }

  const finish = (entry: Entry, status: "done" | "failed" | "cancelled", patch: Partial<Job> = {}) => {
    if (final(entry.job)) return
    clearTimeout(entry.grace)
    update(entry, { ...patch, status, endedAt: now() })
    // Forget the oldest finished jobs beyond the limit.
    const finished = [...entries.values()].filter((item) => final(item.job))
    finished
      .slice(0, Math.max(0, finished.length - (options.historyLimit ?? 200)))
      .forEach((item) => entries.delete(item.job.id))
    changed()
    entry.settled.resolve(entry.job)
  }

  /** The worker process has ended, for whatever reason: nothing is loaded any more, so the memory goes back. */
  const gone = (worker: WorkerProcess) => {
    if (state.worker !== worker) return
    clearTimeout(state.idle)
    state.worker = undefined
    state.inbox = undefined
    state.ready = false
    state.loaded = undefined
    state.loading = false
    state.claim?.release()
    state.claim = undefined
    changed()
  }

  const start = () => {
    const inbox = createInbox()
    const worker: WorkerProcess = (() => {
      try {
        return startWorker({
          command: [python, script],
          env: options.env,
          logPath,
          onEvent: (event) => {
            if (event.event === "exit") gone(worker)
            inbox.push(event)
          },
        })
      } catch (error) {
        throw new Error(`The image worker could not be started with ${python}: ${message(error)}`)
      }
    })()
    state.worker = worker
    state.inbox = inbox
    state.ready = false
    return { worker, inbox }
  }

  /** Ends the worker: `polite` lets it finish and leave, `now` does not wait for anything. */
  const stop = (how: "polite" | "now") => {
    clearTimeout(state.idle)
    const worker = state.worker
    if (!worker) return Promise.resolve()
    if (how === "now") return worker.kill()
    state.stopping ??= worker.stop(options.stopGraceMs ?? 5_000).finally(() => {
      state.stopping = undefined
    })
    return state.stopping
  }

  /** Called when the queue has run dry. */
  const rest = () => {
    clearTimeout(state.idle)
    if (!state.worker || state.closed) return
    // A worker with nothing loaded is not worth keeping, and may hold the claim.
    if (!state.loaded) return void stop("polite")
    const after = typeof options.idleUnloadMs === "function" ? options.idleUnloadMs() : options.idleUnloadMs
    if ((after ?? DEFAULT_IDLE_MS) <= 0) return
    state.idle = setTimeout(() => {
      if (!state.pump) void stop("polite")
    }, after ?? DEFAULT_IDLE_MS)
  }

  /** The job ended because the worker did. */
  const ended = (entry: Entry, exit: Exit) => {
    if (entry.stop === "release" && !final(entry.job)) {
      // The host wanted the memory, not the job gone: it goes back to the front of the queue.
      entry.stop = undefined
      entry.sent = false
      update(entry, { status: "queued", step: 0, startedAt: undefined })
      queue.unshift(entry.job.id)
      return
    }
    if (entry.stop) return finish(entry, "cancelled")
    const how = exit.signal ? `was ended by ${exit.signal}` : `stopped with exit code ${exit.code}`
    finish(entry, "failed", { error: [`The image worker ${how} while it was working.`, ...exit.tail].join("\n") })
  }

  const work = async (entry: Entry) => {
    const input = entry.job.input
    update(entry, { status: "loading", startedAt: now() })
    // A worker that has been told to leave cannot take another job.
    await state.stopping
    if (final(entry.job) || state.closed) return
    const { worker, inbox } = state.worker && state.inbox ? { worker: state.worker, inbox: state.inbox } : start()
    changed()

    if (!state.ready) {
      const late = setTimeout(() => void worker.kill(), options.startTimeoutMs ?? 120_000)
      const event = await inbox.until((event) => event.event === "ready" || event.event === "error")
      clearTimeout(late)
      if (event.event === "exit") return ended(entry, event)
      if (event.event === "error") {
        finish(entry, "failed", { error: event.message })
        return worker.kill()
      }
      if (event.event === "ready") state.mflux = event.mflux
      state.ready = true
      changed()
    }

    if (!state.claim) {
      const claimed = await (options.claim?.() ?? Promise.resolve({ release() {} })).then(
        (claim) => ({ claim }),
        (error: unknown) => ({ error }),
      )
      if ("error" in claimed)
        return finish(entry, "failed", {
          error: `No memory could be set aside for the image model: ${message(claimed.error)}`,
        })
      if (state.worker !== worker) {
        // The worker ended while the host was making room.
        claimed.claim.release()
        return ended(entry, await inbox.exit())
      }
      state.claim = claimed.claim
    }
    // Cancelled while the worker started or the host made room: nothing is loaded for it.
    if (final(entry.job)) return

    if (state.loaded?.model.path !== input.model.path || state.loaded.variant !== input.variant) {
      state.loaded = input
      state.loading = true
      changed()
      worker.send({
        cmd: "load",
        model_path: input.model.path,
        variant: input.variant,
        kind: mode(entry.job),
        low_ram: options.lowRam,
        cache_limit_gb: options.cacheLimitGb,
        max_reference_pixels: limits.maxReferencePixels,
      })
      const event = await inbox.until(
        (event) => event.event === "loaded" || (event.event === "error" && event.id === undefined),
      )
      state.loading = false
      if (event.event === "exit") return ended(entry, event)
      if (event.event === "error") {
        state.loaded = undefined
        return finish(entry, "failed", { error: event.message })
      }
      changed()
    }
    // Cancelled while the model loaded: the model stays, the picture is never started.
    if (final(entry.job)) return

    entry.sent = true
    update(entry, { status: "running" })
    worker.send(request(entry.job, gallery.file(entry.job.id)))
    const outcome = await inbox.until((event) => {
      if (event.event === "loading") update(entry, { status: "loading" })
      if (event.event === "loaded") update(entry, { status: "running" })
      if (event.event === "progress" && event.id === entry.job.id)
        update(entry, { step: event.step, steps: event.total })
      return (
        (event.event === "done" || event.event === "cancelled" || event.event === "error") && event.id === entry.job.id
      )
    })
    if (outcome.event === "exit") return ended(entry, outcome)
    if (outcome.event === "cancelled") return finish(entry, "cancelled")
    if (outcome.event === "error") return finish(entry, "failed", { error: outcome.message })
    if (outcome.event !== "done") return
    const record: ImageRecord = {
      id: entry.job.id,
      path: outcome.path,
      kind: entry.job.kind,
      prompt: input.prompt,
      negativePrompt: input.negativePrompt,
      model: input.model.id,
      variant: input.variant,
      seed: outcome.seed,
      steps: input.steps,
      guidance: input.guidance,
      width: outcome.width,
      height: outcome.height,
      references: input.references,
      strength: input.strength,
      scale: input.scale,
      seconds: outcome.seconds,
      created: now(),
      from: input.from,
    }
    const failure = await gallery.add(record).then(
      () => undefined,
      (error: unknown) => `The picture was made but could not be recorded: ${message(error)}`,
    )
    if (failure) return finish(entry, "failed", { error: failure })
    finish(entry, "done", { output: record, seconds: outcome.seconds, step: entry.job.steps })
  }

  const pump = async () => {
    while (!state.closed) {
      const entry = entries.get(queue.shift() ?? "")
      if (!entry) break
      if (entry.job.status !== "queued") continue
      state.current = entry
      await work(entry).catch((error: unknown) => finish(entry, "failed", { error: message(error) }))
      state.current = undefined
      changed()
    }
  }

  const kick = () => {
    if (state.pump || state.closed) return
    clearTimeout(state.idle)
    state.pump = pump().finally(() => {
      state.pump = undefined
      if (queue.length > 0) return kick()
      rest()
    })
  }

  const enqueue = (kind: JobKind, input: JobInput) => {
    if (state.closed) throw new ImagesError("closed", "The image engine has been closed.")
    const id = `img-${now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`
    const entry: Entry = {
      job: { id, kind, status: "queued", input, step: 0, steps: input.steps, createdAt: now() },
      sent: false,
      settled: Promise.withResolvers<Job>(),
    }
    // The job as it is now, waiting: the queue may pick it up before this returns.
    const queued = entry.job
    entries.set(id, entry)
    queue.push(id)
    emit({ type: "job", job: queued })
    changed()
    kick()
    return queued
  }

  const find = (id: string) => {
    const entry = entries.get(id)
    if (!entry) throw new ImagesError("missing", `No job has the id ${id}.`)
    return entry
  }

  return {
    /** Queues a picture from a prompt. Rejects with an `ImagesError` when the input cannot work. */
    async generate(input: GenerateInput) {
      return enqueue("generate", await generateInput(input, context))
    },
    /** Queues an edit: a prompt and reference pictures, or one source picture and a strength. */
    async edit(input: EditInput) {
      return enqueue("edit", await editInput(input, context))
    },
    /**
     * Queues an upscale. Unavailable until a SeedVR2 model is installed: until then every call rejects with an
     * `ImagesError` whose reason is `unavailable`. Nothing is downloaded here.
     */
    async upscale(input: UpscaleInput) {
      return enqueue("upscale", await upscaleInput(input, context))
    },
    jobs: {
      /** Waiting, running and recently finished jobs, oldest first. */
      list: () => [...entries.values()].map((entry) => entry.job),
      get: (id: string): Job | undefined => entries.get(id)?.job,
      /**
       * A waiting job is cancelled at once. A running one stops at its next step; if it has not stopped after
       * `cancelGraceMs` the worker is ended. Returns the job as it is now.
       */
      cancel(id: string) {
        const entry = find(id)
        if (final(entry.job)) return entry.job
        if (entry.job.status === "queued") {
          queue.splice(0, queue.length, ...queue.filter((waiting) => waiting !== id))
          finish(entry, "cancelled")
          return entry.job
        }
        entry.stop ??= "cancel"
        // Nothing of the job has started yet; the model that is loading is kept.
        if (!entry.sent) {
          finish(entry, "cancelled")
          return entry.job
        }
        state.worker?.send({ cmd: "cancel", id })
        entry.grace ??= setTimeout(() => {
          if (state.current === entry) void stop("now")
        }, options.cancelGraceMs ?? 60_000)
        return entry.job
      },
      /** Resolves with the job once it is done, failed or cancelled. */
      wait: (id: string) => find(id).settled.promise,
    },
    gallery: {
      /** Every picture, newest first, read from the sidecars. */
      list: gallery.list,
      get: gallery.get,
      /** Deletes the picture and its sidecar. False when there was none. */
      remove: gallery.remove,
    },
    /** What each installed image model is, and what it can do. */
    models,
    presets,
    state: snapshot,
    /**
     * Unloads the model now and ends the worker, which gives the claim back. A job that was running goes back
     * to the front of the queue, and the queue starts again by itself: with a new worker, after a new claim.
     */
    async release() {
      const entry = state.current
      if (entry && state.worker && !final(entry.job)) entry.stop ??= "release"
      // A worker in the middle of something is not asked; an idle one is, and unloads on its way out.
      await stop(snapshot().status === "busy" ? "now" : "polite")
    },
    /** Ends the worker, cancels every job that has not finished and refuses new ones. */
    async close() {
      if (state.closed) return
      state.closed = true
      queue
        .splice(0)
        .map((id) => entries.get(id))
        .forEach((entry) => entry && finish(entry, "cancelled"))
      const entry = state.current
      if (entry) entry.stop = "close"
      await stop("now")
      if (entry) finish(entry, "cancelled")
    },
  }
}

/** What the model has to be loaded for. */
function mode(job: Job): Mode {
  if (job.kind === "upscale") return "upscale"
  if (job.input.strength !== undefined) return "image"
  return job.input.references.length > 0 ? "edit" : "text"
}

/** The job as the worker is told it. `out` is where the picture goes. */
function request(job: Job, out: string): Command {
  const input = job.input
  return job.kind === "upscale"
    ? {
        cmd: "upscale",
        id: job.id,
        image: input.references[0],
        scale: input.scale ?? 2,
        softness: input.softness ?? 0,
        seed: input.seed,
        out,
      }
    : {
        cmd: "generate",
        id: job.id,
        prompt: input.prompt,
        negative_prompt: input.negativePrompt,
        width: input.width,
        height: input.height,
        steps: input.steps,
        seed: input.seed,
        guidance: input.guidance,
        references: input.references,
        strength: input.strength,
        out,
      }
}

/** The worker's events, in order, for the one loop that reads them. */
function createInbox() {
  const items: WorkerEvent[] = []
  const waiting: ((event: WorkerEvent) => void)[] = []
  const state: { exit?: Exit } = {}
  const next = () => {
    const item = items.shift()
    if (item) return Promise.resolve(item)
    // After the exit nothing else comes, so every later reader is told the same.
    if (state.exit) return Promise.resolve<WorkerEvent>(state.exit)
    return new Promise<WorkerEvent>((resolve) => waiting.push(resolve))
  }
  /** The next event `wanted` accepts, or the worker's exit, whichever comes first. Others are passed over. */
  const until = async (wanted: (event: WorkerEvent) => boolean): Promise<WorkerEvent> => {
    const event = await next()
    if (event.event === "exit" || wanted(event)) return event
    return until(wanted)
  }
  return {
    push(event: WorkerEvent) {
      if (event.event === "exit") state.exit = event
      const reader = waiting.shift()
      if (reader) return reader(event)
      items.push(event)
    },
    until,
    /** Resolves when the worker has ended. */
    async exit(): Promise<Exit> {
      const event = await until(() => false)
      if (event.event === "exit") return event
      return { event: "exit", code: null, tail: [] }
    },
  }
}
