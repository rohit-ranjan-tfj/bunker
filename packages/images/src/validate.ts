// Turns what a caller asks for into exactly what the worker is told, or says what is wrong with it.
//
// Everything is checked before a job is queued, so a mistake costs nothing: no memory is claimed
// and no model is loaded for a job that could never run. What a model can do comes from
// `families.ts`; the size and step limits are Bunker's own, for a Mac with 16 GB.

import { stat } from "node:fs/promises"
import path from "node:path"
import { DEFAULT_SIZE, describe, unsupported } from "./families"
import type { Variant } from "./families"
import { ImagesError } from "./types"
import type { EditInput, GenerateInput, ImageRecord, JobInput, Limits, ModelRef, UpscaleInput } from "./types"

export const LIMITS: Limits = {
  minSide: 256,
  maxSide: 1536,
  maxPixels: 1536 * 1024,
  minSteps: 1,
  maxSteps: 100,
  maxReferencePixels: 1024 * 1024,
}

export const MAX_SEED = 2 ** 32 - 1
const MAX_GUIDANCE = 20
const MAX_SCALE = 4
const DEFAULT_SCALE = 2
/** mflux sizes pictures in steps of 16 pixels and rounds anything else down. */
const STEP = 16

export type Context = {
  readonly limits: Limits
  /** A seed for a job that names none. */
  readonly seed: () => number
  /** Looks a gallery picture up by id. */
  readonly picture: (id: string) => Promise<ImageRecord | undefined>
}

const invalid = (message: string) => new ImagesError("invalid", message)

export async function generateInput(input: GenerateInput, context: Context): Promise<JobInput> {
  const variant = await model(input.model)
  if (!variant.capabilities.textToImage)
    throw new ImagesError(
      "unsupported",
      variant.capabilities.upscale
        ? `${variant.label} only upscales pictures.`
        : `${variant.label} cannot make a picture from text alone. Give it reference pictures to edit.`,
    )
  return {
    ...settings(input, variant, context),
    ...size(input.width ?? DEFAULT_SIZE, input.height ?? DEFAULT_SIZE, context.limits),
    references: [],
  }
}

export async function editInput(input: EditInput, context: Context): Promise<JobInput> {
  const variant = await model(input.model)
  const from = input.from === undefined ? undefined : await source(input.from, context)
  if (input.references !== undefined && !Array.isArray(input.references))
    throw invalid("References must be a list of file paths.")
  const references = [...new Set([...(from ? [from.path] : []), ...(input.references ?? [])])]
  if (references.length === 0) throw invalid("An edit needs at least one reference picture.")
  if (input.strength !== undefined) {
    if (!variant.capabilities.strength)
      throw new ImagesError(
        "unsupported",
        `${variant.label} has no strength setting. It edits from reference pictures and the prompt alone.`,
      )
    if (references.length !== 1) throw invalid("A strength applies to exactly one source picture.")
    if (!(typeof input.strength === "number" && input.strength > 0 && input.strength < 1))
      throw invalid(`Strength must be more than 0 and less than 1, got ${input.strength}.`)
  }
  if (input.strength === undefined && variant.capabilities.references === 0)
    throw new ImagesError(
      "unsupported",
      variant.capabilities.strength
        ? `${variant.label} cannot edit from reference pictures. Give it one source picture and a strength.`
        : `${variant.label} cannot edit pictures.`,
    )
  if (input.strength === undefined && references.length > variant.capabilities.references)
    throw invalid(
      `${variant.label} takes at most ${variant.capabilities.references} reference pictures, got ${references.length}.`,
    )
  await Promise.all(references.map((file) => picture(file, "reference picture")))
  if ((input.width === undefined) !== (input.height === undefined))
    throw invalid("Give both a width and a height, or neither to take the size of the first reference.")
  return {
    ...settings(input, variant, context),
    ...(input.width === undefined || input.height === undefined ? {} : size(input.width, input.height, context.limits)),
    references,
    strength: input.strength,
    from: from?.id,
  }
}

export async function upscaleInput(input: UpscaleInput, context: Context): Promise<JobInput> {
  const variant = await model(input.model).catch((error: unknown) => {
    // Whatever is wrong with the folder, the answer for the caller is the same: there is no upscaler yet.
    const detail = error instanceof Error ? error.message : String(error)
    throw new ImagesError("unavailable", `Upscaling is unavailable until a SeedVR2 model is installed. ${detail}`)
  })
  if (!variant.capabilities.upscale)
    throw new ImagesError(
      "unavailable",
      `Upscaling is unavailable until a SeedVR2 model is installed. ${variant.label} is not an upscaler.`,
    )
  const from = input.from === undefined ? undefined : await source(input.from, context)
  const image = from?.path ?? input.image
  if (image === undefined) throw invalid("Upscaling needs a picture.")
  await picture(image, "picture to upscale")
  const scale = input.scale ?? DEFAULT_SCALE
  if (!(typeof scale === "number" && scale > 1 && scale <= MAX_SCALE))
    throw invalid(`Scale must be more than 1 and at most ${MAX_SCALE}, got ${scale}.`)
  const softness = input.softness ?? 0
  if (!(typeof softness === "number" && softness >= 0 && softness <= 1))
    throw invalid(`Softness must be between 0 and 1, got ${softness}.`)
  return {
    model: { id: input.model.id, path: input.model.path },
    variant: variant.key,
    prompt: "",
    steps: 1,
    seed: seed(input.seed, context),
    references: [image],
    scale,
    softness,
    from: from?.id,
  }
}

/** The model's adapter, or the reason it cannot run. */
async function model(ref: ModelRef): Promise<Variant> {
  if (typeof ref?.id !== "string" || typeof ref.path !== "string") throw invalid("A model is needed.")
  // The worker refuses anything but an absolute folder too: mflux would take "org/name" for a download.
  if (!path.isAbsolute(ref.path)) throw invalid(`The model path must be absolute: ${ref.path}`)
  const folder = await stat(ref.path).catch(() => undefined)
  if (!folder?.isDirectory()) throw new ImagesError("unavailable", `The model is not installed: ${ref.id}`)
  const description = await describe(ref.path)
  const reason = unsupported(description)
  if (reason || !description.variant) throw new ImagesError("unsupported", `${ref.id}: ${reason}`)
  return description.variant
}

/** The parts every picture job shares. */
function settings(input: GenerateInput | EditInput, variant: Variant, context: Context) {
  if (typeof input.prompt !== "string" || !input.prompt.trim()) throw invalid("A prompt is needed.")
  if (input.negativePrompt !== undefined && typeof input.negativePrompt !== "string")
    throw invalid("The negative prompt must be text.")
  const negative = input.negativePrompt?.trim() || undefined
  if (negative && !variant.capabilities.negativePrompt)
    throw new ImagesError("unsupported", `${variant.label} does not take a negative prompt.`)
  if (input.guidance !== undefined && !variant.capabilities.guidance)
    throw new ImagesError("unsupported", `${variant.label} has no guidance setting.`)
  const guidance = input.guidance ?? variant.guidance
  if (guidance !== undefined && !(typeof guidance === "number" && guidance >= 0 && guidance <= MAX_GUIDANCE))
    throw invalid(`Guidance must be between 0 and ${MAX_GUIDANCE}, got ${guidance}.`)
  const steps = input.steps ?? variant.steps
  if (!Number.isInteger(steps) || steps < context.limits.minSteps || steps > context.limits.maxSteps)
    throw invalid(
      `Steps must be a whole number between ${context.limits.minSteps} and ${context.limits.maxSteps}, got ${steps}.`,
    )
  return {
    model: { id: input.model.id, path: input.model.path },
    variant: variant.key,
    prompt: input.prompt,
    negativePrompt: negative,
    steps,
    seed: seed(input.seed, context),
    guidance,
  }
}

function seed(given: number | undefined, context: Context) {
  const value = given ?? context.seed()
  if (!Number.isInteger(value) || value < 0 || value > MAX_SEED)
    throw invalid(`The seed must be a whole number between 0 and ${MAX_SEED}, got ${value}.`)
  return value
}

function size(width: number, height: number, limits: Limits) {
  const wrong = [
    { name: "Width", value: width },
    { name: "Height", value: height },
  ].find(
    (side) =>
      !Number.isInteger(side.value) ||
      side.value % STEP !== 0 ||
      side.value < limits.minSide ||
      side.value > limits.maxSide,
  )
  if (wrong)
    throw invalid(
      `${wrong.name} must be a multiple of ${STEP} between ${limits.minSide} and ${limits.maxSide}, got ${wrong.value}.`,
    )
  if (width * height > limits.maxPixels)
    throw invalid(
      `${width} x ${height} is ${width * height} pixels, more than the limit of ${limits.maxPixels}. Make one side smaller.`,
    )
  return { width, height }
}

async function source(id: string, context: Context) {
  const found = typeof id === "string" ? await context.picture(id) : undefined
  if (!found) throw new ImagesError("missing", `No picture in the gallery has the id ${id}.`)
  return found
}

async function picture(file: string, name: string) {
  if (typeof file !== "string" || !path.isAbsolute(file)) throw invalid(`The ${name} must be an absolute path: ${file}`)
  const found = await stat(file).catch(() => undefined)
  if (!found?.isFile()) throw invalid(`The ${name} does not exist: ${file}`)
}
