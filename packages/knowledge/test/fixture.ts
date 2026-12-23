import { mkdtemp, mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { Embedder } from "../src/types"

/** A stand-in embedding model: each word adds to one of 64 places, so texts that share words score close. */
export function wordEmbedder(id = "words/64"): Embedder & { calls: number; texts: number } {
  const counters = { calls: 0, texts: 0 }
  const place = (word: string) => Array.from(word).reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 64, 7)
  return {
    id,
    get calls() {
      return counters.calls
    },
    get texts() {
      return counters.texts
    },
    async embed(texts) {
      counters.calls += 1
      counters.texts += texts.length
      return texts.map((text) => {
        const vector = new Float32Array(64)
        ;(text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []).forEach((word) => (vector[place(word)] += 1))
        return vector
      })
    },
  }
}

export async function folder(files: Record<string, string>) {
  const root = await mkdtemp(path.join(tmpdir(), "bunker-knowledge-"))
  await Promise.all(
    Object.entries(files).map(async ([name, text]) => {
      await mkdir(path.dirname(path.join(root, name)), { recursive: true })
      await writeFile(path.join(root, name), text)
    }),
  )
  return root
}
