// Looking at found pictures before they are shown. A search can only go by a picture's title, and a title lies:
// a page's own picture may be a banner with words on it, or show something else altogether. When the model in
// memory can see, it is shown a small copy of each picture and asked what it is and whether it is the thing asked
// for. Pictures it rejects are left out, and what it saw goes into the tool's answer, so the conversation
// describes the pictures from what is in them.
//
// Nothing leaves this Mac for this: the model asked is the one already loaded.

import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { CompleteCall } from "./complete"

/** What the model said about one picture. */
export type Seen = {
  /** What the picture shows, in a few words. */
  readonly shows: string
  /** True when it is mostly lettering: a title card, a banner, a logo. */
  readonly words: boolean
  /** True when it shows what was asked for. */
  readonly match: boolean
}

/** Looks at the pictures in `files`. One answer to a picture, or nothing at all when no model here can see. */
export type Look = (query: string, files: readonly string[]) => Promise<(Seen | undefined)[] | undefined>

/** The side, in pixels, of the copy the model is shown: about 400 tokens, and a second and a half to read. */
const SIDE = 448
/** All the looking for one search is given this long. Past it the pictures are shown as they were found. */
const PATIENCE = 20_000
/** A picture that could not be made smaller is sent as it is only when it is no larger than this. */
const AS_IT_IS = 400 * 1024

const schema = {
  type: "object",
  properties: { shows: { type: "string" }, words: { type: "boolean" }, match: { type: "boolean" } },
  required: ["shows", "words", "match"],
}

const question = (query: string) =>
  `Someone asked to see: ${query}.\nLook at the picture and answer as JSON with three fields. "shows": what the picture shows, in at most 12 words. "words": true if it is mostly lettering, a logo, a banner or a title card rather than a picture of a thing. "match": true if it shows what was asked for.`

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** The model's answer about one picture, read from the JSON it wrote. Nothing when it wrote something else. */
export function readSeen(text: string): Seen | undefined {
  const body = /\{[\s\S]*\}/.exec(text)?.[0]
  if (!body) return undefined
  const parsed: unknown = (() => {
    try {
      return JSON.parse(body)
    } catch {
      return undefined
    }
  })()
  if (!isRecord(parsed) || typeof parsed.shows !== "string") return undefined
  const shows = parsed.shows.replace(/\s+/g, " ").trim().slice(0, 140)
  if (!shows) return undefined
  return { shows, words: parsed.words === true, match: parsed.match === true }
}

/**
 * Which of the pictures to show, given what was seen in each. Pictures of the thing come first. Lettering that
 * names it is shown only when there is no picture of it, which is also what someone asking for a logo wants.
 * `doubt` is set when nothing looked like the thing asked for: the pictures are then all shown, and said to be
 * doubtful, because a small model is wrong often enough that hiding everything would hide good pictures too.
 */
export function choose<T>(pictures: readonly T[], seen: readonly (Seen | undefined)[], count: number) {
  const marked = pictures.map((picture, index) => ({ picture, seen: seen[index] }))
  const unseen = marked.filter((item) => !item.seen)
  const right = marked.filter((item) => item.seen?.match && !item.seen.words)
  const named = marked.filter((item) => item.seen?.match && item.seen.words)
  const kept = right.length > 0 ? [...right, ...unseen] : named.length > 0 ? [...named, ...unseen] : marked
  return {
    shown: kept.slice(0, count),
    doubt: right.length === 0 && named.length === 0 && unseen.length < marked.length,
  }
}

const MIME: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
}

/** A small JPEG of a picture, made with the Mac's own image tool. */
async function shrunk(file: string, folder: string, index: number) {
  const small = path.join(folder, `${index}.jpg`)
  if (!Bun.which("sips")) return undefined
  const made = Bun.spawn(
    ["sips", "-Z", String(SIDE), "-s", "format", "jpeg", "-s", "formatOptions", "70", file, "--out", small],
    { stdout: "ignore", stderr: "ignore" },
  )
  if ((await made.exited.catch(() => 1)) !== 0) return undefined
  return { mime: "image/jpeg", data: new Uint8Array(await Bun.file(small).arrayBuffer()) }
}

/** The picture as the model is shown it: made small, or as it is when it is small already. */
async function copyOf(file: string, folder: string, index: number) {
  const small = await shrunk(file, folder, index).catch(() => undefined)
  if (small && small.data.length > 0) return small
  const mime = MIME[path.extname(file).toLowerCase()]
  const whole = Bun.file(file)
  if (!mime || whole.size > AS_IT_IS) return undefined
  return { mime, data: new Uint8Array(await whole.arrayBuffer()) }
}

export function createLook(options: {
  complete: CompleteCall
  /** The model in memory, when it can see pictures. Looking never loads a model of its own. */
  model: () => Promise<string | undefined>
  /** The picture as the model is shown it. Tests give their own. */
  copy?: (file: string) => Promise<{ mime: string; data: Uint8Array } | undefined>
  patience?: number
}): Look {
  return async (query, files) => {
    const model = await options.model().catch(() => undefined)
    if (!model || files.length === 0) return undefined
    const folder = options.copy ? undefined : await mkdtemp(path.join(os.tmpdir(), "bunker-look-"))
    const copy = options.copy ?? ((file: string) => copyOf(file, folder ?? os.tmpdir(), files.indexOf(file)))
    const stop = AbortSignal.timeout(options.patience ?? PATIENCE)
    // The engine reads several pictures at once, so they are all asked about together.
    const answers = await Promise.all(
      files.map(async (file) => {
        const picture = await copy(file).catch(() => undefined)
        if (!picture) return undefined
        const reply = await options
          .complete({
            model,
            agent: "pictures",
            kind: "look",
            maxTokens: 90,
            temperature: 0,
            schema,
            signal: stop,
            messages: [
              {
                role: "user",
                content: [
                  { type: "image", mime: picture.mime, data: picture.data },
                  { type: "text", text: question(query) },
                ],
              },
            ],
          })
          .catch(() => undefined)
        return reply ? readSeen(reply.text) : undefined
      }),
    )
    if (folder) await rm(folder, { recursive: true, force: true }).catch(() => undefined)
    // When no picture could be looked at, the search carries on as if there were no eyes.
    return answers.some(Boolean) ? answers : undefined
  }
}
