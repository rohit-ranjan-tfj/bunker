// Which mflux model a folder holds, and what that model can do.
//
// mflux reads no description from a model folder: the caller names the model, or the folder's
// name does. (The `manifest.json` of an mflux-community repository holds one checksum and nothing
// else.) So a folder is recognised from, in this order:
//   1. `mflux_model.json`, which newer `mflux-save` versions write: `base_model` or `model_name`
//   2. the `base_model:` line in the front matter of the repository's README.md
//   3. the folder's name, by mflux's own rule: the name mflux saves under, else the longest alias in it
// The table of models is `worker/families.json`, shared with the worker and compared with the
// installed mflux by `worker/check.py`.

import { stat } from "node:fs/promises"
import path from "node:path"
import table from "../worker/families.json"
import type { Capabilities, Family, ImageModel, InstalledModel } from "./types"

/** A model the worker has an adapter for. */
export type Variant = {
  /** The name mflux knows it by. */
  readonly key: string
  readonly family: Family
  readonly label: string
  readonly steps: number
  /** The default, for models that have a guidance setting. */
  readonly guidance?: number
  readonly capabilities: Capabilities
}

export type Description = {
  /** The name mflux knows the model by, when the folder could be recognised. */
  readonly key?: string
  /** Present when the worker can run it. */
  readonly variant?: Variant
  readonly quant?: string
  readonly savedBy?: string
  /** The folder has the `transformer` folder every model saved by mflux has. */
  readonly complete: boolean
}

type Known = { readonly key: string; readonly repo: string; readonly stem: string | null; readonly aliases: string[] }

const FAMILIES: readonly Family[] = ["flux3", "flux2", "z-image", "qwen", "seedvr2"]
const REGISTRY: readonly Known[] = table.registry
/** mflux's default step count for each model that has one. */
const STEPS = new Map(
  table.registry.flatMap((known): [string, number][] => (known.steps ? [[known.key, known.steps]] : [])),
)
/** What `mflux-save` puts after a model's name: "-mflux-q4", "-mflux-bf16", "-mflux-q8-lora01". */
const SAVED = /-mflux-(?:q\d+|bf16|fp8)(?:-lora\d+)?$/
export const DEFAULT_SIZE = 1024

export const variants: readonly Variant[] = table.models.flatMap((model) => {
  const family = FAMILIES.find((name) => name === model.family)
  if (!family) return []
  return [
    {
      key: model.key,
      family,
      label: model.label,
      steps: STEPS.get(model.key) ?? 1,
      guidance: model.guidance ?? undefined,
      capabilities: {
        textToImage: model.generate,
        references: model.references,
        strength: model.strength,
        negativePrompt: model.negative,
        guidance: model.guidance !== null,
        upscale: model.upscale,
      },
    },
  ]
})

const NOTHING: Capabilities = {
  textToImage: false,
  references: 0,
  strength: false,
  negativePrompt: false,
  guidance: false,
  upscale: false,
}

/** The mflux name of a model folder, from its name alone. */
export function detectName(name: string) {
  const lowered = name.toLowerCase()
  const stem = lowered.replace(SAVED, "")
  const saved = REGISTRY.find((known) => known.stem?.toLowerCase() === stem)
  if (saved) return saved.key
  return REGISTRY.flatMap((known) =>
    known.aliases.filter((alias) => lowered.includes(alias.toLowerCase())).map((alias) => ({ key: known.key, alias })),
  ).reduce<{ key: string; alias: string } | undefined>(
    (best, match) => (best && best.alias.length >= match.alias.length ? best : match),
    undefined,
  )?.key
}

/** Reads what a model folder says about itself. Never fails: an unreadable folder is just not recognised. */
export async function describe(folder: string): Promise<Description> {
  const [recorded, readme, index, transformer] = await Promise.all([
    json(path.join(folder, "mflux_model.json")),
    Bun.file(path.join(folder, "README.md"))
      .text()
      .catch(() => ""),
    json(path.join(folder, "transformer", "model.safetensors.index.json")),
    stat(path.join(folder, "transformer")).catch(() => undefined),
  ])
  const named = detectName(path.basename(folder))
  const key =
    [text(recorded.base_model), text(recorded.model_name)].find((name) =>
      REGISTRY.some((known) => known.key === name),
    ) ??
    fromReadme(readme, named) ??
    named
  const metadata = record(index.metadata)
  const level = text(metadata.quantization_level)
  return {
    key,
    variant: variants.find((variant) => variant.key === key),
    quant: level && /^\d+$/.test(level) ? `q${level}` : undefined,
    savedBy: text(metadata.mflux_version) ?? text(recorded.mflux_version),
    complete: transformer?.isDirectory() ?? false,
  }
}

/**
 * What the image engine can do with each installed model. Folders in mflux's format are listed whether or not
 * they can be run; of the others, only an upscaler the worker knows.
 */
export async function models(installed: readonly InstalledModel[]): Promise<ImageModel[]> {
  const described = await Promise.all(
    installed.map(async (model) => ({ model, description: await describe(model.path) })),
  )
  return described
    .filter((item) => item.model.format === "mflux" || item.description.variant?.capabilities.upscale)
    .map(({ model, description }) => {
      const variant = description.variant
      const reason = unsupported(description)
      return {
        id: model.id,
        path: model.path,
        repo: model.repo,
        format: model.format,
        bytes: model.bytes,
        family: variant?.family,
        variant: description.key,
        label: variant?.label ?? description.key ?? path.basename(model.path),
        supported: !reason,
        reason,
        quant: description.quant,
        savedBy: description.savedBy,
        defaults: {
          steps: STEPS.get(description.key ?? "") ?? 1,
          guidance: variant?.guidance,
          width: DEFAULT_SIZE,
          height: DEFAULT_SIZE,
        },
        capabilities: variant?.capabilities ?? NOTHING,
      }
    })
}

/** Why a folder cannot be run, or nothing when it can. */
export function unsupported(description: Description) {
  if (!description.key) return "mflux does not know a model by this folder's name."
  if (!description.variant) return `mflux knows this model as ${description.key}, but Bunker cannot run it yet.`
  if (!description.complete && description.variant.family !== "seedvr2")
    return "The folder has no transformer folder, so it was not saved by mflux or is not complete."
  return undefined
}

function fromReadme(readme: string, named: string | undefined) {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readme)?.[1]
  const base = front && /^base_model:[ \t]*(?:\r?\n[ \t]*-[ \t]*)?["']?([^\s"']+)/m.exec(front)?.[1]?.toLowerCase()
  if (!base) return undefined
  // Several models can come from one repository: its ControlNet variants, the two SeedVR2 sizes. The folder's
  // name breaks the tie, then the one model among them that mflux saves under a name of its own.
  const matches = REGISTRY.filter((known) => known.repo.toLowerCase() === base)
  const saved = matches.filter((known) => known.stem)
  return (
    matches.find((known) => known.key === named) ??
    (saved.length === 1 ? saved[0] : undefined) ??
    (matches.length === 1 ? matches[0] : undefined)
  )?.key
}

async function json(file: string) {
  return record(
    await Bun.file(file)
      .json()
      .catch(() => undefined),
  )
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {}
}

function text(value: unknown) {
  return typeof value === "string" && value ? value : undefined
}
