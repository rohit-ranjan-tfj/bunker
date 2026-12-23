// Folder browsing for the Work and Code panes: where an agent is allowed to work is the user's choice,
// made by walking their home folder. Nothing outside the home folder is listed.

import { mkdir, readdir, realpath, stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { FileContent, FileEntry, FolderListing } from "./api"
import type { Db } from "./db"
import type { Home } from "./home"
import { HttpError, invalid, type createRouter } from "./router"

/** Folders that hold other apps' data or system state; an agent has no business working in them. */
const skipped = new Set(["Library", "Applications", "Public", "node_modules"])

export function createFiles(options: {
  home: Home
  db: Db
  router: ReturnType<typeof createRouter>
  userHome?: string
}) {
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
        .filter(
          (entry) =>
            entry.isDirectory() && !entry.name.startsWith(".") && !(folder === root && skipped.has(entry.name)),
        )
        .map((entry) => ({ name: entry.name, path: path.join(folder, entry.name) }))
        .toSorted((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })),
      files: entries.filter((entry) => entry.isFile() && !entry.name.startsWith(".")).length,
    }
  }

  /** Everything directly inside one folder, folders first. Version-control internals are left out. */
  async function tree(target: string): Promise<FileEntry[]> {
    const folder = await inside(target)
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => [])
    const listed = await Promise.all(
      entries
        .filter((entry) => entry.name !== ".git" && entry.name !== ".DS_Store")
        .map(async (entry): Promise<FileEntry[]> => {
          const full = path.join(folder, entry.name)
          const info = await stat(full).catch(() => undefined)
          if (!info) return []
          return [
            {
              name: entry.name,
              path: full,
              kind: info.isDirectory() ? "folder" : "file",
              bytes: info.isDirectory() ? 0 : info.size,
              modified: Math.round(info.mtimeMs),
            },
          ]
        }),
    )
    return listed
      .flat()
      .toSorted((a, b) =>
        a.kind === b.kind ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.kind === "folder" ? -1 : 1,
      )
  }

  const images: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".avif": "image/avif",
  }
  const textLimit = 1024 * 1024

  async function read(target: string): Promise<FileContent> {
    const file = await inside(target)
    const info = await stat(file)
    if (!info.isFile()) throw new HttpError(400, "That is not a file.", "not_file")
    const base = { path: file, bytes: info.size, modified: Math.round(info.mtimeMs) }
    const mime = images[path.extname(file).toLowerCase()]
    if (mime) return { ...base, kind: "image", mime }
    if (path.extname(file).toLowerCase() === ".pdf") return { ...base, kind: "pdf", mime: "application/pdf" }
    if (info.size > textLimit) return { ...base, kind: "too-large" }
    const bytes = new Uint8Array(await Bun.file(file).arrayBuffer())
    // A zero byte in the first few kilobytes is the usual sign of a binary file.
    if (bytes.subarray(0, 8192).includes(0)) return { ...base, kind: "binary" }
    return { ...base, kind: "text", text: new TextDecoder().decode(bytes) }
  }

  const router = options.router
  router.get("/files/tree", ({ url }) => tree(url.searchParams.get("path") || options.home.work))
  router.get("/files/read", ({ url }) => read(url.searchParams.get("path") ?? ""))
  router.get("/files/raw", async ({ url }) => {
    const file = await inside(url.searchParams.get("path") ?? "")
    const mime =
      images[path.extname(file).toLowerCase()] ?? (file.toLowerCase().endsWith(".pdf") ? "application/pdf" : undefined)
    // Only formats a browser shows as a picture or document; nothing here is ever run as a page.
    if (!mime) throw new HttpError(415, "Only images and PDFs can be shown this way.", "unsupported")
    return new Response(Bun.file(file), {
      headers: {
        "content-type": mime,
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      },
    })
  })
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

  return { list, tree, read, inside, recent: () => recent.get() }
}
