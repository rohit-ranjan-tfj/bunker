import { afterEach, describe, expect, test } from "bun:test"
import path from "node:path"
import { ImagesError } from "../src"
import type { Images } from "../src"
import { installed, klein, krea, mystery, partial, renamed, seedvr2, start, turbo } from "./harness"

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((stop) => stop()))
})

/** The reason and message a call is refused with. */
const refusal = (attempt: Promise<unknown>) =>
  attempt.then(
    () => "accepted",
    (error: unknown) =>
      error instanceof ImagesError ? `${error.reason}: ${error.message}` : `not an ImagesError: ${error}`,
  )

async function setup() {
  const engine = await start(cleanup)
  const picture = path.join(engine.home, "reference.png")
  await Bun.write(picture, "stands in for a picture")
  return { ...engine, picture }
}

/** Nothing was queued and no worker was started. */
function untouched(engine: { images: Images; trace: () => string[] }) {
  expect(engine.images.jobs.list()).toEqual([])
  expect(engine.trace()).toEqual([])
  expect(engine.images.state()).toEqual({ status: "stopped", queued: 0 })
}

describe("validation", () => {
  test("sizes must be multiples of 16 within the limits", async () => {
    const engine = await setup()
    const generate = (size: { width?: number; height?: number }) =>
      refusal(engine.images.generate({ model: klein, prompt: "a boat", ...size }))
    expect(await generate({ width: 1000 })).toBe(
      "invalid: Width must be a multiple of 16 between 256 and 1536, got 1000.",
    )
    expect(await generate({ height: 128 })).toBe(
      "invalid: Height must be a multiple of 16 between 256 and 1536, got 128.",
    )
    expect(await generate({ width: 2048, height: 1024 })).toBe(
      "invalid: Width must be a multiple of 16 between 256 and 1536, got 2048.",
    )
    expect(await generate({ height: 512.5 })).toBe(
      "invalid: Height must be a multiple of 16 between 256 and 1536, got 512.5.",
    )
    expect(await generate({ width: 1536, height: 1536 })).toBe(
      "invalid: 1536 x 1536 is 2359296 pixels, more than the limit of 1572864. Make one side smaller.",
    )
    untouched(engine)
  })

  test("every preset is a size the engine accepts", async () => {
    const { images } = await start(cleanup)
    const jobs = await Promise.all(
      images.presets.map((preset) =>
        images.generate({ model: klein, prompt: "a boat", width: preset.width, height: preset.height }),
      ),
    )
    expect(jobs.map((job) => `${job.input.width}x${job.input.height}`)).toEqual([
      "512x512",
      "768x768",
      "1024x1024",
      "1024x768",
      "768x1024",
    ])
    // Three sizes were timed on a 16 GB Mac; the two in between say they were not.
    expect(images.presets.filter((preset) => preset.measured).map((preset) => preset.id)).toEqual([
      "draft",
      "small",
      "square",
    ])
    expect(
      images.presets.filter((preset) => !preset.measured).every((preset) => preset.note.includes("not timed")),
    ).toBe(true)
  })

  test("limits can be changed by the host", async () => {
    const { images } = await start(cleanup, { limits: { maxSide: 512, maxSteps: 8 } })
    const generate = (input: { width?: number; steps?: number }) =>
      refusal(images.generate({ model: turbo, prompt: "a boat", width: 512, height: 512, steps: 4, ...input }))
    expect(await generate({ width: 768 })).toBe("invalid: Width must be a multiple of 16 between 256 and 512, got 768.")
    expect(await generate({ steps: 9 })).toBe("invalid: Steps must be a whole number between 1 and 8, got 9.")
    expect(await generate({ steps: 8 })).toBe("accepted")
  })

  test("prompt, steps, seed and guidance are checked", async () => {
    const engine = await setup()
    const generate = (input: Record<string, unknown>) =>
      refusal(engine.images.generate({ model: klein, prompt: "a boat", ...input }))
    expect(await generate({ prompt: "   " })).toBe("invalid: A prompt is needed.")
    expect(await generate({ steps: 0 })).toBe("invalid: Steps must be a whole number between 1 and 100, got 0.")
    expect(await generate({ steps: 101 })).toBe("invalid: Steps must be a whole number between 1 and 100, got 101.")
    expect(await generate({ steps: 4.5 })).toBe("invalid: Steps must be a whole number between 1 and 100, got 4.5.")
    expect(await generate({ seed: -1 })).toBe(
      "invalid: The seed must be a whole number between 0 and 4294967295, got -1.",
    )
    expect(await generate({ seed: 2 ** 32 })).toBe(
      "invalid: The seed must be a whole number between 0 and 4294967295, got 4294967296.",
    )
    // Qwen Image Edit has a guidance setting; the two models above have none.
    expect(
      await refusal(
        engine.images.edit({ model: renamed, prompt: "warmer", references: [engine.picture], guidance: 21 }),
      ),
    ).toBe("invalid: Guidance must be between 0 and 20, got 21.")
    untouched(engine)
  })

  test("a model is asked only for what it can do", async () => {
    const engine = await setup()
    const { images, picture } = engine
    expect(await refusal(images.generate({ model: klein, prompt: "a boat", negativePrompt: "blurry" }))).toBe(
      "unsupported: FLUX 3 Image Klein does not take a negative prompt.",
    )
    expect(await refusal(images.generate({ model: klein, prompt: "a boat", guidance: 3.5 }))).toBe(
      "unsupported: FLUX 3 Image Klein has no guidance setting.",
    )
    expect(await refusal(images.edit({ model: klein, prompt: "warmer", references: [picture], strength: 0.5 }))).toBe(
      "unsupported: FLUX 3 Image Klein has no strength setting. It edits from reference pictures and the prompt alone.",
    )
    expect(await refusal(images.edit({ model: turbo, prompt: "warmer", references: [picture] }))).toBe(
      "unsupported: Z-Image Turbo cannot edit from reference pictures. Give it one source picture and a strength.",
    )
    expect(await refusal(images.generate({ model: renamed, prompt: "a boat" }))).toBe(
      "unsupported: Qwen Image Edit cannot make a picture from text alone. Give it reference pictures to edit.",
    )
    expect(await refusal(images.generate({ model: seedvr2, prompt: "a boat" }))).toBe(
      "unsupported: SeedVR2 3B upscaler only upscales pictures.",
    )
    untouched(engine)
  })

  test("a model that cannot be run is refused with the reason", async () => {
    const engine = await setup()
    const generate = (model: { id: string; path: string }) =>
      refusal(engine.images.generate({ model, prompt: "a boat" }))
    expect(await generate(krea)).toBe(
      `unsupported: ${krea.id}: mflux knows this model as krea-2, but Bunker cannot run it yet.`,
    )
    expect(await generate(mystery)).toBe(
      `unsupported: ${mystery.id}: mflux does not know a model by this folder's name.`,
    )
    expect(await generate(partial)).toBe(
      `unsupported: ${partial.id}: The folder has no transformer folder, so it was not saved by mflux or is not complete.`,
    )
    expect(await generate(installed("image", "nobody/flux-3-image-klein-mflux-q4"))).toBe(
      "unavailable: The model is not installed: mflux/nobody/flux-3-image-klein-mflux-q4",
    )
    // mflux would take a bare "org/name" for a repository to download.
    expect(await generate({ id: klein.id, path: "mflux-community/flux-3-image-klein-mflux-q4" })).toBe(
      "invalid: The model path must be absolute: mflux-community/flux-3-image-klein-mflux-q4",
    )
    untouched(engine)
  })

  test("reference pictures must exist and be no more than the model takes", async () => {
    const engine = await setup()
    const { images, picture, home } = engine
    const edit = (input: Record<string, unknown>) => refusal(images.edit({ model: klein, prompt: "warmer", ...input }))
    const missing = path.join(home, "gone.png")
    expect(await edit({})).toBe("invalid: An edit needs at least one reference picture.")
    expect(await edit({ references: [picture, missing] })).toBe(
      `invalid: The reference picture does not exist: ${missing}`,
    )
    expect(await edit({ references: ["relative.png"] })).toBe(
      "invalid: The reference picture must be an absolute path: relative.png",
    )
    expect(await edit({ references: [home] })).toBe(`invalid: The reference picture does not exist: ${home}`)
    const eleven = await Promise.all(
      Array.from({ length: 11 }, async (_, index) => {
        const file = path.join(home, `reference-${index}.png`)
        await Bun.write(file, "stands in for a picture")
        return file
      }),
    )
    expect(await edit({ references: eleven })).toBe(
      "invalid: FLUX 3 Image Klein takes at most 10 reference pictures, got 11.",
    )
    expect(await edit({ references: [picture], width: 1024 })).toBe(
      "invalid: Give both a width and a height, or neither to take the size of the first reference.",
    )
    expect(await edit({ from: "img-nothing" })).toBe("missing: No picture in the gallery has the id img-nothing.")
    expect(
      await refusal(images.edit({ model: turbo, prompt: "warmer", references: eleven.slice(0, 2), strength: 0.5 })),
    ).toBe("invalid: A strength applies to exactly one source picture.")
    expect(await refusal(images.edit({ model: turbo, prompt: "warmer", references: [picture], strength: 1 }))).toBe(
      "invalid: Strength must be more than 0 and less than 1, got 1.",
    )
    untouched(engine)
  })

  test("upscaling is unavailable until a SeedVR2 model is installed", async () => {
    const engine = await setup()
    const { images, picture } = engine
    expect(await refusal(images.upscale({ model: klein, image: picture }))).toBe(
      "unavailable: Upscaling is unavailable until a SeedVR2 model is installed. FLUX 3 Image Klein is not an upscaler.",
    )
    expect(await refusal(images.upscale({ model: installed("other", "numz/absent"), image: picture }))).toBe(
      "unavailable: Upscaling is unavailable until a SeedVR2 model is installed. The model is not installed: other/numz/absent",
    )
    expect(await refusal(images.upscale({ model: seedvr2 }))).toBe("invalid: Upscaling needs a picture.")
    expect(await refusal(images.upscale({ model: seedvr2, image: picture, scale: 8 }))).toBe(
      "invalid: Scale must be more than 1 and at most 4, got 8.",
    )
    untouched(engine)
  })

  test("with a SeedVR2 model installed, an upscale runs like any other job", async () => {
    const { images, picture, commands } = await setup()
    const job = await images.upscale({ model: seedvr2, image: picture })
    const done = await images.jobs.wait(job.id)
    expect(done).toMatchObject({ kind: "upscale", status: "done" })
    expect(commands().filter((command) => command.cmd === "load" || command.cmd === "upscale")).toMatchObject([
      { cmd: "load", variant: "seedvr2-3b", kind: "upscale" },
      { cmd: "upscale", id: job.id, image: picture, scale: 2, softness: 0, seed: job.input.seed },
    ])
    expect(done.output).toMatchObject({ kind: "upscale", scale: 2, references: [picture], variant: "seedvr2-3b" })
  })
})
