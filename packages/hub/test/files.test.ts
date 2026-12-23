import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createDb } from "../src/db"
import { createFiles } from "../src/files"
import { resolveHome } from "../src/home"
import { createRouter } from "../src/router"

const cleanup: string[] = []

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

/** A pretend home folder with a project in it, a secret outside it, and a link that tries to reach the secret. */
async function prepare() {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "bunker-files-")))
  cleanup.push(dir)
  const userHome = path.join(dir, "home")
  const project = path.join(userHome, "project")
  await Bun.write(path.join(project, "notes.md"), "# Notes\nhello")
  await Bun.write(path.join(project, "src/main.ts"), "export const answer = 42\n")
  await Bun.write(path.join(project, "logo.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]))
  await Bun.write(path.join(project, "blob.bin"), new Uint8Array([1, 0, 2, 0, 3]))
  await Bun.write(path.join(project, ".git/HEAD"), "ref: refs/heads/main")
  await Bun.write(path.join(dir, "outside/secret.txt"), "do not read")
  await symlink(path.join(dir, "outside"), path.join(project, "escape"))
  const home = resolveHome(path.join(userHome, "Bunker"))
  await mkdir(home.db, { recursive: true })
  const router = createRouter("")
  createFiles({ home, db: createDb(home.db), router, userHome })
  const get = (route: string, target: string) =>
    router.fetch(new Request(`http://bunker.test${route}?${new URLSearchParams({ path: target })}`))
  return { dir, project, get }
}

describe("files", () => {
  test("lists a folder with folders first and no version-control internals", async () => {
    const context = await prepare()
    const response = await context.get("/files/tree", context.project)
    const entries = (await response.json()) as { name: string; kind: string }[]
    expect(entries.map((entry) => `${entry.kind}:${entry.name}`)).toEqual([
      "folder:escape",
      "folder:src",
      "file:blob.bin",
      "file:logo.png",
      "file:notes.md",
    ])
  })

  test("reads text, and describes pictures and binary files without their bytes", async () => {
    const context = await prepare()
    const text = await (await context.get("/files/read", path.join(context.project, "notes.md"))).json()
    expect(text).toMatchObject({ kind: "text", text: "# Notes\nhello" })
    const picture = await (await context.get("/files/read", path.join(context.project, "logo.png"))).json()
    expect(picture).toMatchObject({ kind: "image", mime: "image/png" })
    expect(picture).not.toHaveProperty("text")
    const binary = await (await context.get("/files/read", path.join(context.project, "blob.bin"))).json()
    expect(binary).toMatchObject({ kind: "binary" })
  })

  test("refuses paths outside the home folder", async () => {
    const context = await prepare()
    const secret = path.join(context.dir, "outside/secret.txt")
    expect((await context.get("/files/read", secret)).status).toBe(403)
    expect((await context.get("/files/tree", path.join(context.dir, "outside"))).status).toBe(403)
    expect((await context.get("/files/raw", secret)).status).toBe(403)
  })

  test("refuses a link inside the home folder that points outside it", async () => {
    const context = await prepare()
    expect((await context.get("/files/read", path.join(context.project, "escape/secret.txt"))).status).toBe(403)
    expect((await context.get("/files/tree", path.join(context.project, "escape"))).status).toBe(403)
  })

  test("serves raw bytes only for pictures and PDFs, and never as a page", async () => {
    const context = await prepare()
    const picture = await context.get("/files/raw", path.join(context.project, "logo.png"))
    expect(picture.status).toBe(200)
    expect(picture.headers.get("content-type")).toBe("image/png")
    expect(picture.headers.get("content-security-policy")).toContain("sandbox")
    expect(picture.headers.get("x-content-type-options")).toBe("nosniff")
    expect((await context.get("/files/raw", path.join(context.project, "notes.md"))).status).toBe(415)
  })

  test("a missing path is reported as missing", async () => {
    const context = await prepare()
    expect((await context.get("/files/read", path.join(context.project, "nope.txt"))).status).toBe(404)
  })
})
