import { describe as group, expect, test } from "bun:test"
import { describe, detectName, models, variants } from "../src"
import { installed, klein, krea, mystery, partial, renamed, seedvr2, sketchbook, turbo } from "./harness"

group("models", () => {
  test("a folder with the layout of a real mflux-community repository", async () => {
    // manifest.json there is one checksum; the family comes from the README's base_model and the folder's name.
    expect(await Bun.file(`${klein.path}/manifest.json`).json()).toEqual({ sha256: expect.any(String) })
    expect(await models([klein])).toEqual([
      {
        ...klein,
        family: "flux3",
        variant: "flux3-image-klein",
        label: "FLUX 3 Image Klein",
        supported: true,
        reason: undefined,
        quant: "q4",
        savedBy: "0.23.0",
        defaults: { steps: 16, guidance: undefined, width: 1024, height: 1024 },
        capabilities: {
          textToImage: true,
          references: 10,
          strength: false,
          negativePrompt: false,
          guidance: false,
          upscale: false,
        },
      },
    ])
  })

  test("recognises a folder by its name, by mflux_model.json and by its README", async () => {
    const found = await models([turbo, sketchbook, renamed])
    expect(found.map((model) => [model.variant, model.family, model.quant, model.supported])).toEqual([
      ["z-image-turbo", "z-image", "q8", true],
      ["flux2-klein-4b", "flux2", "q4", true],
      ["qwen-image-edit", "qwen", "q6", true],
    ])
    expect(found.map((model) => model.defaults)).toEqual([
      { steps: 9, guidance: undefined, width: 1024, height: 1024 },
      { steps: 4, guidance: undefined, width: 1024, height: 1024 },
      { steps: 20, guidance: 2.5, width: 1024, height: 1024 },
    ])
    expect(found.map((model) => model.capabilities)).toEqual([
      { textToImage: true, references: 0, strength: true, negativePrompt: false, guidance: false, upscale: false },
      { textToImage: true, references: 4, strength: true, negativePrompt: false, guidance: false, upscale: false },
      { textToImage: false, references: 3, strength: false, negativePrompt: true, guidance: true, upscale: false },
    ])
  })

  test("lists what cannot be run, with the reason", async () => {
    const found = await models([krea, mystery, partial])
    expect(found.map((model) => [model.label, model.supported, model.reason])).toEqual([
      ["krea-2", false, "mflux knows this model as krea-2, but Bunker cannot run it yet."],
      ["mystery", false, "mflux does not know a model by this folder's name."],
      [
        "FLUX 3 Image Klein Base",
        false,
        "The folder has no transformer folder, so it was not saved by mflux or is not complete.",
      ],
    ])
    expect(found[0].defaults.steps).toBe(8)
    expect(found[2]).toMatchObject({ variant: "flux3-image-klein-base", defaults: { steps: 50, guidance: 3.5 } })
  })

  test("of the folders that are not in mflux's format, lists only an upscaler", async () => {
    const chat = installed("mlx", "mlx-community/some-chat-model-4bit")
    const found = await models([chat, seedvr2, { ...klein, format: "other" }])
    expect(found.map((model) => model.id)).toEqual([seedvr2.id])
    expect(found[0]).toMatchObject({
      family: "seedvr2",
      variant: "seedvr2-3b",
      supported: true,
      capabilities: { textToImage: false, references: 0, upscale: true },
    })
  })

  test("reads a folder's name the way mflux does", () => {
    expect(detectName("flux-3-image-klein-mflux-q4")).toBe("flux3-image-klein")
    expect(detectName("flux-3-image-klein-base-mflux-bf16")).toBe("flux3-image-klein-base")
    expect(detectName("FLUX.2-klein-9B-mflux-q8-lora01")).toBe("flux2-klein-9b")
    expect(detectName("z-image-base-mflux-q6")).toBe("z-image")
    expect(detectName("qwen-image-edit-2511-mflux-q4")).toBe("qwen-image-edit-2511")
    // Not a saved-model name: the longest alias in it wins, so "base" is not lost to the shorter "flux3".
    expect(detectName("my-flux3-klein-base-experiment")).toBe("flux3-image-klein-base")
    expect(detectName("holiday-photos")).toBeUndefined()
  })

  test("a folder that cannot be read is just not recognised", async () => {
    expect(await describe("/nonexistent/bunker/holiday-photos")).toEqual({
      key: undefined,
      variant: undefined,
      quant: undefined,
      savedBy: undefined,
      complete: false,
    })
  })

  test("every adapter belongs to a model mflux lists, with a step count", () => {
    expect(variants.map((variant) => variant.key)).toEqual([
      "flux3-image-klein",
      "flux3-image-klein-base",
      "flux2-klein-4b",
      "flux2-klein-9b",
      "flux2-klein-9b-kv",
      "flux2-klein-base-4b",
      "flux2-klein-base-9b",
      "z-image-turbo",
      "z-image",
      "qwen-image",
      "qwen-image-edit",
      "qwen-image-edit-2511",
      "seedvr2-3b",
      "seedvr2-7b",
    ])
    expect(variants.every((variant) => variant.steps >= 1)).toBe(true)
    expect(variants.filter((variant) => variant.capabilities.guidance).every((variant) => variant.guidance)).toBe(true)
  })
})
