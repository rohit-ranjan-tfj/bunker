import { statfs } from "node:fs/promises"
import path from "node:path"

/**
 * Free and total bytes of the volume that holds `target`. The folder does not have to exist yet:
 * a download is checked against the disk before its destination is created.
 */
export async function volume(target: string): Promise<{ freeBytes: number; totalBytes: number }> {
  const stats = await statfs(target).catch(() => undefined)
  if (stats) return { freeBytes: stats.bavail * stats.bsize, totalBytes: stats.blocks * stats.bsize }
  const parent = path.dirname(target)
  if (parent === target) throw new Error(`Cannot read disk usage for ${target}`)
  return volume(parent)
}

/** Files the download queue is still working on; they are not part of an installed model. */
export const PARTIAL = /\.part(?:\.json(?:\.tmp)?)?$/
