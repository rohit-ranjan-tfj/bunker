// The download queue.
//
// Every file is written to `<dest>/<path>.part`, next to a sidecar `<path>.part.json` that lists
// the byte ranges already on disk. Files only get their real names in a final step, once every
// byte of the download has arrived and been verified. Until then a model folder holds nothing
// but partial files, so it never looks installed while pieces are missing, and cancelling
// leaves nothing behind.

import { existsSync, readFileSync } from "node:fs"
import { mkdir, open, rename, rm, rmdir, stat } from "node:fs/promises"
import type { FileHandle } from "node:fs/promises"
import path from "node:path"
import { volume } from "./disk"
import type { Hub, RepoFile } from "./hf"

export type DownloadStatus = "queued" | "downloading" | "paused" | "verifying" | "done" | "failed" | "cancelled"

export type DownloadFile = {
  readonly path: string
  readonly size: number
  readonly done: number
  readonly status: "pending" | "downloading" | "done" | "failed"
}

export type Download = {
  readonly id: string
  readonly repo: string
  readonly revision: string
  readonly variant: string
  /** Absolute folder the files are written into. */
  readonly dest: string
  readonly status: DownloadStatus
  readonly bytesTotal: number
  readonly bytesDone: number
  /** Smoothed over the last few seconds; 0 when not downloading. */
  readonly bytesPerSecond: number
  readonly etaSeconds?: number
  readonly error?: string
  readonly files: readonly DownloadFile[]
  readonly created: number
  readonly updated: number
}

export type DownloadInput = {
  readonly repo: string
  readonly revision?: string
  readonly variant: string
  readonly files: readonly RepoFile[]
  readonly dest: string
}

export type DownloadsOptions = {
  /** JSON file where the queue is persisted. */
  readonly stateFile: string
  readonly hub: Hub
  readonly fetch?: typeof fetch
  /** Downloads running at once. Default 1. */
  readonly concurrency?: number
  /** Parallel HTTP connections per download. Default 4. */
  readonly connections?: number
  /** Large files are fetched in ranges of this size. Default 32 MiB. */
  readonly segmentBytes?: number
  /** Free disk space a download may never eat into. Default 20 GiB. */
  readonly reserveBytes?: number
  readonly freeBytes?: (path: string) => Promise<number>
  readonly now?: () => number
  /** Tries per segment, and the wait before the second try; the wait doubles after that. Default 5 tries from 1 s. */
  readonly retry?: { readonly attempts?: number; readonly delayMs?: number }
}

export type Downloads = ReturnType<typeof createDownloads>

type Item = {
  readonly path: string
  readonly size: number
  readonly sha256?: string
  done: number
  status: DownloadFile["status"]
}

type Entry = {
  readonly id: string
  readonly repo: string
  readonly revision: string
  readonly variant: string
  readonly dest: string
  readonly files: Item[]
  readonly created: number
  status: DownloadStatus
  error?: string
  updated: number
  /** Present while a worker owns the entry, including the moments after an abort while it winds down. */
  job?: { readonly controller: AbortController; finished: Promise<void> }
  /** A cancel is deleting this entry's partial files. */
  sweeping: boolean
  /** Bytes received by the current job, and checkpoints of that count for the speed estimate. */
  transferred: number
  samples: { readonly at: number; readonly bytes: number }[]
  announced: number
}

/** A byte range, end exclusive. */
type Span = { readonly start: number; readonly end: number }

type Part = {
  readonly item: Item
  readonly url: string
  /** The file's final path; the partial file and its sidecar are named after it. */
  readonly target: string
  /** Ranges that are on disk: sorted, merged. */
  ranges: Span[]
  opening?: Promise<FileHandle>
  recording: Promise<void>
  /** The server ignores `Range`, so one connection is taking the file as a single stream. */
  whole: boolean
}

type Saved = { readonly version: 1; readonly downloads: readonly Persisted[] }
type Persisted = Pick<
  Entry,
  "id" | "repo" | "revision" | "variant" | "dest" | "files" | "created" | "status" | "error" | "updated"
>
type Sidecar = { readonly size: number; readonly sha256?: string; readonly ranges: readonly [number, number][] }

/** A failure that trying again cannot fix: the server refused, the file changed, or the disk gave up. */
class Fatal extends Error {}

const MiB = 1024 ** 2
const GiB = 1024 ** 3
const UNITS = [
  { name: "GB", bytes: GiB },
  { name: "MB", bytes: MiB },
]
const SPEED_WINDOW_MS = 5000
const ANNOUNCE_MS = 250
const SAVE_MS = 1000

export function createDownloads(options: DownloadsOptions) {
  const fetcher = options.fetch ?? fetch
  const clock = options.now ?? Date.now
  const concurrency = Math.max(1, options.concurrency ?? 1)
  const connections = Math.max(1, options.connections ?? 4)
  const segmentBytes = Math.max(1, options.segmentBytes ?? 32 * MiB)
  const reserveBytes = options.reserveBytes ?? 20 * GiB
  const attempts = Math.max(1, options.retry?.attempts ?? 5)
  const delayMs = options.retry?.delayMs ?? 1000
  const freeBytes = options.freeBytes ?? ((target: string) => volume(target).then((disk) => disk.freeBytes))

  const entries = new Map(restore(options.stateFile).map((entry) => [entry.id, entry]))
  const waiting = [...entries.values()].filter((entry) => entry.status === "queued")
  const busy = new Set<Entry>()
  const listeners = new Set<(download: Download) => void>()
  const idlers = new Set<() => void>()
  const state = {
    closed: false,
    saving: Promise.resolve(),
    saveQueued: false,
    timer: undefined as ReturnType<typeof setTimeout> | undefined,
  }

  const snapshot = (entry: Entry): Download => {
    const bytesTotal = entry.files.reduce((sum, file) => sum + file.size, 0)
    const bytesDone = entry.files.reduce((sum, file) => sum + file.done, 0)
    const bytesPerSecond = entry.status === "downloading" ? speed(entry, clock()) : 0
    return {
      id: entry.id,
      repo: entry.repo,
      revision: entry.revision,
      variant: entry.variant,
      dest: entry.dest,
      status: entry.status,
      bytesTotal,
      bytesDone,
      bytesPerSecond,
      etaSeconds: bytesPerSecond > 0 ? Math.ceil((bytesTotal - bytesDone) / bytesPerSecond) : undefined,
      error: entry.error,
      files: entry.files.map((file) => ({ path: file.path, size: file.size, done: file.done, status: file.status })),
      created: entry.created,
      updated: entry.updated,
    }
  }

  const save = () => {
    clearTimeout(state.timer)
    state.timer = undefined
    if (state.saveQueued) return state.saving
    state.saveQueued = true
    state.saving = state.saving
      .then(() => {
        state.saveQueued = false
        const saved: Saved = { version: 1, downloads: [...entries.values()].map(persisted) }
        return writeAtomic(options.stateFile, JSON.stringify(saved, undefined, 2))
      })
      // Best effort: a state file that cannot be written must not stop the transfer itself.
      .catch(() => undefined)
    return state.saving
  }

  const announce = (entry: Entry, force: boolean) => {
    entry.updated = clock()
    if (!force && entry.updated - entry.announced < ANNOUNCE_MS) return
    entry.announced = entry.updated
    const download = snapshot(entry)
    listeners.forEach((listener) => {
      // A listener that throws (an event stream that has gone away, say) must not take the download with it.
      try {
        listener(download)
      } catch {}
    })
  }

  const change = (entry: Entry, status: DownloadStatus, error?: string) => {
    entry.status = status
    entry.error = error
    announce(entry, true)
    void save()
  }

  const progress = (entry: Entry, item: Item, bytes: number) => {
    const now = clock()
    const last = entry.samples.at(-1)
    if (!last || now - last.at >= ANNOUNCE_MS) {
      // Keep one checkpoint from before the window so the estimate always spans the whole window.
      const fresh = entry.samples.findLastIndex((sample) => now - sample.at >= SPEED_WINDOW_MS)
      entry.samples = [...entry.samples.slice(Math.max(fresh, 0)), { at: now, bytes: entry.transferred }]
    }
    item.done += bytes
    entry.transferred += bytes
    announce(entry, false)
    if (state.timer === undefined) state.timer = setTimeout(save, SAVE_MS)
  }

  // Two downloads may name the same file (two quantizations sharing one vision projector). Running
  // them one after the other lets the second find the file already there instead of both writing it.
  const blocked = (entry: Entry) =>
    [...entries.values()].some(
      (other) =>
        (other.job !== undefined || other.sweeping) &&
        (other === entry || entry.files.some((file) => wanted(other, entry.dest, file.path))),
    )

  const pump = () => {
    if (state.closed) return
    const next = busy.size < concurrency ? waiting.find((entry) => !blocked(entry)) : undefined
    if (next) {
      waiting.splice(waiting.indexOf(next), 1)
      start(next)
      pump()
      return
    }
    if (waiting.length > 0 || busy.size > 0) return
    idlers.forEach((resolve) => resolve())
    idlers.clear()
  }

  const start = (entry: Entry) => {
    const job = { controller: new AbortController(), finished: Promise.resolve() }
    const signal = job.controller.signal
    entry.job = job
    entry.transferred = 0
    entry.samples = []
    busy.add(entry)
    change(entry, "downloading")
    job.finished = work(entry, signal)
      .then(
        // After an abort the status belongs to whoever aborted: pause, cancel or close.
        () => {
          if (!signal.aborted) change(entry, "done")
        },
        (cause: unknown) => {
          if (!signal.aborted) change(entry, "failed", message(cause))
        },
      )
      .then(() => {
        entry.job = undefined
        busy.delete(entry)
        void save()
        pump()
      })
  }

  const work = async (entry: Entry, signal: AbortSignal) => {
    const parts = await prepare(entry)
    if (signal.aborted) return
    const remaining = entry.files.reduce((sum, file) => sum + file.size - file.done, 0)
    const free = remaining > 0 ? await freeBytes(entry.dest) : Infinity
    if (free - remaining < reserveBytes)
      throw new Fatal(
        `Not enough disk space: needs ${size(remaining)}, ${size(free)} free, ${size(reserveBytes)} kept in reserve`,
      )
    await transfer(entry, parts, signal)
    if (signal.aborted) return
    change(entry, "verifying")
    await finish(entry, signal)
  }

  // Lines each file up with what is on disk: finished files count as done, partial files resume from their sidecar.
  const prepare = async (entry: Entry) => {
    const parts = await Promise.all(
      entry.files.map(async (item): Promise<Part[]> => {
        const target = path.join(entry.dest, item.path)
        const found = await stat(target).catch(() => undefined)
        if (found?.isFile() && found.size === item.size) {
          item.done = item.size
          item.status = "done"
          return []
        }
        const ranges = await resumable(target, item)
        item.done = covered(ranges)
        item.status = "pending"
        return [
          {
            item,
            target,
            url: options.hub.url(entry.repo, item.path, entry.revision),
            ranges,
            recording: Promise.resolve(),
            whole: false,
          },
        ]
      }),
    )
    announce(entry, false)
    return parts.flat()
  }

  const transfer = async (entry: Entry, parts: Part[], signal: AbortSignal) => {
    const tasks = parts.flatMap((part) =>
      gaps(part.ranges, part.item.size, segmentBytes).map((span) => ({ part, span })),
    )
    // One failed connection stops its siblings; the job's own signal stays reserved for pause, cancel and close.
    const failed = new AbortController()
    const stop = AbortSignal.any([signal, failed.signal])
    const cursor = { next: 0 }
    const worker = async () => {
      while (!stop.aborted && cursor.next < tasks.length) {
        const task = tasks[cursor.next++]
        await pull(entry, task.part, task.span, stop)
        if (covered(task.part.ranges) === task.part.item.size) await release(task.part)
      }
    }
    const results = await Promise.allSettled(
      Array.from({ length: Math.min(connections, tasks.length) }, () =>
        worker().catch((cause: unknown) => {
          failed.abort()
          throw cause
        }),
      ),
    )
    await Promise.all(parts.map(release))
    const failure = results.find((result) => result.status === "rejected")
    if (failure) throw failure.reason
  }

  // Fetches one range of a file. A try that fails part-way carries on from the last byte written.
  const pull = async (entry: Entry, part: Part, span: Span, signal: AbortSignal) => {
    const cursor = { offset: span.start }
    const unranged = await retrying(
      signal,
      () => cursor.offset,
      async () => {
        if (part.whole) return undefined
        const response = await request(part, signal, `bytes=${cursor.offset}-${span.end - 1}`)
        if (response.status === 200) return response
        await receive(entry, part, response, cursor, span.end)
        return undefined
      },
    ).finally(() => claim(part, { start: span.start, end: cursor.offset }))
    if (unranged) await stream(entry, part, unranged, signal)
  }

  // The server answered a range request with the whole file, so it can only arrive as one stream from byte 0.
  const stream = async (entry: Entry, part: Part, first: Response, signal: AbortSignal) => {
    if (part.whole) {
      await first.body?.cancel()
      return
    }
    part.whole = true
    const pending: { response?: Response } = { response: first }
    const cursor = { offset: 0 }
    await retrying(
      signal,
      () => 0,
      async () => {
        const response = pending.response ?? (await request(part, signal))
        pending.response = undefined
        part.ranges = []
        part.item.done = 0
        cursor.offset = 0
        await receive(entry, part, response, cursor, part.item.size)
      },
    ).finally(() => {
      // Without range support a partial stream cannot be continued, so only a complete one counts.
      if (cursor.offset < part.item.size) part.item.done = 0
      if (cursor.offset === part.item.size) claim(part, { start: 0, end: cursor.offset })
    })
  }

  const request = async (part: Part, signal: AbortSignal, range?: string) => {
    const response = await fetcher(part.url, {
      signal,
      // A compressed body would not line up with byte offsets in the file.
      headers: { ...options.hub.headers(), "accept-encoding": "identity", ...(range ? { range } : {}) },
    })
    if (response.status === 200) return response
    const total = /\/(\d+)$/.exec(response.headers.get("content-range") ?? "")?.[1]
    const changed = total !== undefined && Number(total) !== part.item.size
    if (response.status === 206 && !changed) return response
    await response.body?.cancel()
    if (changed)
      throw new Fatal(`${part.item.path} changed on Hugging Face since it was listed; look the model up again`)
    if (response.status === 401 || response.status === 403)
      throw new Fatal("This model needs a Hugging Face login or licence acceptance")
    if (response.status === 404) throw new Fatal(`${part.item.path} was not found on Hugging Face`)
    const problem = `Hugging Face answered HTTP ${response.status} for ${part.item.path}`
    throw response.status === 408 || response.status === 429 || response.status >= 500
      ? new Error(problem)
      : new Fatal(problem)
  }

  const receive = async (entry: Entry, part: Part, response: Response, cursor: { offset: number }, end: number) => {
    if (!response.body) throw new Error(`Hugging Face sent no data for ${part.item.path}`)
    part.opening ??= mkdir(path.dirname(part.target), { recursive: true }).then(() =>
      // An empty range list means nothing on disk is worth keeping, so start the file over.
      open(`${part.target}.part`, part.ranges.length === 0 ? "w" : "r+"),
    )
    const handle = await part.opening.catch((cause: unknown) => {
      throw new Fatal(`Could not create ${part.item.path}: ${message(cause)}`)
    })
    part.item.status = "downloading"
    for await (const chunk of response.body) {
      if (cursor.offset + chunk.length > end)
        throw new Fatal(`${part.item.path} is larger than listed; it changed on Hugging Face`)
      await handle.write(chunk, 0, chunk.length, cursor.offset).catch((cause: unknown) => {
        throw new Fatal(`Could not write ${part.item.path}: ${message(cause)}`)
      })
      cursor.offset += chunk.length
      progress(entry, part.item, chunk.length)
    }
    if (cursor.offset < end) throw new Error(`The connection closed before ${part.item.path} was complete`)
  }

  // Runs one transfer step until it succeeds, backing off between failed tries (1 s, 2 s, 4 s, ...). The count
  // starts over whenever a try moved the position forward: a long file on a flaky link is still getting there.
  const retrying = async <Result>(signal: AbortSignal, position: () => number, step: () => Promise<Result>) => {
    const tries = { failed: 0 }
    while (!signal.aborted) {
      const before = position()
      const outcome = await step().then(
        (value) => ({ value }),
        (cause: unknown) => ({ cause }),
      )
      if ("value" in outcome) return outcome.value
      if (signal.aborted) return undefined
      if (outcome.cause instanceof Fatal) throw outcome.cause
      tries.failed = position() > before ? 1 : tries.failed + 1
      if (tries.failed >= attempts) throw new Error(`${message(outcome.cause)} (gave up after ${attempts} tries)`)
      await sleep(delayMs * 2 ** (tries.failed - 1), signal)
    }
    return undefined
  }

  const claim = (part: Part, span: Span) => {
    if (span.end <= span.start) return
    part.ranges = merge([...part.ranges, span])
    part.recording = part.recording
      .then(() => {
        const sidecar: Sidecar = {
          size: part.item.size,
          sha256: part.item.sha256,
          ranges: part.ranges.map((range) => [range.start, range.end]),
        }
        return writeAtomic(`${part.target}.part.json`, JSON.stringify(sidecar))
      })
      // Best effort: without the sidecar the only loss is that this file starts over after an interruption.
      .catch(() => undefined)
  }

  const release = async (part: Part) => {
    const opening = part.opening
    part.opening = undefined
    const handle = await opening?.catch(() => undefined)
    await handle?.close()
    await part.recording
  }

  // The final step: check every file that is still partial, then give it its real name.
  const finish = async (entry: Entry, signal: AbortSignal) => {
    for (const item of entry.files.filter((file) => file.status !== "done")) {
      const target = path.join(entry.dest, item.path)
      // Nothing is ever fetched for an empty file.
      if (item.size === 0) await Bun.write(`${target}.part`, "")
      const problem = await verify(`${target}.part`, item, signal)
      if (signal.aborted) return
      if (problem) {
        await discard(target)
        item.done = 0
        item.status = "failed"
        throw new Fatal(problem)
      }
      await rename(`${target}.part`, target)
      await rm(`${target}.part.json`, { force: true })
      item.status = "done"
      announce(entry, false)
    }
  }

  const sweep = async (entry: Entry) => {
    const partial = entry.files.filter((file) => file.status !== "done")
    // A partial file that another unfinished download is also after stays where it is.
    const unshared = partial.filter(
      (file) =>
        ![...entries.values()].some(
          (other) =>
            other !== entry &&
            other.status !== "done" &&
            other.status !== "cancelled" &&
            wanted(other, entry.dest, file.path),
        ),
    )
    await Promise.all(unshared.map((file) => discard(path.join(entry.dest, file.path))))
    partial.forEach((file) => {
      file.done = 0
      file.status = "pending"
    })
    // Deepest first, so a folder is tried after the folders inside it. `rmdir` refuses anything that is not empty.
    const folders = [...new Set(entry.files.flatMap((file) => folderChain(entry.dest, file.path)))].toSorted(
      (a, b) => b.length - a.length,
    )
    for (const folder of folders) await rmdir(folder).catch(() => undefined)
  }

  // Anything that was mid-transfer when the queue last stopped was restored as `queued`, so it carries on by itself.
  queueMicrotask(pump)

  return {
    list(): Download[] {
      return [...entries.values()].map(snapshot)
    },

    get(id: string): Download | undefined {
      const entry = entries.get(id)
      return entry ? snapshot(entry) : undefined
    },

    enqueue(input: DownloadInput): Download {
      if (state.closed) throw new Error("The download queue is closed")
      const dest = path.resolve(input.dest)
      const stray = input.files.find((file) => !path.resolve(dest, file.path).startsWith(dest + path.sep))
      if (stray) throw new Error(`Refusing to write outside the download folder: ${stray.path}`)
      const now = clock()
      const entry: Entry = {
        id: crypto.randomUUID(),
        repo: input.repo,
        revision: input.revision ?? "main",
        variant: input.variant,
        dest,
        files: input.files.map((file) => ({ ...file, done: 0, status: "pending" })),
        created: now,
        status: "queued",
        updated: now,
        sweeping: false,
        transferred: 0,
        samples: [],
        announced: 0,
      }
      entries.set(entry.id, entry)
      waiting.push(entry)
      change(entry, "queued")
      pump()
      return snapshot(entry)
    },

    /** Stops a queued or running download and keeps what it has on disk. */
    pause(id: string) {
      const entry = entries.get(id)
      if (!entry || !["queued", "downloading", "verifying"].includes(entry.status)) return
      if (waiting.includes(entry)) waiting.splice(waiting.indexOf(entry), 1)
      change(entry, "paused")
      entry.job?.controller.abort()
      pump()
    },

    /** Puts a paused or failed download at the back of the queue. */
    resume(id: string) {
      const entry = entries.get(id)
      if (state.closed || !entry || (entry.status !== "paused" && entry.status !== "failed")) return
      waiting.push(entry)
      change(entry, "queued")
      pump()
    },

    /** Stops a download and deletes its partial files. Also the way to clean up after a failed one. */
    async cancel(id: string) {
      const entry = entries.get(id)
      if (!entry || entry.status === "done" || entry.status === "cancelled") return
      if (waiting.includes(entry)) waiting.splice(waiting.indexOf(entry), 1)
      entry.sweeping = true
      change(entry, "cancelled")
      entry.job?.controller.abort()
      await entry.job?.finished
      await sweep(entry).finally(() => {
        entry.sweeping = false
        announce(entry, true)
        void save()
        pump()
      })
    },

    /** Forgets a finished, failed or cancelled entry. Files on disk are not touched. */
    clear(id: string) {
      const entry = entries.get(id)
      if (!entry || !["done", "failed", "cancelled"].includes(entry.status) || entry.sweeping) return
      entries.delete(id)
      void save()
    },

    /** Calls `listener` on every status change, and about four times a second while bytes flow. */
    subscribe(listener: (download: Download) => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    /** Resolves once nothing is queued or running and the state file is up to date. */
    idle(): Promise<void> {
      if (state.closed || (waiting.length === 0 && busy.size === 0)) return state.saving
      return new Promise<void>((resolve) => idlers.add(resolve)).then(() => state.saving)
    },

    /**
     * Stops every transfer and flushes the state file. Downloads that were in flight are recorded as
     * `queued`, not `paused`: quitting the app is not a decision to stop them, so they carry on by
     * themselves the next time a queue is created on the same state file, exactly as after a crash.
     */
    async close() {
      if (state.closed) return state.saving
      state.closed = true
      const jobs = [...busy].map((entry) => {
        // A job that is still winding down after a pause or cancel keeps the status it was given.
        if (entry.status === "downloading" || entry.status === "verifying") change(entry, "queued")
        entry.job?.controller.abort()
        return entry.job?.finished
      })
      await Promise.all(jobs)
      idlers.forEach((resolve) => resolve())
      idlers.clear()
      return save()
    },
  }
}

// Mid-transfer statuses are restored as `queued`: the process stopped, nobody asked for a pause.
function restore(stateFile: string): Entry[] {
  if (!existsSync(stateFile)) return []
  const saved = parse(readFileSync(stateFile, "utf8"))
  if (saved?.version !== 1) return []
  return saved.downloads.map((entry) => ({
    ...entry,
    status: entry.status === "downloading" || entry.status === "verifying" ? "queued" : entry.status,
    files: entry.files.map((file) => ({ ...file, status: file.status === "downloading" ? "pending" : file.status })),
    sweeping: false,
    transferred: 0,
    samples: [],
    announced: 0,
  }))
}

function parse(text: string): Saved | undefined {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function persisted(entry: Entry): Persisted {
  return {
    id: entry.id,
    repo: entry.repo,
    revision: entry.revision,
    variant: entry.variant,
    dest: entry.dest,
    files: entry.files,
    created: entry.created,
    status: entry.status,
    error: entry.error,
    updated: entry.updated,
  }
}

async function writeAtomic(file: string, text: string) {
  await Bun.write(`${file}.tmp`, text)
  await rename(`${file}.tmp`, file)
}

/** The ranges of a partial file that survive from an earlier run, if its sidecar still describes this file. */
async function resumable(target: string, item: Item): Promise<Span[]> {
  const sidecar: Sidecar | undefined = await Bun.file(`${target}.part.json`)
    .json()
    .catch(() => undefined)
  const partial = await stat(`${target}.part`).catch(() => undefined)
  if (!sidecar || !partial || sidecar.size !== item.size || sidecar.sha256 !== item.sha256) return []
  if (!Array.isArray(sidecar.ranges)) return []
  const ranges = merge(sidecar.ranges.map(([start, end]) => ({ start, end })))
  return ranges.every((span) => span.start >= 0 && span.end <= Math.min(item.size, partial.size)) ? ranges : []
}

async function verify(file: string, item: Item, signal: AbortSignal) {
  const found = (await stat(file).catch(() => undefined))?.size ?? 0
  if (found !== item.size)
    return `Size mismatch for ${item.path}: expected ${item.size} bytes, got ${found}; it was removed, try again`
  if (item.sha256 === undefined) return undefined
  const hasher = new Bun.CryptoHasher("sha256")
  for await (const chunk of Bun.file(file).stream()) {
    if (signal.aborted) return undefined
    hasher.update(chunk)
  }
  if (hasher.digest("hex") === item.sha256.toLowerCase()) return undefined
  return `Checksum mismatch for ${item.path}: the downloaded file is corrupt and was removed; try the download again`
}

async function discard(target: string) {
  await Promise.all(
    [`${target}.part`, `${target}.part.json`, `${target}.part.json.tmp`].map((file) => rm(file, { force: true })),
  )
}

/** `dest` and every folder between it and the file, as absolute paths. */
function folderChain(dest: string, relative: string) {
  const folders = path.dirname(relative).split("/")
  return [
    dest,
    ...(folders[0] === "." ? [] : folders.map((_, index) => path.join(dest, ...folders.slice(0, index + 1)))),
  ]
}

function merge(spans: readonly Span[]) {
  return spans
    .filter((span) => span.end > span.start)
    .toSorted((a, b) => a.start - b.start)
    .reduce<Span[]>((merged, span) => {
      const last = merged.at(-1)
      if (!last || span.start > last.end) return [...merged, span]
      return [...merged.slice(0, -1), { start: last.start, end: Math.max(last.end, span.end) }]
    }, [])
}

/** Whether `entry` lists the file at `relative` inside `dest`. */
function wanted(entry: Entry, dest: string, relative: string) {
  return entry.dest === dest && entry.files.some((file) => file.path === relative)
}

function covered(spans: readonly Span[]) {
  return spans.reduce((sum, span) => sum + span.end - span.start, 0)
}

/** The ranges still missing from a file of `size` bytes, cut into pieces of at most `step`. */
function gaps(done: readonly Span[], size: number, step: number): Span[] {
  return [...done, { start: size, end: size }]
    .map((span, index, all) => ({ start: index === 0 ? 0 : all[index - 1].end, end: span.start }))
    .flatMap((hole) =>
      Array.from({ length: Math.ceil((hole.end - hole.start) / step) }, (_, index) => ({
        start: hole.start + index * step,
        end: Math.min(hole.start + (index + 1) * step, hole.end),
      })),
    )
}

function speed(entry: Entry, now: number) {
  const since = entry.samples.findLast((sample) => now - sample.at >= SPEED_WINDOW_MS) ?? entry.samples[0]
  if (!since || now <= since.at) return 0
  return Math.round(((entry.transferred - since.bytes) / (now - since.at)) * 1000)
}

/** Waits `ms`, or until the signal aborts; either way no timer is left behind. */
function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener("abort", done, { once: true })
  })
}

// Binary units under their everyday names, so the default 20 GiB reserve reads as "20 GB".
function size(bytes: number) {
  const unit = UNITS.find((unit) => bytes >= unit.bytes) ?? { name: "KB", bytes: 1024 }
  return `${Number((bytes / unit.bytes).toFixed(1))} ${unit.name}`
}

function message(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause)
}
