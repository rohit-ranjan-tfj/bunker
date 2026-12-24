// Pictures: the hub's side of the Images pane. The work is done by @bunker/images, which runs mflux in a
// worker process; this file gives it the memory lock, the installed models, and routes for the app.
//
// An image model and a language model never share memory: before the worker loads a model it takes the
// supervisor's claim, which unloads the language model and makes chat requests wait until the pictures are done.

import {
  createImages,
  defaultPreset,
  ImagesError,
  LIMITS,
  type EditInput,
  type GenerateInput,
  type ImageRecord,
  type ImagesEvent,
} from "@bunker/images"
import type { createStore } from "@bunker/library/store"
import type { Supervisor } from "@bunker/engines/supervisor"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import type { HubEvent, ImagesInfo } from "./api"
import type { Home } from "./home"
import { HttpError, invalid, type createRouter } from "./router"
import type { HubTool } from "./tools/server"

export type ImagesOptions = {
  readonly home: Home
  readonly router: ReturnType<typeof createRouter>
  readonly emit: (event: HubEvent) => void
  readonly store: ReturnType<typeof createStore>
  readonly supervisor: Pick<Supervisor, "claim">
  /** The Python of the mflux environment, when it is not in the tools folder. */
  readonly python?: string
  /** The worker script, for tests. */
  readonly worker?: string
}

const statuses: Record<ImagesError["reason"], number> = {
  invalid: 400,
  unsupported: 400,
  unavailable: 409,
  missing: 404,
  closed: 503,
}

const THUMB_SIDE = 512
const UPLOAD_LIMIT = 30 * 1024 * 1024
const uploads: Record<string, string> = { "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp" }

/** How long an idle image model stays in memory when nothing else wants it. */
const IDLE_MS = 5 * 60_000

/**
 * How much memory MLX may keep for reuse between steps, in GB. Left to itself it keeps everything: the worker
 * reached 12.3 GB during an edit on a 16 GB Mac and pushed other apps to the disk. With 1 GB it peaks at 7.4 GB
 * and takes about as long (D24).
 */
const CACHE_GB = 1

export function createImagesRoutes(options: ImagesOptions) {
  const wanted = { model: false }
  const python = options.python ?? path.join(options.home.tools, "mflux", "bin", "python")
  const images = createImages({
    home: options.home.root,
    python,
    worker: options.worker,
    cacheLimitGb: CACHE_GB,
    emit: (event: ImagesEvent) => options.emit({ type: "images.updated", event }),
    // The claim is held for as long as the worker lives; the supervisor's job ends when it is released.
    claim: () =>
      new Promise((granted) => {
        void options.supervisor.claim(
          "Image model in memory",
          () =>
            new Promise<void>((release) =>
              granted({
                release() {
                  wanted.model = false
                  release()
                },
              }),
            ),
          { wanted: giveWay },
        )
      }),
    // Kept warm for the next picture, unless a language model is waiting for the memory.
    idleUnloadMs: () => (wanted.model ? 1 : IDLE_MS),
  })

  /**
   * A language model request is waiting. An idle image model leaves now; a busy one finishes what is queued and
   * then leaves at once, since `idleUnloadMs` is read when the queue runs dry.
   */
  function giveWay() {
    wanted.model = true
    if (images.state().status === "idle") void images.release()
  }
  const thumbs = path.join(options.home.files, "images", ".thumbs")
  const references = path.join(options.home.files, "images", "references")

  /** Engine errors become answers the app can show as they are. */
  const safely = <Result>(work: Promise<Result>) =>
    work.catch((cause: unknown) => {
      if (cause instanceof ImagesError) throw new HttpError(statuses[cause.reason], cause.message, cause.reason)
      throw cause
    })

  const installed = async () => images.models(await options.store.list())

  async function model(id: unknown) {
    const all = await installed()
    const found = typeof id === "string" ? all.find((item) => item.id === id) : all.find((item) => item.supported)
    if (!found) throw new HttpError(409, "No image model is installed. Get one in Models first.", "unavailable")
    return { id: found.id, path: found.path }
  }

  async function info(): Promise<ImagesInfo> {
    return {
      ready: await Bun.file(python).exists(),
      state: images.state(),
      models: await installed(),
      presets: images.presets,
      defaultPreset,
      limits: LIMITS,
      jobs: images.jobs.list(),
    }
  }

  async function picture(id: string): Promise<ImageRecord> {
    const record = await safely(images.gallery.get(id))
    if (!record) throw new HttpError(404, "That picture was not found.", "missing")
    return record
  }

  /** A small JPEG of a picture for the gallery grid, made once with the Mac's own image tool. */
  async function thumbnail(record: ImageRecord) {
    const file = path.join(thumbs, `${record.id}.jpg`)
    if (await Bun.file(file).exists()) return file
    // Without the tool the full picture is sent instead.
    if (!Bun.which("sips")) return record.path
    await mkdir(thumbs, { recursive: true })
    const made = Bun.spawn(
      [
        "sips",
        "-Z",
        String(THUMB_SIDE),
        "-s",
        "format",
        "jpeg",
        "-s",
        "formatOptions",
        "80",
        record.path,
        "--out",
        file,
      ],
      { stdout: "ignore", stderr: "ignore" },
    )
    return (await made.exited) === 0 ? file : record.path
  }

  const send = (file: string) =>
    new Response(Bun.file(file), {
      headers: {
        "content-type": file.endsWith(".jpg") ? "image/jpeg" : "image/png",
        "content-security-policy": "default-src 'none'; sandbox",
        "x-content-type-options": "nosniff",
        "cache-control": "private, max-age=3600",
      },
    })

  const router = options.router
  router.get("/images", info)
  router.get("/images/gallery", () => images.gallery.list())
  router.get("/images/file", async ({ url }) => send((await picture(url.searchParams.get("id") ?? "")).path))
  router.get("/images/thumb", async ({ url }) => send(await thumbnail(await picture(url.searchParams.get("id") ?? ""))))

  router.post("/images/generate", async ({ body }) => {
    const input = await body<Partial<Omit<GenerateInput, "model">> & { model?: string }>()
    if (typeof input.prompt !== "string" || !input.prompt.trim()) invalid("Describe the picture you want.")
    return safely(images.generate({ ...input, prompt: input.prompt, model: await model(input.model) }))
  })

  router.post("/images/edit", async ({ body }) => {
    const input = await body<Partial<Omit<EditInput, "model">> & { model?: string }>()
    if (typeof input.prompt !== "string" || !input.prompt.trim()) invalid("Say what to change in the picture.")
    // Reference pictures are ones the user uploaded here, never an arbitrary path on the Mac.
    const outside = (input.references ?? []).find((file) => path.dirname(path.resolve(file)) !== references)
    if (outside) invalid("A reference picture must be uploaded first.")
    return safely(images.edit({ ...input, prompt: input.prompt, model: await model(input.model) }))
  })

  router.post("/images/upscale", async ({ body }) => {
    const input = await body<{ model?: string; from?: string; scale?: number }>()
    const upscaler = (await installed()).find((item) => item.capabilities.upscale && item.supported)
    if (!upscaler) throw new HttpError(409, "Upscaling needs its own model, which is not installed.", "unavailable")
    return safely(
      images.upscale({ model: { id: upscaler.id, path: upscaler.path }, from: input.from, scale: input.scale }),
    )
  })

  /** Takes one picture from the user as the raw request body, to use as a reference for an edit. */
  router.post("/images/reference", async ({ request }) => {
    const extension = uploads[(request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase()]
    if (!extension) throw new HttpError(415, "Use a PNG, JPEG or WebP picture.", "unsupported")
    const bytes = new Uint8Array(await request.arrayBuffer())
    if (bytes.byteLength === 0 || bytes.byteLength > UPLOAD_LIMIT)
      throw new HttpError(413, "The picture is empty or larger than 30 MB.", "too_large")
    await mkdir(references, { recursive: true })
    const file = path.join(references, `${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}${extension}`)
    await Bun.write(file, bytes)
    return { path: file, bytes: bytes.byteLength }
  })

  router.post("/images/jobs/cancel", async ({ body }) => {
    const { id } = await body<{ id?: string }>()
    return safely(Promise.resolve().then(() => images.jobs.cancel(id ?? "")))
  })

  router.delete("/images/gallery", async ({ body }) => {
    const { id } = await body<{ id?: string }>()
    const removed = await safely(images.gallery.remove(id ?? ""))
    if (!removed) throw new HttpError(404, "That picture was not found.", "missing")
    await Bun.file(path.join(thumbs, `${id}.jpg`))
      .delete()
      .catch(() => undefined)
    return { ok: true }
  })

  /** Gives the memory back now instead of after the idle wait. */
  router.post("/images/release", async () => {
    await images.release()
    return images.state()
  })

  /** For agents: make one picture and wait for it. The picture lands in the gallery like any other. */
  const tool: HubTool = {
    name: "image_generate",
    description:
      "Make a new picture from imagination (art, an illustration, an invented scene) from a description, and only when the user asks for one. Not for showing what a real thing looks like: image_search finds real pictures. Never for a web page, an app, code, a diagram or a chart: write those yourself. It takes a minute or two. The picture appears in the conversation and is kept in the Images pane.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "What the picture shows: subject, setting, style, light." },
        shape: {
          type: "string",
          enum: ["small", "square", "landscape", "portrait"],
          description: "Default small (768 pixels, the quickest). square is 1024 pixels and takes twice as long.",
        },
      },
      required: ["prompt"],
    },
    async run(args) {
      const prompt = typeof args.prompt === "string" ? args.prompt.trim() : ""
      if (!prompt) return { text: "Give the description of the picture in prompt.", failed: true }
      const preset =
        images.presets.find((item) => item.id === args.shape) ??
        images.presets.find((item) => item.id === defaultPreset)
      const started = await Promise.resolve()
        .then(async () =>
          images.generate({ prompt, model: await model(undefined), width: preset?.width, height: preset?.height }),
        )
        .catch((cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause))))
      if (started instanceof Error) return { text: started.message, failed: true }
      const done = await images.jobs.wait(started.id)
      if (done.status !== "done" || !done.output)
        return { text: done.error ?? "The picture could not be made.", failed: true }
      return `Made the picture: ${done.output.width} by ${done.output.height}, ${Math.round(done.output.seconds)} seconds. It is saved as ${done.output.path}. The user already sees it in the conversation, so do not repeat the file name.`
    },
  }

  return {
    images,
    info,
    tool,
    close: () => images.close(),
  }
}
