// A plain scan of the models folder. Stands in for the library's store until that package is wired in; the
// hub only needs the list of installs from it.

import { readdir, stat } from "node:fs/promises"
import path from "node:path"
import type { ModelFormat } from "./api"
import type { InstalledModel } from "./models"

const folders: Record<string, ModelFormat> = { mlx: "mlx", gguf: "gguf", image: "mflux", other: "other" }

async function entries(folder: string) {
  return readdir(folder, { withFileTypes: true }).catch(() => [])
}

/** True while a download into this folder is unfinished, by Bunker's downloader or the Hugging Face CLI. */
async function downloading(folder: string) {
  const items = await readdir(folder, { withFileTypes: true, recursive: true }).catch(() => [])
  return items.some((item) => item.isFile() && /\.(part|part\.json|incomplete)$/.test(item.name))
}

async function sizeOf(folder: string): Promise<{ bytes: number; modified: number }> {
  const items = await readdir(folder, { withFileTypes: true, recursive: true }).catch(() => [])
  const stats = await Promise.all(
    items
      .filter((item) => item.isFile() && !item.name.endsWith(".part") && !item.name.endsWith(".part.json"))
      .map((item) => stat(path.join(item.parentPath, item.name)).catch(() => undefined)),
  )
  return stats.reduce(
    (total, item) => ({ bytes: total.bytes + (item?.size ?? 0), modified: Math.max(total.modified, item?.mtimeMs ?? 0) }),
    { bytes: 0, modified: 0 },
  )
}

export async function scanInstalled(root: string): Promise<InstalledModel[]> {
  const found = await Promise.all(
    Object.entries(folders).map(async ([folder, format]) => {
      const orgs = (await entries(path.join(root, folder))).filter((item) => item.isDirectory() && !item.name.startsWith("."))
      const repos = await Promise.all(
        orgs.map(async (org) =>
          (await entries(path.join(root, folder, org.name)))
            .filter((item) => item.isDirectory() && !item.name.startsWith("."))
            .map((item) => ({ repo: `${org.name}/${item.name}`, dir: path.join(root, folder, org.name, item.name) })),
        ),
      )
      const installs = await Promise.all(
        repos.flat().map(async ({ repo, dir }): Promise<InstalledModel[]> => {
          const files = (await entries(dir)).filter((item) => item.isFile())
          if (await downloading(dir)) return []
          if (format !== "gguf") {
            const complete = files.some((item) => /\.(safetensors|npz|bin)$/.test(item.name))
            if (!complete) return []
            const size = await sizeOf(dir)
            const quant = /(\d+bit|q\d+|bf16|fp16)/i.exec(repo)?.[1]
            return [{ id: `${folder}/${repo}`, repo, format, path: dir, quant, companions: [], ...size }]
          }
          const ggufs = files.filter((item) => item.name.toLowerCase().endsWith(".gguf"))
          const companions = ggufs.filter((item) => /mmproj/i.test(item.name)).map((item) => path.join(dir, item.name))
          return Promise.all(
            ggufs
              .filter((item) => !/mmproj/i.test(item.name))
              .map(async (item) => {
                const file = path.join(dir, item.name)
                const info = await stat(file)
                const quant = /((?:UD-)?I?Q\d+(?:_[A-Z0-9]+)*|BF16|F16|F32)/i.exec(item.name)?.[1]
                return { id: `gguf/${repo}/${item.name}`, repo, format, path: file, quant, bytes: info.size, modified: info.mtimeMs, companions }
              }),
          )
        }),
      )
      return installs.flat()
    }),
  )
  return found.flat()
}
