// Engine programs must not outlive the server that started them. A model server left running holds gigabytes
// of memory that nothing will ever free. Two nets catch it:
//
// - when this process exits in an orderly way, every program it started is told to stop;
// - every program is noted in a small file, so a server that died without warning leaves a note behind, and
//   the next server stops what it finds there.
//
// This is kept for the whole process, not per engine: leaving is something a process does once.

import { mkdir } from "node:fs/promises"
import path from "node:path"

export type Noted = {
  readonly pid: number
  /** When it started, as `ps` prints it. Tells the noted program from a later one given the same id. */
  readonly started: string
  readonly command: string
}

type Child = { readonly pid: number; readonly exited: Promise<unknown>; kill(signal?: NodeJS.Signals): void }

const live = new Map<number, Child>()
const state: { file?: string; writing: Promise<unknown>; hooked: boolean } = {
  writing: Promise.resolve(),
  hooked: false,
}

/** When the process with this id started. Empty when there is no such process. */
export async function startedAt(pid: number) {
  const child = Bun.spawn(["/bin/ps", "-p", String(pid), "-o", "lstart="], { stdout: "pipe", stderr: "ignore" })
  const [text] = await Promise.all([new Response(child.stdout).text(), child.exited])
  return text.trim()
}

/** Sends a signal. False when the process is already gone. */
function signal(pid: number, name: NodeJS.Signals) {
  try {
    process.kill(pid, name)
    return true
  } catch {
    return false
  }
}

const read = (file: string): Promise<Noted[]> =>
  Bun.file(file)
    .json()
    .then((value: unknown) => (Array.isArray(value) ? (value as Noted[]) : []))
    .catch(() => [])

/** One change to the file at a time, so two programs starting together cannot lose each other's note. */
function update(change: (entries: Noted[]) => Noted[]) {
  const file = state.file
  if (!file) return state.writing
  state.writing = state.writing
    .then(async () => Bun.write(file, JSON.stringify(change(await read(file)))))
    .catch(() => undefined)
  return state.writing
}

/** Call for every long-running program this process starts. */
export function track(child: Child, command: string) {
  if (!state.hooked) {
    state.hooked = true
    process.on("exit", () => live.forEach((item) => item.kill("SIGTERM")))
  }
  live.set(child.pid, child)
  const noted = startedAt(child.pid).then((started) =>
    started && live.has(child.pid)
      ? update((entries) => [
          ...entries.filter((entry) => entry.pid !== child.pid),
          { pid: child.pid, started, command },
        ])
      : undefined,
  )
  void child.exited.then(async () => {
    live.delete(child.pid)
    await noted
    return update((entries) => entries.filter((entry) => entry.pid !== child.pid))
  })
  return noted
}

/**
 * Names the file programs are noted in, and stops those an earlier server left running. Call once, before
 * starting anything. Returns what it stopped.
 */
export async function adopt(file: string, graceMs = 5_000) {
  await mkdir(path.dirname(file), { recursive: true })
  await state.writing
  const left = await read(file)
  state.file = file
  const stopped = await Promise.all(
    left.map(async (entry) => {
      if (live.has(entry.pid)) return undefined
      if ((await startedAt(entry.pid)) !== entry.started) return undefined
      if (!signal(entry.pid, "SIGTERM")) return undefined
      const deadline = Date.now() + graceMs
      while (Date.now() < deadline && (await startedAt(entry.pid)) === entry.started) await Bun.sleep(100)
      if ((await startedAt(entry.pid)) === entry.started) signal(entry.pid, "SIGKILL")
      return entry
    }),
  )
  await update((entries) => entries.filter((entry) => live.has(entry.pid)))
  return stopped.filter((entry): entry is Noted => entry !== undefined)
}

/** What the file holds now. For tests and for status. */
export const noted = async () => {
  await state.writing
  return state.file ? read(state.file) : []
}
