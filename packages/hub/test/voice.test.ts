import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { LocalModel, Transcript, VoiceInfo } from "../src/api"
import { createDb } from "../src/db"
import { resolveHome } from "../src/home"
import { createRouter, HttpError } from "../src/router"
import { createVoice, voiceLabel } from "../src/voice"

const prefix = "/api/bunker"
const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const stop of cleanup.splice(0).toReversed()) await stop()
})

async function start(input: { models?: ("speech-to-text" | "text-to-speech")[] } = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "bunker-hub-voice-")))
  const home = resolveHome(path.join(root, "Bunker"))
  const db = createDb(home.db)
  const router = createRouter(prefix)
  const speech = path.join(root, "kokoro")
  await mkdir(path.join(speech, "voices"), { recursive: true })
  await Promise.all(
    ["af_heart", "bm_george", "hf_alpha", "jf_alpha", "zm_yunxi"].map((voice) =>
      writeFile(path.join(speech, "voices", `${voice}.safetensors`), ""),
    ),
  )
  await writeFile(path.join(speech, "voices", "af_heart.pt"), "")
  const roles = input.models ?? ["speech-to-text", "text-to-speech"]
  const models = roles.map(
    (role) =>
      ({
        id: `mlx/test/${role}`,
        name: role === "speech-to-text" ? "Parakeet" : "Kokoro",
        role,
        engine: "omlx",
        path: role === "text-to-speech" ? speech : root,
      }) as LocalModel,
  )
  const seen: { route: string; model?: string; file?: string; bytes?: number; body?: Record<string, unknown> }[] = []
  const converted: string[] = []
  const fetcher = (async (target: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const route = new URL(String(target)).pathname
    if (route.endsWith("/audio/transcriptions")) {
      const form = init?.body as FormData
      const file = form.get("file") as File
      seen.push({ route, model: String(form.get("model")), file: file.name, bytes: file.size })
      return Response.json({ text: " Leave the key with the neighbour. ", duration: 3.04, language: null })
    }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    seen.push({ route, body })
    return new Response("RIFFdata", { headers: { "content-type": "audio/wav" } })
  }) as typeof fetch
  const voice = createVoice({
    home,
    db,
    router,
    models: async () => models,
    side: async (id) => ({
      url: "http://engine.test/v1",
      model: id.split("/").at(-1)!,
      headers: { authorization: "Bearer k" },
    }),
    inside: async (target) => {
      if (!path.resolve(target).startsWith(root)) throw new HttpError(403, "outside", "outside_home")
      return path.resolve(target)
    },
    fetch: fetcher,
    convert: async (from, to) => {
      converted.push(path.basename(from))
      if (from.endsWith("broken.m4a")) return false
      await writeFile(to, "RIFFconverted")
      return true
    },
  })
  cleanup.push(
    () => db.close(),
    () => rm(root, { recursive: true, force: true }),
  )
  const call = async (method: string, route: string, body?: unknown) =>
    router.fetch(
      new Request(`http://localhost${prefix}${route}`, {
        method,
        body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      }),
    )
  return { root, voice, call, seen, converted }
}

describe("voice", () => {
  test("it says which models are there and offers only voices that work without extra packages", async () => {
    const hub = await start()
    const info = (await (await hub.call("GET", "/voice")).json()) as VoiceInfo
    expect(info.listen?.name).toBe("Parakeet")
    expect(info.speak?.name).toBe("Kokoro")
    expect(info.voices).toEqual([
      { id: "af_heart", label: "Heart, American, female" },
      { id: "bm_george", label: "George, British, male" },
      { id: "hf_alpha", label: "Alpha, Hindi, female" },
    ])
    expect(info.settings).toEqual({ voice: "af_heart", speed: 1 })
    expect(voiceLabel("custom")).toBe("Custom")
  })

  test("a recording sent from the browser is transcribed as it is when the engine can read it", async () => {
    const hub = await start()
    const response = await hub.call("POST", "/voice/transcribe?name=dictation.wav", "RIFF....")
    const result = (await response.json()) as Transcript
    expect(result.text).toBe("Leave the key with the neighbour.")
    expect(result.seconds).toBe(3)
    expect(hub.seen[0]).toMatchObject({ model: "speech-to-text", bytes: 8 })
    expect(hub.seen[0].file).toEndWith(".wav")
    expect(hub.converted).toEqual([])
  })

  test("other formats are converted first, and a file that cannot be is refused plainly", async () => {
    const hub = await start()
    const memo = path.join(hub.root, "memo.m4a")
    await writeFile(memo, "not really audio")
    const fine = await hub.call("POST", "/voice/transcribe/file", { path: memo })
    expect(fine.status).toBe(200)
    expect(hub.converted).toEqual(["memo.m4a"])
    expect(hub.seen[0].file).toEndWith(".wav")
    await writeFile(path.join(hub.root, "broken.m4a"), "x")
    const bad = await hub.call("POST", "/voice/transcribe/file", { path: path.join(hub.root, "broken.m4a") })
    expect(bad.status).toBe(415)
    expect(((await bad.json()) as { error: { message: string } }).error.message).toBe(
      "That file could not be read as audio.",
    )
    expect((await hub.call("POST", "/voice/transcribe/file", { path: path.join(hub.root, "notes.txt") })).status).toBe(
      400,
    )
    expect((await hub.call("POST", "/voice/transcribe/file", { path: "/etc/hosts.wav" })).status).toBe(403)
    expect((await hub.call("POST", "/voice/transcribe?name=virus.exe", "x")).status).toBe(400)
  })

  test("text is read in the chosen voice and speed, and settings are checked", async () => {
    const hub = await start()
    const spoken = await hub.call("POST", "/voice/speak", { text: "  Hello there.  " })
    expect(spoken.headers.get("content-type")).toBe("audio/wav")
    expect(await spoken.text()).toBe("RIFFdata")
    expect(hub.seen[0].body).toMatchObject({
      model: "text-to-speech",
      input: "Hello there.",
      voice: "af_heart",
      speed: 1,
    })
    expect((await hub.call("PUT", "/voice/settings", { voice: "jf_alpha" })).status).toBe(400)
    expect((await hub.call("PUT", "/voice/settings", { speed: 5 })).status).toBe(400)
    const saved = (await (
      await hub.call("PUT", "/voice/settings", { voice: "bm_george", speed: 1.2 })
    ).json()) as VoiceInfo
    expect(saved.settings).toEqual({ voice: "bm_george", speed: 1.2 })
    await hub.call("POST", "/voice/speak", { text: "Again.", speed: 9, voice: "nobody" })
    // An unknown voice falls back to the first one installed; speed stays in range.
    expect(hub.seen[1].body).toMatchObject({ voice: "af_heart", speed: 2 })
    await hub.call("POST", "/voice/speak", { text: "Saved voice." })
    expect(hub.seen[2].body).toMatchObject({ voice: "bm_george", speed: 1.2 })
    expect((await hub.call("POST", "/voice/speak", { text: " " })).status).toBe(400)
  })

  test("without the models it says what to install", async () => {
    const hub = await start({ models: [] })
    const listen = await hub.call("POST", "/voice/transcribe?name=a.wav", "RIFF")
    expect(listen.status).toBe(409)
    expect(((await listen.json()) as { error: { message: string } }).error.message).toContain("speech-to-text model")
    expect((await hub.call("POST", "/voice/speak", { text: "Hi" })).status).toBe(409)
    expect(((await (await hub.call("GET", "/voice")).json()) as VoiceInfo).voices).toEqual([])
  })

  test("the agent tool returns what was said, with the file's name and length", async () => {
    const hub = await start()
    const meeting = path.join(hub.root, "meeting.mp3")
    await writeFile(meeting, "ID3")
    const answer = String(await hub.voice.tool.run({ path: meeting }))
    expect(answer).toBe("Transcript of meeting.mp3 (0.1 minutes):\n\nLeave the key with the neighbour.")
    expect(await hub.voice.tool.run({ path: path.join(hub.root, "notes.txt") })).toMatchObject({ failed: true })
  })
})
