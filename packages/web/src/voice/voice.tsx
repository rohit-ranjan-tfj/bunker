// Voice in the app: dictating into the message box, transcribing a recording, and reading answers aloud.
// One store for the whole app, so only one thing is ever being recorded or read at a time.

import type { Transcript, VoiceInfo, VoiceSettings } from "@bunker/hub/api"
import { createContext, createSignal, onCleanup, useContext, type ParentProps } from "solid-js"
import { useHub } from "@/hub/store"
import { useClient } from "@/server/client"
import { encodeWav, macAudio, speakable, speechChunks } from "./speech"

/** What the speech model is given: one channel at 16,000 samples a second. */
const RATE = 16_000

type Listening = "off" | "recording" | "transcribing"

function createVoice() {
  const hub = useHub()
  const client = useClient()
  const [info, setInfo] = createSignal<VoiceInfo>()
  const [speaking, setSpeaking] = createSignal<string>()
  const [listening, setListening] = createSignal<Listening>("off")
  const [seconds, setSeconds] = createSignal(0)

  const load = () =>
    void hub.api
      .get<VoiceInfo>("/voice")
      .then(setInfo)
      .catch(() => undefined)
  load()
  hub.on((event) => {
    if (event.type === "models.updated") load()
  })

  async function failure(response: Response) {
    const body = (await response.json().catch(() => undefined)) as { error?: { message?: string } } | undefined
    return new Error(body?.error?.message ?? `The request failed (${response.status}).`)
  }

  // Reading aloud. Sound goes through one audio context, started by the click that asked for it.
  const player: { context?: AudioContext; source?: AudioBufferSourceNode; run: number } = { run: 0 }

  function stop() {
    player.run += 1
    player.source?.stop()
    player.source = undefined
    setSpeaking(undefined)
  }

  async function fetchSpeech(text: string, voice?: Partial<VoiceSettings>) {
    const response = await client.fetch("/api/bunker/voice/speak", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text, ...voice }),
    })
    if (!response.ok) throw await failure(response)
    return response.arrayBuffer()
  }

  function play(context: AudioContext, sound: AudioBuffer) {
    return new Promise<void>((resolve) => {
      const source = context.createBufferSource()
      source.buffer = sound
      source.connect(context.destination)
      source.onended = () => resolve()
      player.source = source
      source.start()
    })
  }

  /** Reads text aloud, a few sentences at a time. `id` names what is being read, so its button can show Stop. */
  async function speak(id: string, markdown: string, voice?: Partial<VoiceSettings>) {
    stop()
    const mine = player.run
    const chunks = speechChunks(speakable(markdown))
    if (chunks.length === 0) return
    const context = (player.context ??= new AudioContext())
    await context.resume()
    setSpeaking(id)
    const queue = { next: fetchSpeech(chunks[0], voice) }
    for (const [index] of chunks.entries()) {
      const bytes = await queue.next.catch(() => undefined)
      if (mine !== player.run) return
      if (!bytes) break
      // The next piece is fetched while this one plays, so there is no gap between them.
      const following = chunks[index + 1]
      if (following) queue.next = fetchSpeech(following, voice)
      const sound = await context.decodeAudioData(bytes).catch(() => undefined)
      if (mine !== player.run) return
      if (sound) await play(context, sound)
      if (mine !== player.run) return
    }
    setSpeaking(undefined)
  }

  // Dictation. The microphone's sound is recorded by the browser, turned into a plain WAV file here, and sent
  // to the speech model on this Mac.
  const recorder: {
    media?: MediaRecorder
    stream?: MediaStream
    parts: Blob[]
    timer?: ReturnType<typeof setInterval>
  } = { parts: [] }

  function release() {
    clearInterval(recorder.timer)
    recorder.stream?.getTracks().forEach((track) => track.stop())
    recorder.stream = undefined
    recorder.media = undefined
  }

  /** Any sound the browser can open, as the WAV the speech model wants. */
  async function toWav(blob: Blob) {
    const context = new AudioContext()
    const decoded = await context.decodeAudioData(await blob.arrayBuffer()).finally(() => void context.close())
    const offline = new OfflineAudioContext(1, Math.max(1, Math.ceil(decoded.duration * RATE)), RATE)
    const source = offline.createBufferSource()
    source.buffer = decoded
    source.connect(offline.destination)
    source.start()
    const rendered = await offline.startRendering()
    return new Blob([encodeWav(rendered.getChannelData(0), RATE)], { type: "audio/wav" })
  }

  async function send(blob: Blob, name: string): Promise<Transcript> {
    const response = await client.fetch(`/api/bunker/voice/transcribe?${new URLSearchParams({ name })}`, {
      method: "POST",
      body: blob,
    })
    if (!response.ok) throw await failure(response)
    return (await response.json()) as Transcript
  }

  /** Starts recording. Rejects with words for the user when the microphone cannot be used. */
  async function listen() {
    if (listening() !== "off") return
    stop()
    if (!navigator.mediaDevices?.getUserMedia)
      throw new Error("This browser cannot record here. Open Bunker at http://127.0.0.1 or http://localhost.")
    const stream = await navigator.mediaDevices
      .getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } })
      .catch((cause: unknown) => {
        const name = cause instanceof DOMException ? cause.name : ""
        throw new Error(
          name === "NotFoundError"
            ? "No microphone was found."
            : "The microphone is blocked for this page. Allow it in the browser's site settings, then try again.",
        )
      })
    recorder.stream = stream
    recorder.parts = []
    const media = new MediaRecorder(stream)
    media.ondataavailable = (event) => {
      if (event.data.size > 0) recorder.parts.push(event.data)
    }
    recorder.media = media
    media.start()
    const began = Date.now()
    setSeconds(0)
    recorder.timer = setInterval(() => setSeconds(Math.round((Date.now() - began) / 1000)), 500)
    setListening("recording")
  }

  /** Stops recording and gives back what was said. With `keep` false the recording is thrown away. */
  async function finish(keep = true) {
    const media = recorder.media
    if (!media || listening() !== "recording") return ""
    const stopped = new Promise<void>((resolve) => (media.onstop = () => resolve()))
    media.stop()
    await stopped
    const blob = new Blob(recorder.parts, { type: media.mimeType })
    release()
    if (!keep || blob.size === 0) {
      setListening("off")
      return ""
    }
    setListening("transcribing")
    return toWav(blob)
      .then((wav) => send(wav, "dictation.wav"))
      .then((result) => result.text)
      .finally(() => setListening("off"))
  }

  /** The words of a recording the user chose. Formats the Mac can read go as they are; others are decoded here. */
  async function transcribe(file: File) {
    if (macAudio.test(file.name)) return send(file, file.name)
    return send(await toWav(file), "recording.wav")
  }

  async function saveSettings(patch: Partial<VoiceSettings>) {
    setInfo(await hub.api.put<VoiceInfo>("/voice/settings", patch))
  }

  onCleanup(() => {
    stop()
    release()
    void player.context?.close()
  })

  return { info, speaking, speak, stop, listening, seconds, listen, finish, transcribe, saveSettings, reload: load }
}

const Context = createContext<ReturnType<typeof createVoice>>()

export function VoiceProvider(props: ParentProps) {
  return <Context.Provider value={createVoice()}>{props.children}</Context.Provider>
}

export function useVoice() {
  const voice = useContext(Context)
  if (!voice) throw new Error("useVoice must be used inside VoiceProvider")
  return voice
}
