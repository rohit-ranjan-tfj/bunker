import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createDownloads } from "../src/downloads"
import type { Download, Downloads, DownloadsOptions } from "../src/downloads"
import { createHub } from "../src/hf"
import type { RepoFile } from "../src/hf"
import { bytes, fakeHub, sha256 } from "./fixture/hub"
import type { FileRequest } from "./fixture/hub"

const KiB = 1024
const GiB = 1024 ** 3
const SEGMENT = 64 * KiB
const REPO = "acme/tiny-4bit"
const WEIGHTS = "model.safetensors"

const small = {
  config: bytes(1, 700),
  vocab: bytes(2, 9000),
  tokenizer: bytes(3, 40 * KiB),
}
// Not a multiple of the segment size, so the last range is a short one.
const weights = bytes(4, 300 * KiB)
// Large enough that a throttled transfer is still running when a test interrupts it.
const large = bytes(5, 2048 * KiB)

const cleanup: (() => unknown)[] = []

afterEach(async () => {
  for (const task of cleanup.splice(0).reverse()) await task()
})

async function setup(content = weights) {
  const server = fakeHub([
    {
      id: REPO,
      files: [
        { path: "config.json", bytes: small.config },
        { path: "tokenizer/vocab.json", bytes: small.vocab },
        { path: "tokenizer.json", bytes: small.tokenizer, lfs: true },
        { path: WEIGHTS, bytes: content, lfs: true },
      ],
    },
  ])
  const dir = await mkdtemp(path.join(os.tmpdir(), "bunker-library-"))
  cleanup.push(() => rm(dir, { recursive: true, force: true }), server.stop)
  const hub = createHub({ endpoint: server.endpoint })
  const files = (await hub.info(REPO)).files.filter((file) => file.path !== ".gitattributes")
  const dest = path.join(dir, "models", "mlx", "acme", "tiny-4bit")
  const stateFile = path.join(dir, "state", "downloads.json")
  return {
    server,
    dir,
    dest,
    stateFile,
    files,
    /** A queue on this test's state file; several can be opened one after the other to act out a restart. */
    open(options: Partial<DownloadsOptions> = {}) {
      const queue = createDownloads({
        stateFile,
        hub,
        segmentBytes: SEGMENT,
        reserveBytes: 0,
        retry: { delayMs: 1 },
        ...options,
      })
      cleanup.push(queue.close)
      return queue
    },
    start(queue: Downloads, picked: readonly RepoFile[] = files) {
      return queue.enqueue({ repo: REPO, variant: "default", files: picked, dest })
    },
    requests(file: string) {
      return server.files.filter((request) => request.path === file)
    },
  }
}

/** Resolves with the first state of a download that satisfies `predicate`. */
function until(queue: Downloads, id: string, predicate: (download: Download) => boolean) {
  return new Promise<Download>((resolve) => {
    const check = (download: Download | undefined) => {
      if (!download || download.id !== id || !predicate(download)) return
      unsubscribe()
      resolve(download)
    }
    const unsubscribe = queue.subscribe(check)
    check(queue.get(id))
  })
}

async function hashOf(file: string) {
  return sha256(await Bun.file(file).bytes())
}

async function sidecar(file: string): Promise<{ size: number; sha256?: string; ranges: [number, number][] }> {
  return Bun.file(`${file}.part.json`).json()
}

/** Whether a request for the weights file asked for bytes that `ranges` already covers. */
function refetched(request: FileRequest, ranges: readonly (readonly [number, number])[]) {
  return (
    request.path === WEIGHTS &&
    ranges.some(([start, end]) => request.range !== undefined && request.range[0] < end && start < request.range[1])
  )
}

function total(ranges: readonly (readonly [number, number])[]) {
  return ranges.reduce((sum, [start, end]) => sum + end - start, 0)
}

describe("a complete download", () => {
  test("fetches every file, large ones in ranges, verifies and renames them", async () => {
    const context = await setup()
    const queue = context.open()
    const queued = context.start(queue)
    expect(queued.status).toBe("downloading")
    expect(queued.revision).toBe("main")
    expect(queued.bytesTotal).toBe(700 + 9000 + 40 * KiB + 300 * KiB)
    await queue.idle()

    const done = queue.get(queued.id)
    expect(done?.status).toBe("done")
    expect(done?.error).toBeUndefined()
    expect(done?.bytesDone).toBe(done?.bytesTotal)
    expect(done?.bytesPerSecond).toBe(0)
    expect(done?.files.map((file) => [file.path, file.status, file.done === file.size])).toEqual([
      ["config.json", "done", true],
      ["tokenizer/vocab.json", "done", true],
      ["tokenizer.json", "done", true],
      [WEIGHTS, "done", true],
    ])

    expect(await hashOf(path.join(context.dest, WEIGHTS))).toBe(sha256(weights))
    expect(await hashOf(path.join(context.dest, "tokenizer.json"))).toBe(sha256(small.tokenizer))
    expect(await hashOf(path.join(context.dest, "tokenizer/vocab.json"))).toBe(sha256(small.vocab))
    expect(await hashOf(path.join(context.dest, "config.json"))).toBe(sha256(small.config))
    // No partial files or sidecars are left behind.
    expect((await readdir(context.dest, { recursive: true })).toSorted()).toEqual([
      "config.json",
      WEIGHTS,
      "tokenizer",
      "tokenizer.json",
      "tokenizer/vocab.json",
    ])

    expect(
      context
        .requests(WEIGHTS)
        .map((request) => request.range)
        .toSorted((a, b) => (a?.[0] ?? 0) - (b?.[0] ?? 0)),
    ).toEqual([
      [0, 64 * KiB],
      [64 * KiB, 128 * KiB],
      [128 * KiB, 192 * KiB],
      [192 * KiB, 256 * KiB],
      [256 * KiB, 300 * KiB],
    ])
    expect(context.server.files.every((request) => request.status === 206)).toBe(true)
    expect(context.server.files).toHaveLength(8)
  })

  test("subscribers see each status once, ending with done", async () => {
    const context = await setup()
    const queue = context.open()
    const events: Download[] = []
    const unsubscribe = queue.subscribe((download) => events.push(download))
    const queued = context.start(queue)
    await queue.idle()
    unsubscribe()

    const statuses = events.map((event) => event.status)
    expect(statuses.filter((status, index) => status !== statuses[index - 1])).toEqual([
      "queued",
      "downloading",
      "verifying",
      "done",
    ])
    expect(events.at(-1)).toMatchObject({ id: queued.id, status: "done", bytesDone: queued.bytesTotal })
    expect(events.every((event) => event.bytesDone <= event.bytesTotal)).toBe(true)

    // Nothing more is delivered once unsubscribed.
    const seen = events.length
    context.start(queue, [context.files[0]])
    await queue.idle()
    expect(events).toHaveLength(seen)
  })

  test("with a frozen clock only status changes reach subscribers", async () => {
    const context = await setup()
    const queue = context.open({ now: () => 1000 })
    const events: Download[] = []
    queue.subscribe((download) => events.push(download))
    context.start(queue)
    await queue.idle()
    expect(events.map((event) => event.status)).toEqual(["queued", "downloading", "verifying", "done"])
    expect(events.at(-1)).toMatchObject({ created: 1000, updated: 1000, bytesPerSecond: 0 })
  })

  test("reports speed and time left while bytes flow", async () => {
    const context = await setup()
    // Every reading of the clock is 50 ms after the one before, so progress is announced without waiting.
    const clock = { now: 0 }
    const queue = context.open({ now: () => (clock.now += 50) })
    const events: Download[] = []
    queue.subscribe((download) => events.push(download))
    context.start(queue)
    await queue.idle()
    const flowing = events.filter((event) => event.status === "downloading" && event.bytesPerSecond > 0)
    expect(flowing.length).toBeGreaterThan(0)
    flowing.forEach((event) =>
      expect(event.etaSeconds).toBe(Math.ceil((event.bytesTotal - event.bytesDone) / event.bytesPerSecond)),
    )
    expect(events.filter((event) => event.status !== "downloading").every((event) => event.bytesPerSecond === 0)).toBe(
      true,
    )
    expect(events.at(-1)?.etaSeconds).toBeUndefined()
  })

  test("a file that is already in place with the right size is not fetched again", async () => {
    const context = await setup()
    await Bun.write(path.join(context.dest, WEIGHTS), weights)
    const queue = context.open()
    const queued = context.start(queue)
    await queue.idle()
    expect(queue.get(queued.id)?.status).toBe("done")
    expect(context.requests(WEIGHTS)).toHaveLength(0)
    expect(context.server.files).toHaveLength(3)

    // Running the same download again costs no requests at all.
    const again = context.start(queue)
    await queue.idle()
    expect(queue.get(again.id)).toMatchObject({ status: "done", bytesDone: queued.bytesTotal })
    expect(context.server.files).toHaveLength(3)
  })

  test("a server that ignores Range still delivers the file, as one stream", async () => {
    const context = await setup()
    context.server.switches.ignoreRange = true
    const queue = context.open()
    const queued = context.start(queue)
    await queue.idle()
    expect(queue.get(queued.id)).toMatchObject({ status: "done", bytesDone: queued.bytesTotal })
    expect(await hashOf(path.join(context.dest, WEIGHTS))).toBe(sha256(weights))
    expect(await hashOf(path.join(context.dest, "tokenizer/vocab.json"))).toBe(sha256(small.vocab))
    expect(context.server.files.every((request) => request.status === 200)).toBe(true)
  })

  test("downloads run one at a time, first in first out", async () => {
    const context = await setup()
    const queue = context.open()
    const order: string[] = []
    queue.subscribe((download) => {
      if (download.status === "downloading" || download.status === "done")
        order.push(`${download.variant} ${download.status}`)
    })
    const first = queue.enqueue({
      repo: REPO,
      variant: "a",
      files: [context.files[3]],
      dest: path.join(context.dir, "a"),
    })
    const second = queue.enqueue({
      repo: REPO,
      variant: "b",
      files: [context.files[2]],
      dest: path.join(context.dir, "b"),
    })
    const third = queue.enqueue({
      repo: REPO,
      variant: "c",
      files: [context.files[1]],
      dest: path.join(context.dir, "c"),
    })
    expect([first.status, second.status, third.status]).toEqual(["downloading", "queued", "queued"])
    expect(queue.list().map((download) => download.variant)).toEqual(["a", "b", "c"])
    await queue.idle()
    expect(order.filter((entry, index) => entry !== order[index - 1])).toEqual([
      "a downloading",
      "a done",
      "b downloading",
      "b done",
      "c downloading",
      "c done",
    ])
  })

  test("two downloads that share a file fetch it once, even when they may run together", async () => {
    const context = await setup()
    const queue = context.open({ concurrency: 2 })
    const [config, vocab, tokenizer] = context.files
    const first = context.start(queue, [config, tokenizer])
    const second = context.start(queue, [vocab, tokenizer])
    await queue.idle()
    expect([queue.get(first.id)?.status, queue.get(second.id)?.status]).toEqual(["done", "done"])
    expect(context.requests("tokenizer.json")).toHaveLength(1)
  })

  test("refuses a file path that leads out of the destination", async () => {
    const context = await setup()
    const queue = context.open()
    expect(() => context.start(queue, [{ path: "../escape.bin", size: 4 }])).toThrow("outside the download folder")
    expect(queue.list()).toEqual([])
  })
})

describe("pause and resume", () => {
  test("resuming fetches only the ranges that were not finished", async () => {
    const context = await setup(large)
    context.server.switches.throttle = 256 * KiB
    const queue = context.open()
    const queued = context.start(queue, [context.files[3]])
    await until(queue, queued.id, (download) => download.bytesDone >= 5 * SEGMENT)
    queue.pause(queued.id)
    expect(queue.get(queued.id)?.status).toBe("paused")
    await queue.idle()

    const target = path.join(context.dest, WEIGHTS)
    const paused = queue.get(queued.id)
    const recorded = await sidecar(target)
    expect(paused).toMatchObject({ status: "paused", bytesPerSecond: 0 })
    expect(await Bun.file(`${target}.part`).exists()).toBe(true)
    expect(await Bun.file(target).exists()).toBe(false)
    expect(recorded.size).toBe(large.length)
    expect(recorded.sha256).toBe(sha256(large))
    // Everything that was written is on record, including the unfinished tail of each connection.
    expect(total(recorded.ranges)).toBe(paused?.bytesDone ?? 0)
    expect(total(recorded.ranges)).toBeGreaterThanOrEqual(5 * SEGMENT)
    expect(total(recorded.ranges)).toBeLessThan(large.length)

    const before = context.server.files.length
    context.server.switches.throttle = 0
    queue.resume(queued.id)
    await queue.idle()

    expect(queue.get(queued.id)).toMatchObject({ status: "done", bytesDone: large.length })
    expect(await hashOf(target)).toBe(sha256(large))
    const after = context.server.files.slice(before)
    expect(after.length).toBeGreaterThan(0)
    expect(after.filter((request) => refetched(request, recorded.ranges))).toEqual([])
    expect(total(after.map((request) => request.range ?? [0, 0]))).toBe(large.length - total(recorded.ranges))
  })

  test("a paused download survives a restart and finishes from where it stopped", async () => {
    const context = await setup(large)
    context.server.switches.throttle = 256 * KiB
    const first = context.open()
    const queued = context.start(first, [context.files[0], context.files[3]])
    await until(first, queued.id, (download) => download.bytesDone >= 5 * SEGMENT)
    first.pause(queued.id)
    await first.close()
    const recorded = await sidecar(path.join(context.dest, WEIGHTS))
    const before = context.server.files.length
    context.server.switches.throttle = 0

    const second = context.open()
    const restored = second.get(queued.id)
    expect(second.list()).toHaveLength(1)
    expect(restored).toMatchObject({ status: "paused", repo: REPO, variant: "default", dest: context.dest })
    expect(restored?.bytesDone).toBeGreaterThanOrEqual(5 * SEGMENT)
    // A paused download stays paused until someone resumes it.
    await second.idle()
    expect(context.server.files).toHaveLength(before)

    second.resume(queued.id)
    await second.idle()
    expect(second.get(queued.id)).toMatchObject({ status: "done", bytesDone: 700 + large.length })
    expect(await hashOf(path.join(context.dest, WEIGHTS))).toBe(sha256(large))
    expect(await hashOf(path.join(context.dest, "config.json"))).toBe(sha256(small.config))
    expect(context.server.files.slice(before).filter((request) => refetched(request, recorded.ranges))).toEqual([])
  })

  test("a download interrupted by shutdown carries on by itself after a restart", async () => {
    const context = await setup(large)
    context.server.switches.throttle = 256 * KiB
    const first = context.open()
    const queued = context.start(first, [context.files[3]])
    const waiting = context.start(first, [context.files[0]])
    await until(first, queued.id, (download) => download.bytesDone >= 2 * SEGMENT)
    await first.close()
    expect(first.get(queued.id)?.status).toBe("queued")
    const saved: { downloads: { id: string; status: string }[] } = await Bun.file(context.stateFile).json()
    expect(saved.downloads.map((download) => [download.id, download.status])).toEqual([
      [queued.id, "queued"],
      [waiting.id, "queued"],
    ])
    const recorded = await sidecar(path.join(context.dest, WEIGHTS))
    const before = context.server.files.length
    context.server.switches.throttle = 0

    const second = context.open()
    await second.idle()
    expect(second.list().map((download) => download.status)).toEqual(["done", "done"])
    expect(await hashOf(path.join(context.dest, WEIGHTS))).toBe(sha256(large))
    expect(context.server.files.slice(before).filter((request) => refetched(request, recorded.ranges))).toEqual([])
  })

  test("pausing a queued download keeps it out of the queue until it is resumed", async () => {
    const context = await setup(large)
    context.server.switches.throttle = 256 * KiB
    const queue = context.open()
    const running = context.start(queue, [context.files[3]])
    const waiting = queue.enqueue({
      repo: REPO,
      variant: "b",
      files: [context.files[0]],
      dest: path.join(context.dir, "b"),
    })
    queue.pause(waiting.id)
    context.server.switches.throttle = 0
    queue.pause(running.id)
    queue.resume(running.id)
    await queue.idle()
    expect(queue.get(running.id)?.status).toBe("done")
    expect(queue.get(waiting.id)).toMatchObject({ status: "paused", bytesDone: 0 })
    queue.resume(waiting.id)
    await queue.idle()
    expect(queue.get(waiting.id)?.status).toBe("done")
  })
})

describe("cancel and clear", () => {
  test("cancel stops the transfer and removes every partial file", async () => {
    const context = await setup(large)
    context.server.switches.throttle = 256 * KiB
    const queue = context.open()
    const queued = context.start(queue)
    await until(queue, queued.id, (download) => download.bytesDone >= 2 * SEGMENT)
    expect((await readdir(context.dest)).some((name) => name.endsWith(".part"))).toBe(true)
    await queue.cancel(queued.id)

    expect(queue.get(queued.id)).toMatchObject({ status: "cancelled", bytesDone: 0, bytesPerSecond: 0 })
    // Nothing had been renamed yet, so the folder was left empty and went too.
    expect(await readdir(path.dirname(context.dest))).toEqual([])
    const requests = context.server.files.length
    await queue.idle()
    expect(context.server.files).toHaveLength(requests)
  })

  test("cancel leaves finished files and other content of the folder alone", async () => {
    const context = await setup(large)
    await Bun.write(path.join(context.dest, "config.json"), small.config)
    await Bun.write(path.join(context.dest, "notes.txt"), "mine")
    context.server.switches.throttle = 256 * KiB
    const queue = context.open()
    const queued = context.start(queue)
    await until(queue, queued.id, (download) => download.bytesDone >= 700 + 2 * SEGMENT)
    await queue.cancel(queued.id)
    expect((await readdir(context.dest, { recursive: true })).toSorted()).toEqual(["config.json", "notes.txt"])
    expect(queue.get(queued.id)).toMatchObject({ status: "cancelled", bytesDone: 700 })
  })

  test("clear forgets finished entries only", async () => {
    const context = await setup(large)
    const queue = context.open()
    const finished = context.start(queue, [context.files[0]])
    await queue.idle()
    context.server.switches.throttle = 256 * KiB
    const running = context.start(queue, [context.files[3]])
    queue.clear(running.id)
    queue.clear(finished.id)
    expect(queue.list().map((download) => download.id)).toEqual([running.id])
    expect(queue.get(finished.id)).toBeUndefined()
    await queue.cancel(running.id)
    queue.clear(running.id)
    await queue.idle()
    expect(queue.list()).toEqual([])
    expect(await Bun.file(context.stateFile).json()).toEqual({ version: 1, downloads: [] })
    // The finished file itself is not touched by forgetting its entry.
    expect(await Bun.file(path.join(context.dest, "config.json")).exists()).toBe(true)
  })
})

describe("state file", () => {
  test("an unreadable state file starts an empty queue instead of failing", async () => {
    const context = await setup()
    await Bun.write(context.stateFile, "{ not json")
    const queue = context.open()
    expect(queue.list()).toEqual([])
    const queued = context.start(queue, [context.files[0]])
    await queue.idle()
    const saved: { version: number; downloads: { id: string; status: string }[] } = await Bun.file(
      context.stateFile,
    ).json()
    expect(saved.version).toBe(1)
    expect(saved.downloads.map((download) => [download.id, download.status])).toEqual([[queued.id, "done"]])
  })
})

describe("failures", () => {
  test("a corrupt file fails verification and is removed", async () => {
    const context = await setup()
    context.server.switches.corrupt = WEIGHTS
    const queue = context.open()
    const queued = context.start(queue)
    await queue.idle()

    const failed = queue.get(queued.id)
    expect(failed?.status).toBe("failed")
    expect(failed?.error).toBe(
      "Checksum mismatch for model.safetensors: the downloaded file is corrupt and was removed; try the download again",
    )
    expect(failed?.files.find((file) => file.path === WEIGHTS)).toMatchObject({ status: "failed", done: 0 })
    const left = await readdir(context.dest)
    expect(left.filter((name) => name.startsWith(WEIGHTS))).toEqual([])

    // Trying again fetches the file afresh, and a good copy goes through.
    context.server.switches.corrupt = undefined
    queue.resume(queued.id)
    await queue.idle()
    expect(queue.get(queued.id)).toMatchObject({ status: "done", error: undefined })
    expect(await hashOf(path.join(context.dest, WEIGHTS))).toBe(sha256(weights))
  })

  test("a 500 is retried and the download completes", async () => {
    const context = await setup()
    context.server.switches.failures = new Set([2, 5])
    const queue = context.open()
    const queued = context.start(queue)
    await queue.idle()
    expect(queue.get(queued.id)).toMatchObject({ status: "done", error: undefined })
    expect(context.server.files.filter((request) => request.status === 500)).toHaveLength(2)
    expect(context.server.files).toHaveLength(10)
    expect(await hashOf(path.join(context.dest, WEIGHTS))).toBe(sha256(weights))
    expect(await hashOf(path.join(context.dest, "tokenizer.json"))).toBe(sha256(small.tokenizer))
  })

  test("a server that keeps failing ends the download with the error", async () => {
    const context = await setup()
    context.server.switches.status = 503
    const queue = context.open({ retry: { attempts: 3, delayMs: 1 }, connections: 1 })
    const queued = context.start(queue, [context.files[0]])
    await queue.idle()
    expect(queue.get(queued.id)).toMatchObject({
      status: "failed",
      error: "Hugging Face answered HTTP 503 for config.json (gave up after 3 tries)",
    })
    expect(context.server.files).toHaveLength(3)
  })

  test("401 fails at once with the login message", async () => {
    const context = await setup()
    context.server.switches.status = 401
    const queue = context.open({ connections: 2 })
    const queued = context.start(queue)
    await queue.idle()
    expect(queue.get(queued.id)).toMatchObject({
      status: "failed",
      error: "This model needs a Hugging Face login or licence acceptance",
    })
    // No retries: at most one request per connection went out.
    expect(context.server.files.length).toBeLessThanOrEqual(2)
    expect(context.server.files.every((request) => request.status === 401)).toBe(true)
  })

  test("404 fails at once", async () => {
    const context = await setup()
    const queue = context.open({ connections: 1 })
    const queued = context.start(queue, [{ path: "missing.bin", size: 10 }])
    await queue.idle()
    expect(queue.get(queued.id)).toMatchObject({
      status: "failed",
      error: "missing.bin was not found on Hugging Face",
    })
    expect(context.server.files).toHaveLength(1)
  })

  test("the hub token travels with file requests", async () => {
    const context = await setup()
    const queue = context.open({ hub: createHub({ endpoint: context.server.endpoint, token: "hf_test" }) })
    context.start(queue, [context.files[0]])
    await queue.idle()
    expect(context.server.files.map((request) => request.authorization)).toEqual(["Bearer hf_test"])
  })
})

describe("disk guard", () => {
  test("refuses a download that would eat into the reserve", async () => {
    const context = await setup()
    const queue = context.open({ reserveBytes: undefined, freeBytes: async () => 21.4 * GiB })
    const queued = queue.enqueue({
      repo: REPO,
      variant: "default",
      files: [{ path: WEIGHTS, size: Math.round(5.9 * GiB) }],
      dest: context.dest,
    })
    await queue.idle()
    expect(queue.get(queued.id)).toMatchObject({
      status: "failed",
      error: "Not enough disk space: needs 5.9 GB, 21.4 GB free, 20 GB kept in reserve",
      bytesDone: 0,
    })
    expect(context.server.files).toHaveLength(0)
    expect(await Bun.file(context.dest).exists()).toBe(false)
  })

  test("checks again on resume, counting only what is still missing", async () => {
    const context = await setup(large)
    const disk = { free: 100 * GiB }
    context.server.switches.throttle = 256 * KiB
    const queue = context.open({ reserveBytes: 1 * GiB, freeBytes: async () => disk.free })
    const queued = context.start(queue, [context.files[3]])
    await until(queue, queued.id, (download) => download.bytesDone >= 5 * SEGMENT)
    queue.pause(queued.id)
    await queue.idle()
    const missing = large.length - (queue.get(queued.id)?.bytesDone ?? 0)
    context.server.switches.throttle = 0

    disk.free = 1 * GiB + missing - 1
    queue.resume(queued.id)
    await queue.idle()
    expect(queue.get(queued.id)?.status).toBe("failed")
    expect(queue.get(queued.id)?.error).toStartWith("Not enough disk space: needs ")
    expect(queue.get(queued.id)?.error).toEndWith(", 1 GB free, 1 GB kept in reserve")

    disk.free = 1 * GiB + missing
    queue.resume(queued.id)
    await queue.idle()
    expect(queue.get(queued.id)).toMatchObject({ status: "done", error: undefined })
  })
})
