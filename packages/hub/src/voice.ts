// Voice inside the hub: turning speech into text (dictation, audio files) and text into speech (read aloud).
//
// Both models are small helper models the MLX engine serves beside the chat model. Audio never leaves this Mac.
// The engine reads WAV, MP3, FLAC and Ogg itself; other formats are first converted with `afconvert`, which
// every Mac has, so nothing extra needs installing.

import type { Endpoint } from "@bunker/engines/types"
import { randomUUID } from "node:crypto"
import { mkdir, readdir, stat, unlink } from "node:fs/promises"
import path from "node:path"
import type { LocalModel, Transcript, VoiceInfo, VoiceSettings } from "./api"
import type { Db } from "./db"
import type { Home } from "./home"
import { HttpError, invalid, type createRouter } from "./router"
import type { HubTool } from "./tools/server"

export type VoiceOptions = {
  readonly home: Home
  readonly db: Db
  readonly router: ReturnType<typeof createRouter>
  readonly models: () => Promise<readonly LocalModel[]>
  readonly side: (id: string) => Promise<Endpoint>
  readonly inside: (target: string) => Promise<string>
  readonly fetch?: typeof fetch
  /** Replaces the Mac's audio converter, for tests. Writes a WAV file at `to`. */
  readonly convert?: (from: string, to: string) => Promise<boolean>
}

const defaults: VoiceSettings = { voice: "af_heart", speed: 1 }

/** What the speech-to-text engine opens by itself. */
const direct = /\.(wav|mp3|flac|ogg)$/i
/** What can be transcribed at all: the above, and what `afconvert` turns into WAV. */
export const audioFile = /\.(wav|mp3|flac|ogg|m4a|aac|aiff?|caf|mp4|m4b|m4v|mov|3gp|amr)$/i

/** The most text one request speaks; the app sends long answers a few sentences at a time. */
const MOST_SPOKEN = 3000
const MOST_TRANSCRIPT = 60_000

const accents: Record<string, string> = {
  a: "American",
  b: "British",
  e: "Spanish",
  f: "French",
  h: "Hindi",
  i: "Italian",
  p: "Portuguese",
}

/** A voice file's name as a person reads it: `bm_george` is "George, British, male". */
export function voiceLabel(id: string) {
  const [code = "", name = id] = id.split("_")
  const accent = accents[code[0] ?? ""]
  const gender = code[1] === "f" ? "female" : code[1] === "m" ? "male" : ""
  const shown = name.charAt(0).toUpperCase() + name.slice(1)
  return [shown, accent, gender].filter(Boolean).join(", ")
}

async function afconvert(from: string, to: string) {
  const child = Bun.spawn(["/usr/bin/afconvert", "-f", "WAVE", "-d", "LEI16@16000", "-c", "1", from, to], {
    stdout: "ignore",
    stderr: "ignore",
    timeout: 300_000,
  })
  return (await child.exited) === 0
}

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "")

export function createVoice(options: VoiceOptions) {
  const fetcher = options.fetch ?? fetch
  const settings = options.db.setting<VoiceSettings>("voice", defaults)
  const scratch = path.join(options.home.state, "uploads")

  async function pick(role: LocalModel["role"]) {
    return (await options.models()).find((model) => model.role === role && model.engine !== "none")
  }

  /** The voices this text-to-speech model comes with. Languages that need extra packages are left out. */
  async function voices(model: LocalModel | undefined) {
    if (!model) return []
    const files = await readdir(path.join(model.path, "voices")).catch(() => [])
    const ids = files
      .filter((file) => /\.(safetensors|pt)$/.test(file))
      .map((file) => file.replace(/\.(safetensors|pt)$/, ""))
      .filter((id) => accents[id[0] ?? ""] !== undefined)
    // A voice often comes in two file formats; it is one voice.
    return [...new Set(ids)].toSorted().map((id) => ({ id, label: voiceLabel(id) }))
  }

  async function info(): Promise<VoiceInfo> {
    const [listen, speak] = await Promise.all([pick("speech-to-text"), pick("text-to-speech")])
    return {
      ...(listen ? { listen: { id: listen.id, name: listen.name } } : {}),
      ...(speak ? { speak: { id: speak.id, name: speak.name } } : {}),
      voices: await voices(speak),
      settings: settings.get(),
    }
  }

  /** The words in an audio file on this Mac. */
  async function transcribe(file: string): Promise<Transcript> {
    const model = await pick("speech-to-text")
    if (!model) throw new HttpError(409, "Install the speech-to-text model in Models first.", "no_model")
    const began = Date.now()
    await mkdir(scratch, { recursive: true })
    const converted = direct.test(file) ? undefined : path.join(scratch, `${randomUUID()}.wav`)
    if (converted && !(await (options.convert ?? afconvert)(file, converted))) {
      await unlink(converted).catch(() => undefined)
      throw new HttpError(415, "That file could not be read as audio.", "unreadable")
    }
    const source = converted ?? file
    const endpoint = await options.side(model.id)
    const form = new FormData()
    form.append("file", Bun.file(source), path.basename(source))
    form.append("model", endpoint.model)
    const response = await fetcher(`${endpoint.url}/audio/transcriptions`, {
      method: "POST",
      headers: endpoint.headers,
      body: form,
      signal: AbortSignal.timeout(1_800_000),
    })
      .catch((cause: unknown) => {
        throw new HttpError(
          503,
          `The speech model could not be reached: ${cause instanceof Error ? cause.message : String(cause)}`,
          "engine",
        )
      })
      .finally(() => (converted ? unlink(converted).catch(() => undefined) : undefined))
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 300)
      throw new HttpError(502, `The speech model could not transcribe this: ${detail}`, "engine")
    }
    const body = (await response.json()) as { text?: string; duration?: number; language?: string | null }
    return {
      text: text(body.text),
      ...(typeof body.duration === "number" ? { seconds: Math.round(body.duration * 10) / 10 } : {}),
      ...(body.language ? { language: body.language } : {}),
      ms: Date.now() - began,
    }
  }

  async function speak(input: { text?: string; voice?: string; speed?: number }) {
    const words = text(input.text).slice(0, MOST_SPOKEN)
    if (!words) invalid("Give the text to read aloud.")
    const model = await pick("text-to-speech")
    if (!model) throw new HttpError(409, "Install the text-to-speech model in Models first.", "no_model")
    const saved = settings.get()
    const known = (await voices(model)).map((voice) => voice.id)
    const wanted = text(input.voice) || saved.voice
    const voice = known.includes(wanted) ? wanted : (known[0] ?? wanted)
    const speed = Math.min(2, Math.max(0.5, typeof input.speed === "number" ? input.speed : saved.speed))
    const endpoint = await options.side(model.id)
    const response = await fetcher(`${endpoint.url}/audio/speech`, {
      method: "POST",
      headers: { ...endpoint.headers, "content-type": "application/json" },
      body: JSON.stringify({ model: endpoint.model, input: words, voice, speed, response_format: "wav" }),
      signal: AbortSignal.timeout(300_000),
    }).catch((cause: unknown) => {
      throw new HttpError(
        503,
        `The speech model could not be reached: ${cause instanceof Error ? cause.message : String(cause)}`,
        "engine",
      )
    })
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 300)
      throw new HttpError(502, `The speech model could not read this aloud: ${detail}`, "engine")
    }
    return new Response(response.body, { headers: { "content-type": "audio/wav", "cache-control": "no-store" } })
  }

  const router = options.router
  router.get("/voice", info)
  router.put("/voice/settings", async ({ body }) => {
    const patch = await body<Partial<VoiceSettings>>()
    const current = settings.get()
    const known = (await voices(await pick("text-to-speech"))).map((voice) => voice.id)
    if (patch.voice !== undefined && !known.includes(patch.voice)) invalid("That voice is not installed.")
    if (patch.speed !== undefined && !(patch.speed >= 0.5 && patch.speed <= 2)) invalid("Speed is between 0.5 and 2.")
    settings.set({ voice: patch.voice ?? current.voice, speed: patch.speed ?? current.speed })
    return info()
  })
  // Audio recorded or chosen in the browser: the bytes are the request body, the name says what kind it is.
  router.post("/voice/transcribe", async ({ request, url }) => {
    const name = path.basename(url.searchParams.get("name") ?? "speech.wav")
    if (!audioFile.test(name)) invalid("That kind of file cannot be transcribed.")
    await mkdir(scratch, { recursive: true })
    const file = path.join(scratch, `${randomUUID()}${path.extname(name).toLowerCase()}`)
    await Bun.write(file, new Response(request.body))
    return transcribe(file).finally(() => unlink(file).catch(() => undefined))
  })
  router.post("/voice/transcribe/file", async ({ body }) => {
    const input = await body<{ path?: string }>()
    if (!text(input.path)) invalid("Give the path of the audio file.")
    const file = await options.inside(text(input.path))
    if (!audioFile.test(file) || !(await stat(file).catch(() => undefined))?.isFile())
      invalid("That is not an audio file.")
    return transcribe(file)
  })
  router.post("/voice/speak", async ({ body }) => speak(await body()))

  /** For agents that work in a folder: the words of a recording in it. */
  const tool: HubTool = {
    name: "transcribe",
    description:
      "Write out what is said in an audio or video file on this Mac (a recording, a voice memo, a meeting). Returns the words as text.",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "The full path of the file." } },
      required: ["path"],
    },
    async run(args) {
      const file = await options.inside(text(args.path))
      if (!audioFile.test(file)) return { text: "That is not an audio or video file this tool can read.", failed: true }
      const result = await transcribe(file)
      const length = result.seconds ? ` (${Math.round(result.seconds / 6) / 10} minutes)` : ""
      if (!result.text) return `Nothing was said in ${path.basename(file)}${length}, or it could not be made out.`
      const cut = result.text.length > MOST_TRANSCRIPT
      return `Transcript of ${path.basename(file)}${length}${cut ? ", first part only" : ""}:\n\n${result.text.slice(0, MOST_TRANSCRIPT)}`
    },
  }

  return { info, transcribe, speak, tool }
}
