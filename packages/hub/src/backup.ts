// One encrypted file holding everything that makes this Bunker the user's: conversations, memories, the
// knowledge index, settings, schedules and the files Bunker made or was given. Not in it: model weights and
// tools (both can be downloaded again), logs, caches, the agent browser's profile and the server password.
//
// The file is a compressed archive, encrypted in pieces of one megabyte with AES-256-GCM. The key comes from
// the passphrase through scrypt, with a fresh salt for every backup. Each piece is sealed together with its
// place in the file and whether it is the last, so a file that was cut short, reordered or changed is refused
// rather than half restored. The passphrase is never stored anywhere.
//
// Layout: "BUNKERBAK1\n", 16 bytes of salt, then pieces: length (4 bytes), last flag (1 byte), sealed bytes.

import { Database } from "bun:sqlite"
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto"
import { cp, mkdir, mkdtemp, readdir, rename, rm, stat } from "node:fs/promises"
import path from "node:path"
import type { BackupInfo, BackupMade } from "./api"
import type { Db } from "./db"
import type { Home } from "./home"
import { HttpError, invalid, type createRouter } from "./router"

const MAGIC = Buffer.from("BUNKERBAK1\n")
const SALT_BYTES = 16
const TAG_BYTES = 16
const PIECE = 1 << 20
export const SHORTEST_PASSPHRASE = 8
const TAR = "/usr/bin/tar"

/** Where the server keeps conversations, from Bunker's data folder. */
const SESSIONS = path.join("state", "data", "opencode")

export class BackupError extends Error {}

const keyFrom = (passphrase: string, salt: Uint8Array) =>
  scryptSync(passphrase.normalize("NFKC"), salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 128 << 20 })

function nonce(index: number) {
  const bytes = Buffer.alloc(12)
  bytes.writeBigUInt64BE(BigInt(index), 4)
  return bytes
}

function seal(key: Buffer, index: number, last: boolean, plain: Uint8Array) {
  const cipher = createCipheriv("aes-256-gcm", key, nonce(index))
  cipher.setAAD(Buffer.from([last ? 1 : 0]))
  const sealed = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()])
  const head = Buffer.alloc(5)
  head.writeUInt32BE(sealed.length, 0)
  head[4] = last ? 1 : 0
  return Buffer.concat([head, sealed])
}

function open(key: Buffer, index: number, last: boolean, sealed: Uint8Array) {
  const decipher = createDecipheriv("aes-256-gcm", key, nonce(index))
  decipher.setAAD(Buffer.from([last ? 1 : 0]))
  decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES))
  try {
    return Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - TAG_BYTES)), decipher.final()])
  } catch {
    throw new BackupError(
      index === 0
        ? "That passphrase does not open this backup, or the file is damaged."
        : "The backup file is damaged: part of it was changed.",
    )
  }
}

/** Hands out a stream in pieces of an exact size; the last one may be shorter. */
function exactly(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader()
  const held: { bytes: Buffer; done: boolean } = { bytes: Buffer.alloc(0), done: false }
  return async function take(size: number): Promise<Buffer> {
    while (held.bytes.length < size && !held.done) {
      const next = await reader.read()
      if (next.done) held.done = true
      if (next.value) held.bytes = Buffer.concat([held.bytes, next.value])
    }
    const piece = held.bytes.subarray(0, size)
    held.bytes = held.bytes.subarray(piece.length)
    return piece
  }
}

/** A copy of a database that is whole even while something is writing to the original. */
function snapshot(from: string, to: string) {
  const source = new Database(from, { readonly: true })
  try {
    source.query("vacuum into ?").run(to)
  } finally {
    source.close()
  }
}

const exists = (target: string) =>
  stat(target).then(
    () => true,
    () => false,
  )

const isDatabase = (name: string) => /\.(db|sqlite3?)$/i.test(name)
const besideDatabase = (name: string) => /\.(db|sqlite3?)-(wal|shm|journal)$/i.test(name)

/** Copies a folder, taking databases as snapshots and leaving their work files behind. */
async function copyFolder(from: string, to: string) {
  if (!(await exists(from))) return
  await mkdir(to, { recursive: true })
  const entries = await readdir(from, { withFileTypes: true })
  await entries.reduce(async (earlier, entry) => {
    await earlier
    const source = path.join(from, entry.name)
    const target = path.join(to, entry.name)
    if (entry.isDirectory()) return copyFolder(source, target)
    if (!entry.isFile() || besideDatabase(entry.name)) return
    if (isDatabase(entry.name)) return snapshot(source, target)
    await cp(source, target)
  }, Promise.resolve())
}

export type Manifest = { readonly format: 1; readonly created: number; readonly version: string }

/** Writes a backup of `home` into `folder`. Safe while Bunker is running. */
export async function writeBackup(input: {
  readonly home: Home
  readonly folder: string
  readonly passphrase: string
  readonly version: string
  readonly now?: number
}): Promise<BackupMade> {
  if (input.passphrase.length < SHORTEST_PASSPHRASE)
    throw new BackupError(`The passphrase needs at least ${SHORTEST_PASSPHRASE} characters.`)
  const created = input.now ?? Date.now()
  const day = new Date(created)
  const two = (value: number) => String(value).padStart(2, "0")
  const name = `Bunker ${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())} ${two(day.getHours())}${two(day.getMinutes())}.bunkerbackup`
  await mkdir(input.folder, { recursive: true })
  const target = path.join(input.folder, name)
  // Databases are copied to one side first, so the archive holds each as it was at one moment.
  const staging = await mkdtemp(path.join(input.home.state, "backup-"))
  const finish = () => rm(staging, { recursive: true, force: true })
  try {
    await copyFolder(input.home.db, path.join(staging, "db"))
    await copyFolder(path.join(input.home.root, SESSIONS), path.join(staging, SESSIONS))
    await rm(path.join(staging, SESSIONS, "log"), { recursive: true, force: true })
    const manifest: Manifest = { format: 1, created, version: input.version }
    await Bun.write(path.join(staging, "manifest.json"), JSON.stringify(manifest))

    const salt = randomBytes(SALT_BYTES)
    const key = keyFrom(input.passphrase, salt)
    const tar = Bun.spawn(
      // Earlier backups kept inside Bunker's own folders are not packed into the next one.
      [
        TAR,
        "-czf",
        "-",
        "--exclude",
        "*.bunkerbackup",
        "--exclude",
        "*.bunkerbackup.part",
        "-C",
        staging,
        "manifest.json",
        "db",
        "state",
        "-C",
        input.home.root,
        "files",
      ],
      { stdout: "pipe", stderr: "pipe" },
    )
    const take = exactly(tar.stdout)
    const writer = Bun.file(`${target}.part`).writer()
    writer.write(MAGIC)
    writer.write(salt)
    const state = { index: 0, piece: await take(PIECE) }
    while (true) {
      const next = await take(PIECE)
      const last = next.length === 0
      writer.write(seal(key, state.index, last, state.piece))
      await writer.flush()
      if (last) break
      state.index += 1
      state.piece = next
    }
    await writer.end()
    const [code, complaint] = await Promise.all([tar.exited, new Response(tar.stderr).text()])
    if (code !== 0) throw new BackupError(`The files could not be gathered: ${complaint.trim().split("\n").at(-1)}`)
    await rename(`${target}.part`, target)
    return { path: target, bytes: (await stat(target)).size, at: created }
  } catch (cause) {
    await rm(`${target}.part`, { force: true })
    throw cause
  } finally {
    await finish()
  }
}

/** Opens a backup into an empty folder and answers with what it says about itself. */
export async function openBackup(input: { readonly file: string; readonly passphrase: string; readonly into: string }) {
  if (!(await exists(input.file))) throw new BackupError(`There is no file at ${input.file}.`)
  const take = exactly(Bun.file(input.file).stream())
  const magic = await take(MAGIC.length)
  if (!magic.equals(MAGIC)) throw new BackupError("That file is not a Bunker backup.")
  const salt = await take(SALT_BYTES)
  const key = keyFrom(input.passphrase, salt)
  await mkdir(input.into, { recursive: true })
  const tar = Bun.spawn([TAR, "-xzf", "-", "-C", input.into], { stdin: "pipe", stdout: "ignore", stderr: "pipe" })
  const state = { index: 0, ended: false }
  try {
    while (!state.ended) {
      const head = await take(5)
      if (head.length < 5) throw new BackupError("The backup file is cut short: its end is missing.")
      const size = head.readUInt32BE(0)
      const last = head[4] === 1
      if (size < TAG_BYTES || size > PIECE + TAG_BYTES) throw new BackupError("The backup file is damaged.")
      const sealed = await take(size)
      if (sealed.length < size) throw new BackupError("The backup file is cut short: its end is missing.")
      tar.stdin.write(open(key, state.index, last, sealed))
      await tar.stdin.flush()
      state.index += 1
      state.ended = last
    }
  } catch (cause) {
    tar.kill()
    await tar.exited
    throw cause
  }
  await tar.stdin.end()
  const [code, complaint] = await Promise.all([tar.exited, new Response(tar.stderr).text()])
  if (code !== 0) throw new BackupError(`The backup could not be unpacked: ${complaint.trim().split("\n").at(-1)}`)
  const manifest = (await Bun.file(path.join(input.into, "manifest.json"))
    .json()
    .catch(() => undefined)) as Manifest | undefined
  if (manifest?.format !== 1) throw new BackupError("The backup was made by a version of Bunker this one cannot read.")
  return manifest
}

/**
 * Puts a backup back. Bunker must not be running. What is there now is moved aside first, into a folder named
 * for the moment, so nothing is lost by restoring the wrong file. Files in `files` are added and replaced by
 * name; files the backup does not have stay.
 */
export async function restoreBackup(input: {
  readonly home: Home
  readonly file: string
  readonly passphrase: string
  readonly now?: number
}) {
  const stamp = new Date(input.now ?? Date.now()).toISOString().replace(/[:.]/g, "-")
  const staging = path.join(input.home.root, `restoring-${stamp}`)
  const aside = path.join(input.home.root, `before-restore-${stamp}`)
  try {
    const manifest = await openBackup({ file: input.file, passphrase: input.passphrase, into: staging })
    const swap = async (relative: string) => {
      const current = path.join(input.home.root, relative)
      const restored = path.join(staging, relative)
      if (!(await exists(restored))) return
      if (await exists(current)) {
        await mkdir(path.dirname(path.join(aside, relative)), { recursive: true })
        await rename(current, path.join(aside, relative))
      }
      await mkdir(path.dirname(current), { recursive: true })
      await rename(restored, current)
    }
    await swap("db")
    await swap(SESSIONS)
    if (await exists(path.join(staging, "files")))
      await cp(path.join(staging, "files"), input.home.files, { recursive: true, force: true })
    return { manifest, aside: (await exists(aside)) ? aside : undefined }
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

export function createBackups(options: {
  readonly home: Home
  readonly db: Db
  readonly router: ReturnType<typeof createRouter>
  readonly version: string
  readonly now?: () => number
}) {
  const last = options.db.setting<BackupMade | undefined>("backup.last", undefined)
  const folder = options.db.setting<string>("backup.folder", path.join(options.home.root, "backups"))
  const busy = { now: false }
  const info = (): BackupInfo => ({ folder: folder.get(), last: last.get(), shortest: SHORTEST_PASSPHRASE })

  options.router.get("/backup", info)

  options.router.post("/backup", async ({ body }) => {
    const input = await body<{ folder?: unknown; passphrase?: unknown }>()
    const where = typeof input.folder === "string" && input.folder.trim() ? input.folder.trim() : folder.get()
    if (!path.isAbsolute(where)) invalid("The folder must be a full path.")
    if (typeof input.passphrase !== "string" || input.passphrase.length < SHORTEST_PASSPHRASE)
      return invalid(`The passphrase needs at least ${SHORTEST_PASSPHRASE} characters.`)
    if (busy.now) throw new HttpError(409, "A backup is already being made.", "busy")
    busy.now = true
    const made = await writeBackup({
      home: options.home,
      folder: where,
      passphrase: input.passphrase,
      version: options.version,
      now: options.now?.(),
    })
      .catch((cause: unknown) => {
        throw new HttpError(400, cause instanceof Error ? cause.message : String(cause), "backup")
      })
      .finally(() => {
        busy.now = false
      })
    folder.set(where)
    last.set(made)
    return info()
  })

  return { info }
}
