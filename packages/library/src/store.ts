// What is installed, read straight from the model folder.
//
// Layout under `root`:
//   mlx/<org>/<name>/...       one MLX model per folder
//   image/<org>/<name>/...     one mflux model per folder
//   other/<org>/<name>/...     anything else, one per folder
//   gguf/<org>/<name>/*.gguf   one model per GGUF file or split set, vision projectors beside them
//
// There is no index to fall out of step with the disk: models copied in by hand are listed too.

import { readdir, realpath, rm, rmdir, stat } from "node:fs/promises"
import path from "node:path"
import { PARTIAL, volume } from "./disk"
import { ggufSets, repoQuant } from "./variants"
import type { Format } from "./variants"

export type Installed = {
  /** "<format>/<org>/<name>" for a model folder, "gguf/<org>/<name>/<file>" for a GGUF model. */
  readonly id: string
  readonly repo: string
  readonly format: Format
  /** Absolute folder (mlx, mflux, other), or the absolute .gguf file: the first part of a split set. */
  readonly path: string
  readonly quant?: string
  readonly bytes: number
  readonly modified: number
  /** Absolute paths of the vision projectors that sit beside a GGUF model. */
  readonly companions: readonly string[]
}

export type Store = ReturnType<typeof createStore>

/** `outside`: the id points out of the model folder. `missing`: nothing is installed under it. */
export class StoreError extends Error {
  readonly reason: "invalid" | "outside" | "missing"

  constructor(reason: StoreError["reason"], message: string) {
    super(message)
    this.name = "StoreError"
    this.reason = reason
  }
}

type Found = { readonly path: string; readonly size: number; readonly modified: number }
/** One "<org>/<name>" folder and the finished files in it, with paths relative to the folder. */
type Repo = { readonly repo: string; readonly folder: string; readonly files: readonly Found[] }

const FOLDERS: Record<Format, string> = { mlx: "mlx", gguf: "gguf", mflux: "image", other: "other" }
const FORMATS: readonly Format[] = ["mlx", "gguf", "mflux", "other"]
const WEIGHTS = /\.(?:safetensors|gguf|npz|bin|pt|pth|ckpt|onnx)$/i

export function createStore(options: { root: string; freeBytes?: (path: string) => Promise<number> }) {
  const root = path.resolve(options.root)

  /** Every file under `folder`, with paths relative to it. */
  const scan = async (folder: string): Promise<Found[]> => {
    const names = await readdir(folder, { recursive: true }).catch((): string[] => [])
    const found = await Promise.all(
      names.map(async (name) => {
        const stats = await stat(path.join(folder, name)).catch(() => undefined)
        return stats?.isFile()
          ? [{ path: name.split(path.sep).join("/"), size: stats.size, modified: Math.round(stats.mtimeMs) }]
          : []
      }),
    )
    return found.flat()
  }

  const repos = async (kind: Format): Promise<Repo[]> => {
    const files = (await scan(path.join(root, FOLDERS[kind]))).filter(
      (file) => !PARTIAL.test(file.path) && file.path.split("/").length > 2,
    )
    return [...Map.groupBy(files, (file) => file.path.split("/").slice(0, 2).join("/"))].map(([repo, found]) => ({
      repo,
      folder: path.join(root, FOLDERS[kind], repo),
      files: found.map((file) => ({ ...file, path: file.path.slice(repo.length + 1) })),
    }))
  }

  const installed = async (kind: Format): Promise<Installed[]> =>
    (await repos(kind)).flatMap((entry) => (kind === "gguf" ? ggufModels(entry) : folderModel(kind, entry)))

  /** Removes `folder` if it is empty, then its parents likewise, stopping short of `root`. */
  // Download tools leave bookkeeping behind (`.cache`, `.DS_Store`); a folder holding nothing else is empty.
  const leftovers = new Set([".cache", ".DS_Store"])
  const prune = async (folder: string): Promise<void> => {
    if (!folder.startsWith(root + path.sep)) return
    const entries = await readdir(folder).catch(() => undefined)
    if (!entries) return
    if (entries.some((name) => !leftovers.has(name))) return
    await Promise.all(entries.map((name) => rm(path.join(folder, name), { recursive: true, force: true })))
    const removed = await rmdir(folder).then(
      () => true,
      () => false,
    )
    if (removed) return prune(path.dirname(folder))
  }

  /** The absolute path an id stands for, after checking that it really is a model inside `root`. */
  const locate = async (id: string) => {
    const kind = FORMATS.find((format) => id.startsWith(`${format}/`))
    if (!kind) throw new StoreError("invalid", `Not an installed model id: ${id}`)
    const base = path.join(root, FOLDERS[kind])
    const segments = id.slice(kind.length + 1).split("/")
    const target = path.resolve(base, ...segments)
    if (!target.startsWith(base + path.sep))
      throw new StoreError("outside", `Refusing to remove a path outside the model folder: ${id}`)
    // An id that resolves to anything but itself ("mlx/org/name/..") could name a whole org or format folder.
    if (
      path.relative(base, target) !== segments.join(path.sep) ||
      (kind === "gguf" ? segments.length < 3 || !/\.gguf$/i.test(target) : segments.length !== 2)
    )
      throw new StoreError("invalid", `Not an installed model id: ${id}`)
    const real = await realpath(target).catch(() => undefined)
    if (real === undefined) throw new StoreError("missing", `Not installed: ${id}`)
    // The textual check above cannot see a symlink that leads out of the model folder.
    if (!real.startsWith((await realpath(root)) + path.sep))
      throw new StoreError("outside", `Refusing to remove a path outside the model folder: ${id}`)
    return { kind, target, repo: path.join(base, segments[0], segments[1]) }
  }

  return {
    async list(): Promise<Installed[]> {
      return (await Promise.all(FORMATS.map(installed))).flat().toSorted((a, b) => a.id.localeCompare(b.id))
    },

    /**
     * Deletes a model folder, or one GGUF model (every part of a split set). The vision projectors in a
     * GGUF folder go only with the last model in it, since any of the others may still use them.
     */
    async remove(id: string): Promise<{ freedBytes: number }> {
      const found = await locate(id)
      if (found.kind !== "gguf") {
        const freedBytes = total(await scan(found.target))
        await rm(found.target, { recursive: true, force: true })
        await prune(path.dirname(found.target))
        return { freedBytes }
      }
      const grouped = ggufSets((await scan(found.repo)).filter((file) => !PARTIAL.test(file.path)))
      const set = grouped.sets.find((candidate) =>
        candidate.files.some((file) => path.join(found.repo, file.path) === found.target),
      )
      if (!set) throw new StoreError("missing", `Not installed: ${id}`)
      const doomed = [...set.files, ...(grouped.sets.length === 1 ? grouped.companions : [])]
      await Promise.all(doomed.map((file) => rm(path.join(found.repo, file.path), { force: true })))
      await Promise.all([...new Set(doomed.map((file) => path.dirname(path.join(found.repo, file.path))))].map(prune))
      return { freedBytes: total(doomed) }
    },

    /** `modelsBytes` counts everything under `root`, unfinished downloads included. */
    async usage(): Promise<{ modelsBytes: number; freeBytes: number; totalBytes: number }> {
      const disk = await volume(root)
      return {
        modelsBytes: total(await scan(root)),
        freeBytes: options.freeBytes ? await options.freeBytes(root) : disk.freeBytes,
        totalBytes: disk.totalBytes,
      }
    },

    /** The folder a download of this repository belongs in. */
    dest(input: { repo: string; format: Format }) {
      const segments = input.repo.split("/")
      if (segments.length !== 2 || segments.some((segment) => !/^[\w.-]+$/.test(segment) || /^\.+$/.test(segment)))
        throw new StoreError("invalid", `Not a repository id: ${input.repo}`)
      return path.join(root, FOLDERS[input.format], ...segments)
    },
  }
}

function folderModel(kind: Format, entry: Repo): Installed[] {
  // A folder without a finished weight file is a download that has not completed.
  if (!entry.files.some((file) => WEIGHTS.test(file.path))) return []
  return [
    {
      id: `${kind}/${entry.repo}`,
      repo: entry.repo,
      format: kind,
      path: entry.folder,
      quant: repoQuant(entry.repo)?.quant,
      bytes: total(entry.files),
      modified: Math.max(...entry.files.map((file) => file.modified)),
      companions: [],
    },
  ]
}

function ggufModels(entry: Repo): Installed[] {
  const grouped = ggufSets(entry.files)
  return grouped.sets.map((set) => ({
    id: `gguf/${entry.repo}/${set.files[0].path}`,
    repo: entry.repo,
    format: "gguf",
    path: path.join(entry.folder, set.files[0].path),
    quant: set.quant,
    bytes: total(set.files),
    modified: Math.max(...set.files.map((file) => file.modified)),
    companions: grouped.companions.map((file) => path.join(entry.folder, file.path)),
  }))
}

function total(files: readonly { readonly size: number }[]) {
  return files.reduce((sum, file) => sum + file.size, 0)
}
