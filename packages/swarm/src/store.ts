// Two ready-made stores. A host with its own database passes its own `Store` instead.

import { mkdir, readdir, rename, rm } from "node:fs/promises"
import path from "node:path"
import type { Run, Store } from "./types"

/** Keeps runs in memory: for tests, and for hosts whose runs need not outlive the process. */
export function createMemoryStore(): Store {
  const runs = new Map<string, Run>()
  return {
    async load(id) {
      const run = runs.get(id)
      return run && structuredClone(run)
    },
    async save(run) {
      runs.set(run.id, structuredClone(run))
    },
    async list() {
      return [...runs.values()].map((run) => structuredClone(run))
    },
    async remove(id) {
      runs.delete(id)
    },
  }
}

/** One JSON file per run in `directory`, which is created on the first save. */
export function createFileStore(directory: string): Store {
  const file = (id: string) => path.join(directory, `${id}.json`)
  // Ids reach a store from URLs. Anything that is not a plain file name is treated as a run that does not exist.
  const plain = (id: string) => /^[\w-][\w.-]*$/.test(id)
  const read = (target: string): Promise<Run | undefined> =>
    Bun.file(target)
      .json()
      .catch(() => undefined)
  return {
    async load(id) {
      return plain(id) ? read(file(id)) : undefined
    },
    async save(run) {
      if (!plain(run.id)) throw new Error(`Not a usable run id: ${run.id}`)
      await mkdir(directory, { recursive: true })
      // Written beside the target and renamed over it, so a crash mid-write leaves the last good version.
      await Bun.write(`${file(run.id)}.tmp`, JSON.stringify(run))
      await rename(`${file(run.id)}.tmp`, file(run.id))
    },
    async list() {
      const names = await readdir(directory).catch((): string[] => [])
      const runs = await Promise.all(
        names.filter((name) => name.endsWith(".json")).map((name) => read(path.join(directory, name))),
      )
      return runs.filter((run) => run !== undefined)
    },
    async remove(id) {
      if (plain(id)) await rm(file(id), { force: true })
    },
  }
}
