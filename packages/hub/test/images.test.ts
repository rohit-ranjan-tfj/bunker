import { afterEach, describe, expect, test } from "bun:test"
import { cp, mkdtemp, realpath, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { HubEvent, ImageJob, ImageRecord, ImagesInfo } from "../src/api"
import { createHub } from "../src/hub"

const fixture = path.join(import.meta.dir, "../../images/test/fixture/models/image/mflux-community")
const worker = path.join(import.meta.dir, "../../images/test/fake-worker.ts")
const klein = "mflux/mflux-community/flux-3-image-klein-mflux-q4"

describe("pictures in a hub", () => {
  const cleanup: (() => Promise<unknown>)[] = []
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((stop) => stop()))
  })

  async function start(input: { model?: boolean } = {}) {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "bunker-pictures-")))
    if (input.model !== false)
      await cp(
        path.join(fixture, "flux-3-image-klein-mflux-q4"),
        path.join(dir, "models", "image", "mflux-community", "flux-3-image-klein-mflux-q4"),
        { recursive: true },
      )
    const hub = await createHub({
      home: dir,
      fake: true,
      sampleEveryMs: 60_000,
      images: { python: process.execPath, worker },
    })
    cleanup.push(async () => {
      await hub.close()
      await rm(dir, { recursive: true, force: true })
    })
    const send = (method: string, route: string, body?: unknown, headers: Record<string, string> = {}) =>
      hub.fetch(
        new Request(`http://bunker.test/api/bunker${route}`, {
          method,
          headers: { "content-type": "application/json", ...headers },
          body: body === undefined ? undefined : body instanceof Blob ? body : JSON.stringify(body),
        }),
      )
    const call = async <T>(method: string, route: string, body?: unknown) => {
      const response = await send(method, route, body)
      return { status: response.status, body: (await response.json()) as T }
    }
    /** Waits until the job is finished, by asking the way the app would after a missed event. */
    const settled = async (id: string) => {
      const deadline = Date.now() + 8_000
      const look = async (): Promise<ImageJob> => {
        const job = (await call<ImagesInfo>("GET", "/images")).body.jobs.find((item) => item.id === id)
        if (job && ["done", "failed", "cancelled"].includes(job.status)) return job
        if (Date.now() > deadline) throw new Error(`The job did not finish: ${JSON.stringify(job)}`)
        await Bun.sleep(20)
        return look()
      }
      return look()
    }
    return { hub, dir, send, call, settled }
  }

  test("lists the installed image model with what it can do", async () => {
    const { call } = await start()
    const info = (await call<ImagesInfo>("GET", "/images")).body
    expect(info.ready).toBe(true)
    expect(info.state.status).toBe("stopped")
    expect(info.models.map((model) => model.id)).toEqual([klein])
    expect(info.models[0]).toMatchObject({ supported: true, family: "flux3", capabilities: { textToImage: true } })
    expect(info.presets.length).toBeGreaterThan(2)
  })

  test("a prompt becomes a picture in the gallery, with a file and a thumbnail to show", async () => {
    const { call, send, settled } = await start()
    const queued = await call<ImageJob>("POST", "/images/generate", { prompt: "a red door", width: 512, height: 512 })
    expect(queued.status).toBe(200)
    expect(queued.body).toMatchObject({ kind: "generate", input: { prompt: "a red door", width: 512, height: 512 } })
    const job = await settled(queued.body.id)
    expect(job.status).toBe("done")

    const gallery = (await call<ImageRecord[]>("GET", "/images/gallery")).body
    expect(gallery.map((record) => record.id)).toEqual([job.id])
    const file = await send("GET", `/images/file?id=${job.id}`)
    expect(file.headers.get("content-type")).toBe("image/png")
    expect((await file.arrayBuffer()).byteLength).toBeGreaterThan(20)
    expect((await send("GET", `/images/thumb?id=${job.id}`)).status).toBe(200)

    expect((await call("DELETE", "/images/gallery", { id: job.id })).status).toBe(200)
    expect((await call<ImageRecord[]>("GET", "/images/gallery")).body).toEqual([])
    expect((await send("GET", `/images/file?id=${job.id}`)).status).toBe(404)
  })

  test("making a picture takes the memory lock, and events reach the app", async () => {
    const { hub, call, settled } = await start()
    const events: HubEvent[] = []
    const claims: (string | undefined)[] = []
    const stop = hub.events.subscribe((event) => {
      events.push(event)
      if (event.type === "engines.updated") claims.push(event.state.claim?.label)
    })
    const queued = (await call<ImageJob>("POST", "/images/generate", { prompt: "a quiet lake" })).body
    await settled(queued.id)
    stop()
    expect(claims).toContain("Image model in memory")
    expect(events.some((event) => event.type === "images.updated" && event.event.type === "job")).toBe(true)
    // Giving the memory back ends the claim.
    await call("POST", "/images/release")
    expect(hub.engines.supervisor.state().claim).toBeUndefined()
  })

  test("an idle image model gives the memory back as soon as a language model asks for it", async () => {
    const { hub, call, settled } = await start()
    const queued = (await call<ImageJob>("POST", "/images/generate", { prompt: "a quiet lake" })).body
    await settled(queued.id)
    // The picture is made and the image model stays warm, holding the memory.
    expect(hub.engines.supervisor.state().claim?.label).toBe("Image model in memory")
    const started = Date.now()
    const lease = await hub.engines.supervisor.acquire("fake/fake-small")
    // Not the five minutes an idle image model would otherwise stay.
    expect(Date.now() - started).toBeLessThan(6_000)
    expect(hub.engines.supervisor.state().claim).toBeUndefined()
    expect(hub.engines.supervisor.state().loaded?.id).toBe("fake/fake-small")
    lease.release()
  })

  test("says what is wrong instead of queueing a picture that cannot be made", async () => {
    const { call } = await start()
    expect((await call("POST", "/images/generate", { prompt: "  " })).status).toBe(400)
    const odd = await call<{ error: { message: string } }>("POST", "/images/generate", { prompt: "x", width: 500 })
    expect(odd.status).toBe(400)
    expect(odd.body.error.message).toContain("16")
    expect((await call("POST", "/images/edit", { prompt: "x", references: ["/etc/passwd"] })).status).toBe(400)
    expect((await call("POST", "/images/upscale", { from: "nothing" })).status).toBe(409)
    expect((await call("POST", "/images/jobs/cancel", { id: "nope" })).status).toBe(404)
  })

  test("with no image model installed it says to get one", async () => {
    const { call } = await start({ model: false })
    expect((await call<ImagesInfo>("GET", "/images")).body.models).toEqual([])
    const refused = await call<{ error: { message: string } }>("POST", "/images/generate", { prompt: "a tree" })
    expect(refused.status).toBe(409)
    expect(refused.body.error.message).toContain("No image model is installed")
  })

  test("an uploaded picture can be the reference for an edit, and nothing else can", async () => {
    const { send, call, settled } = await start()
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
      "base64",
    )
    const uploaded = await send("POST", "/images/reference", new Blob([png]), { "content-type": "image/png" })
    expect(uploaded.status).toBe(200)
    const reference = ((await uploaded.json()) as { path: string }).path
    expect((await send("POST", "/images/reference", new Blob([png]), { "content-type": "text/html" })).status).toBe(415)

    const queued = await call<ImageJob>("POST", "/images/edit", {
      prompt: "make it night",
      references: [reference],
      width: 512,
      height: 512,
    })
    expect(queued.status).toBe(200)
    expect((await settled(queued.body.id)).status).toBe("done")
  })
})
