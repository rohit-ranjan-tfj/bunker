import { Database } from "bun:sqlite"
import { afterEach, describe, expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { BackupInfo } from "../src/api"
import { BackupError, createBackups, openBackup, restoreBackup, writeBackup } from "../src/backup"
import { createDb } from "../src/db"
import { resolveHome } from "../src/home"
import { createRouter } from "../src/router"

// Made up for these tests.
const PASSPHRASE = "plum-harbour-71-violet"

describe("backups", () => {
  const cleanup: (() => Promise<unknown>)[] = []
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((stop) => stop()))
  })

  async function folder(name: string) {
    const dir = await mkdtemp(path.join(os.tmpdir(), `bunker-backup-${name}-`))
    cleanup.push(() => rm(dir, { recursive: true, force: true }))
    return dir
  }

  /** A home with a little of everything a real one has. */
  async function filled() {
    const home = resolveHome(await folder("home"))
    const db = createDb(home.db)
    db.setting("privacy", {}).set({ offline: true })
    db.records<{ text: string }>("memories").put("m1", { text: "Prefers metric units" })
    const sessions = path.join(home.root, "state", "data", "opencode")
    await mkdir(path.join(sessions, "blobs"), { recursive: true })
    await mkdir(path.join(sessions, "log"), { recursive: true })
    const server = new Database(path.join(sessions, "opencode-local.db"), { create: true })
    server.exec("pragma journal_mode = wal; create table session (id text, title text)")
    server.query("insert into session values (?, ?)").run("ses_1", "Boiler pressure")
    await writeFile(path.join(sessions, "blobs", "abc"), "an attachment")
    await writeFile(path.join(sessions, "log", "server.log"), "noise")
    await mkdir(path.join(home.files, "work", "trip"), { recursive: true })
    await writeFile(path.join(home.files, "work", "trip", "notes.md"), "# Lisbon\n")
    // Larger than one piece, so the file has several.
    const picture = randomBytes(2_600_000)
    await mkdir(path.join(home.files, "images"), { recursive: true })
    await writeFile(path.join(home.files, "images", "kite.png"), picture)
    await writeFile(path.join(home.files, "work", "Bunker 2026-01-01 0900.bunkerbackup"), "an earlier backup")
    await writeFile(path.join(home.state, "dev-password"), "never-in-a-backup")
    await writeFile(path.join(home.root, "models", "weights.bin"), "big")
    return { home, db, server, picture }
  }

  test("a backup holds conversations, settings and files, and nothing that should stay behind", async () => {
    const { home, db, server, picture } = await filled()
    // The databases stay open and in use while the backup is made.
    const made = await writeBackup({
      home,
      folder: await folder("out"),
      passphrase: PASSPHRASE,
      version: "0.1.0",
      now: new Date(2026, 11, 24, 3, 5).getTime(),
    })
    server.close()
    db.close()
    expect(path.basename(made.path)).toBe("Bunker 2026-12-24 0305.bunkerbackup")
    const raw = await readFile(made.path)
    expect(raw.subarray(0, 11).toString()).toBe("BUNKERBAK1\n")
    // Nothing readable in the file.
    expect(raw.includes(Buffer.from("Lisbon"))).toBe(false)
    expect(raw.includes(Buffer.from("Boiler pressure"))).toBe(false)

    const into = await folder("open")
    const manifest = await openBackup({ file: made.path, passphrase: PASSPHRASE, into })
    expect(manifest).toMatchObject({ format: 1, version: "0.1.0" })
    expect(await readFile(path.join(into, "files", "work", "trip", "notes.md"), "utf8")).toBe("# Lisbon\n")
    expect((await readFile(path.join(into, "files", "images", "kite.png"))).equals(picture)).toBe(true)
    expect(await readFile(path.join(into, "state", "data", "opencode", "blobs", "abc"), "utf8")).toBe("an attachment")
    const sessions = new Database(path.join(into, "state", "data", "opencode", "opencode-local.db"), { readonly: true })
    expect(sessions.query("select title from session").all()).toEqual([{ title: "Boiler pressure" }])
    sessions.close()
    const restored = createDb(path.join(into, "db"))
    expect(restored.records<{ text: string }>("memories").get("m1")).toEqual({ text: "Prefers metric units" })
    restored.close()
    expect((await readdir(into)).toSorted()).toEqual(["db", "files", "manifest.json", "state"])
    expect(await readdir(path.join(into, "state"))).toEqual(["data"])
    expect(await readdir(path.join(into, "files", "work"))).toEqual(["trip"])
    expect(await readdir(path.join(into, "state", "data", "opencode"))).not.toContain("log")
    // No staging folder is left behind.
    expect((await readdir(home.state)).some((name) => name.startsWith("backup-"))).toBe(false)
  })

  test("the wrong passphrase, a cut file and a changed file are all refused", async () => {
    const { home, db, server } = await filled()
    const out = await folder("out")
    const made = await writeBackup({ home, folder: out, passphrase: PASSPHRASE, version: "0.1.0" })
    server.close()
    db.close()
    const attempt = async (file: string, passphrase = PASSPHRASE) =>
      openBackup({ file, passphrase, into: await folder("try") }).then(
        () => "opened",
        (cause: unknown) => (cause instanceof BackupError ? cause.message : `unexpected: ${String(cause)}`),
      )
    expect(await attempt(made.path, "plum-harbour-71-violeta")).toContain("passphrase does not open")

    const raw = await readFile(made.path)
    const cut = path.join(out, "cut.bunkerbackup")
    await writeFile(cut, raw.subarray(0, raw.length - 40_000))
    expect(await attempt(cut)).toContain("cut short")

    const changed = path.join(out, "changed.bunkerbackup")
    const copy = Buffer.from(raw)
    copy[raw.length - 5_000] ^= 1
    await writeFile(changed, copy)
    expect(await attempt(changed)).toContain("damaged")

    // Dropping the last piece whole is noticed too: the piece before it does not claim to be the last.
    const pieces = path.join(out, "pieces.bunkerbackup")
    const firstPiece = 27 + 5 + raw.readUInt32BE(27)
    await writeFile(pieces, raw.subarray(0, firstPiece))
    expect(await attempt(pieces)).toContain("cut short")

    const other = path.join(out, "notes.txt")
    await writeFile(other, "just some text, long enough to have a header")
    expect(await attempt(other)).toContain("not a Bunker backup")
    await expect(writeBackup({ home, folder: out, passphrase: "short", version: "0.1.0" })).rejects.toThrow(
      "at least 8 characters",
    )
  })

  test("restoring puts the old data aside and the backup in its place", async () => {
    const { home, db, server } = await filled()
    const made = await writeBackup({ home, folder: await folder("out"), passphrase: PASSPHRASE, version: "0.1.0" })
    // Life goes on after the backup.
    db.records<{ text: string }>("memories").put("m2", { text: "Added later" })
    db.close()
    server.close()
    await writeFile(path.join(home.files, "work", "trip", "notes.md"), "# Porto\n")
    await writeFile(path.join(home.files, "work", "trip", "new.md"), "written after the backup")

    const result = await restoreBackup({ home, file: made.path, passphrase: PASSPHRASE })
    const now = createDb(home.db)
    expect(now.records("memories").get("m1")).toBeDefined()
    expect(now.records("memories").get("m2")).toBeUndefined()
    now.close()
    expect(await readFile(path.join(home.files, "work", "trip", "notes.md"), "utf8")).toBe("# Lisbon\n")
    expect(await readFile(path.join(home.files, "work", "trip", "new.md"), "utf8")).toBe("written after the backup")
    // What was there before the restore can still be found.
    expect(result.aside).toBeDefined()
    const before = createDb(path.join(result.aside ?? "", "db"))
    expect(before.records("memories").get("m2")).toEqual({ text: "Added later" })
    before.close()
    expect((await readdir(home.root)).some((name) => name.startsWith("restoring-"))).toBe(false)
    // The password and the weights were never part of it.
    expect(await readFile(path.join(home.state, "dev-password"), "utf8")).toBe("never-in-a-backup")
    expect(await readFile(path.join(home.root, "models", "weights.bin"), "utf8")).toBe("big")

    // A failed restore changes nothing.
    await expect(restoreBackup({ home, file: made.path, passphrase: "not-the-passphrase" })).rejects.toThrow(
      "passphrase does not open",
    )
    const still = createDb(home.db)
    expect(still.records("memories").get("m1")).toBeDefined()
    still.close()
  })

  test("the app asks for a backup with a folder and a passphrase, and remembers the last one", async () => {
    const { home, db, server } = await filled()
    const router = createRouter("/api/bunker")
    createBackups({ home, db, router, version: "0.1.0", now: () => new Date(2026, 11, 24, 3, 5).getTime() })
    const call = async <T>(method: string, body?: unknown) => {
      const response = await router.fetch(
        new Request("http://bunker.test/api/bunker/backup", {
          method,
          headers: { "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      )
      return { status: response.status, body: (await response.json()) as T }
    }
    expect((await call<BackupInfo>("GET")).body).toEqual({ folder: path.join(home.root, "backups"), shortest: 8 })
    expect((await call<unknown>("POST", { passphrase: "short" })).status).toBe(400)
    expect((await call<unknown>("POST", { passphrase: PASSPHRASE, folder: "relative/path" })).status).toBe(400)
    const out = await folder("out")
    const made = await call<BackupInfo>("POST", { passphrase: PASSPHRASE, folder: out })
    expect(made.status).toBe(200)
    expect(made.body.folder).toBe(out)
    expect(made.body.last?.path).toBe(path.join(out, "Bunker 2026-12-24 0305.bunkerbackup"))
    expect(made.body.last?.bytes).toBeGreaterThan(2_000_000)
    // The passphrase is nowhere in Bunker's own database.
    const stored = await readFile(path.join(home.db, "bunker.db"))
    expect(stored.includes(Buffer.from(PASSPHRASE))).toBe(false)
    server.close()
    db.close()
  })
})
