// The gallery: a folder of pictures.
//
// Every picture is `<id>.png` with `<id>.json` beside it, which records how it was made. There is
// no index: the list is read from the sidecars each time, so pictures deleted or copied in by
// hand are never out of step with it. A PNG without a sidecar is not listed, and neither is a
// sidecar whose PNG is gone.

import { mkdir, readdir, rename, rm, stat } from "node:fs/promises"
import path from "node:path"
import { ImagesError } from "./types"
import type { ImageRecord, JobKind } from "./types"

export type Gallery = ReturnType<typeof createGallery>

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/
const KINDS: readonly JobKind[] = ["generate", "edit", "upscale"]

export function createGallery(options: {
  /** The folder the pictures live in. Created when the first one is saved. */
  readonly dir: string
  readonly onChange?: (action: "added" | "removed", id: string) => void
}) {
  const dir = path.resolve(options.dir)
  const png = (id: string) => path.join(dir, `${id}.png`)
  const sidecar = (id: string) => path.join(dir, `${id}.json`)

  const read = async (id: string): Promise<ImageRecord | undefined> => {
    if (!ID.test(id)) return undefined
    const [saved, picture] = await Promise.all([
      Bun.file(sidecar(id))
        .json()
        .catch(() => undefined),
      stat(png(id)).catch(() => undefined),
    ])
    if (!picture?.isFile()) return undefined
    return parse(id, png(id), saved)
  }

  return {
    dir,
    /** Where the picture with this id is, or will be, stored. */
    file(id: string) {
      if (!ID.test(id)) throw new ImagesError("invalid", `Not a picture id: ${id}`)
      return png(id)
    },
    /** Every picture, newest first. */
    async list() {
      const names = await readdir(dir).catch((): string[] => [])
      const records = await Promise.all(
        names.filter((name) => name.endsWith(".json")).map((name) => read(name.slice(0, -".json".length))),
      )
      return records
        .filter((record) => record !== undefined)
        .toSorted((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1))
    },
    get: read,
    /** Records a picture the worker has written to `file(record.id)`. */
    async add(record: ImageRecord) {
      await mkdir(dir, { recursive: true })
      const partial = `${sidecar(record.id)}.part`
      // The path is left out: it follows from where the folder is, and the folder may be moved.
      await Bun.write(partial, `${JSON.stringify({ version: 1, ...record, path: undefined }, null, 2)}\n`)
      await rename(partial, sidecar(record.id))
      options.onChange?.("added", record.id)
    },
    /** Deletes the picture and its sidecar. False when there was nothing to delete. */
    async remove(id: string) {
      if (!ID.test(id)) return false
      const found = await Promise.all([stat(png(id)), stat(sidecar(id))].map((file) => file.catch(() => undefined)))
      if (!found.some(Boolean)) return false
      await Promise.all([png(id), sidecar(id), `${png(id)}.part`].map((file) => rm(file, { force: true })))
      options.onChange?.("removed", id)
      return true
    },
  }
}

/** A sidecar as a record, or nothing when it is not one this version wrote. */
function parse(id: string, file: string, saved: unknown): ImageRecord | undefined {
  if (typeof saved !== "object" || saved === null) return undefined
  const fields: Record<string, unknown> = Object.fromEntries(Object.entries(saved))
  const kind = KINDS.find((name) => name === fields.kind)
  const number = (name: string) => {
    const value = fields[name]
    return typeof value === "number" && Number.isFinite(value) ? value : undefined
  }
  const string = (name: string) => {
    const value = fields[name]
    return typeof value === "string" ? value : undefined
  }
  const [width, height, created] = [number("width"), number("height"), number("created")]
  if (!kind || !width || !height || created === undefined) return undefined
  return {
    id,
    path: file,
    kind,
    prompt: string("prompt") ?? "",
    negativePrompt: string("negativePrompt"),
    model: string("model") ?? "",
    variant: string("variant") ?? "",
    seed: number("seed") ?? 0,
    steps: number("steps") ?? 0,
    guidance: number("guidance"),
    width,
    height,
    references: Array.isArray(fields.references)
      ? fields.references.filter((item): item is string => typeof item === "string")
      : [],
    strength: number("strength"),
    scale: number("scale"),
    seconds: number("seconds") ?? 0,
    created,
    from: string("from"),
  }
}
