// Folder browsing for the Work and Code panes: where an agent is allowed to work is the user's choice,
// made by walking their home folder. Nothing outside the home folder is listed.

import { mkdir, readdir, realpath, stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { FolderListing } from "./api"
import type { Db } from "./db"
import type { Home } from "./home"
import { HttpError, invalid, type createRouter } from "./router"

/** Folders that hold other apps' data or system state; an agent has no business working in them. */
const skipped = new Set(["Library", "Applications", "Public", "node_modules"])

export function createFiles(options: { home: Home; db: Db; router: ReturnType<typeof createRouter>; userHome?: string }) {
  const userHome = options.userHome ?? os.homedir()
  const recent = options.db.setting<string[]>("recent-folders", [])

  /** The real path of `target` when it is the home folder or inside it; otherwise a refusal. */
  async function inside(target: string) {
    const resolved = await realpath(path.resolve(target)).catch(() => undefined)
    if (!resolved) throw new HttpError(404, "That folder does not exist.", "not_found")
    const root = await realpath(userHome)
    if (resolved !== root && !resolved.startsWith(root + path.sep))
      throw new HttpError(403, "Only folders inside your home folder can be used.", "outside_home")
    return resolved
  }

  async function list(target: string): Promise<FolderListing> {
    const folder = await inside(target)
    const entries = await readdir(folder, { withFileTypes: true }).catch((cause: NodeJS.ErrnoException) => {
      // macOS guards Desktop, Documents and Downloads until the user allows the app that runs the server.
      if (cause.code === "EPERM" || cause.code === "EACCES")
        throw new HttpError(
          403,
          "macOS has not given Bunker access to this folder. Allow it in System Settings, Privacy & Security, Files and Folders.",
          "no_access",
        )
      throw cause
    })
    const root = await realpath(userHome)
    return {
      path: folder,
      parent: folder === root ? undefined : path.dirname(folder),
      home: root,
      folders: entries
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && !(folder === root && skipped.has(entry.name)))
        .map((entry) => ({ name: entry.name, path: path.join(folder, entry.name) }))
        .toSorted((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })),
      files: entries.filter((entry) => entry.isFile() && !entry.name.startsWith(".")).length,
    }
  }

  const router = options.router
  router.get("/files/folders", ({ url }) => list(url.searchParams.get("path") || options.home.work))

  router.post("/files/folders", async ({ body }) => {
    const input = await body<{ parent?: string; name?: string }>()
    const name = (input.name ?? "").trim()
    if (!name || name.startsWith(".") || /[/\\:]/.test(name)) invalid("Give the new folder a plain name.")
    const parent = await inside(input.parent ?? options.home.work)
    const created = path.join(parent, name)
    await mkdir(created, { recursive: false }).catch((cause: NodeJS.ErrnoException) => {
      if (cause.code === "EEXIST") throw new HttpError(409, "A folder with that name already exists.", "exists")
      throw cause
    })
    return list(created)
  })

  router.get("/files/recent", async () => {
    const existing = await Promise.all(
      recent.get().map(async (folder) => ((await stat(folder).catch(() => undefined))?.isDirectory() ? [folder] : [])),
    )
    return existing.flat()
  })

  router.post("/files/recent", async ({ body }) => {
    const input = await body<{ path?: string }>()
    if (!input.path) invalid("Give the folder to remember.")
    const folder = await inside(input.path)
    recent.set([folder, ...recent.get().filter((item) => item !== folder)].slice(0, 8))
    return recent.get()
  })

  return { list, inside }
}
