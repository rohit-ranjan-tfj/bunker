// The message box: text, attachments, file mentions, slash commands, and send or stop.

import { MenuV2 } from "@bunker/kit/v2/menu-v2"
import { createMemo, createResource, createSignal, For, Show, type JSX } from "solid-js"
import { laterChoices } from "./later"
import { isRecording } from "@/voice/speech"
import { useVoice } from "@/voice/voice"
import { bytes } from "@/lib/format"
import { Icon, type IconName } from "@/shell/icons"

/** A file sent with a message. Pictures and dropped files travel inline; mentions point at a file on disk. */
export type Attachment = {
  readonly id: string
  readonly name: string
  readonly uri: string
  readonly kind: "image" | "text" | "mention"
  readonly bytes?: number
}

/** Something the person can run by typing a slash. */
export type Command = {
  readonly name: string
  readonly description: string
  readonly icon?: IconName
  readonly run: () => void
}

const maxBytes = 20 * 1024 * 1024
const textExtensions =
  /\.(txt|md|markdown|csv|tsv|json|jsonl|ya?ml|toml|ini|log|xml|html?|css|scss|js|jsx|mjs|cjs|ts|tsx|py|rb|go|rs|java|kt|swift|c|h|cc|cpp|hpp|cs|php|sh|zsh|bash|sql|r|lua|tex|bib|env|conf|cfg|diff|patch|svelte|vue)$/i

function kindOf(file: File): "image" | "text" | undefined {
  if (file.type.startsWith("image/") && !file.type.includes("svg")) return "image"
  if (file.type.startsWith("text/") || file.type === "application/json" || textExtensions.test(file.name)) return "text"
  return undefined
}

function dataURL(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error ?? new Error("The file could not be read."))
    reader.readAsDataURL(file)
  })
}

type Popup =
  | { readonly type: "command"; readonly query: string }
  | { readonly type: "mention"; readonly query: string; readonly start: number }

export function Composer(props: {
  busy: boolean
  placeholder: string
  /** Controls shown under the text, on the left: model, thinking, folder. */
  tools?: JSX.Element
  disabled?: string
  autofocus?: boolean
  /** Whether the chosen model can look at pictures. */
  vision?: boolean
  commands?: Command[]
  /** Finds files in the working folder for an @ mention. Absent where there is no folder to search. */
  findFiles?: (query: string) => Promise<{ name: string; uri: string }[]>
  onSend: (text: string, files: Attachment[]) => Promise<boolean>
  /**
   * Queues the text to be worked on by itself at a time, and answers with what to tell the user. Absent where
   * that makes no sense, such as in the middle of a conversation.
   */
  onLater?: (text: string, at: Date) => Promise<string>
  onStop: () => void
}) {
  const [text, setText] = createSignal("")
  const [files, setFiles] = createSignal<Attachment[]>([])
  const [note, setNote] = createSignal<string>()
  const [dragging, setDragging] = createSignal(false)
  const [popup, setPopup] = createSignal<Popup>()
  const [cursor, setCursor] = createSignal(0)
  const [hearing, setHearing] = createSignal<string>()
  const [queued, setQueued] = createSignal<string>()
  const voice = useVoice()
  let input: HTMLTextAreaElement | undefined
  let picker: HTMLInputElement | undefined

  function resize() {
    if (!input) return
    input.style.height = "auto"
    input.style.height = `${Math.min(input.scrollHeight, 260)}px`
  }

  /** Puts words where the caret is, with a space on either side where one is needed. */
  function insert(words: string) {
    const said = words.trim()
    if (!said) return
    const at = input?.selectionStart ?? text().length
    const before = text().slice(0, at)
    const after = text().slice(input?.selectionEnd ?? at)
    const lead = before && !/\s$/.test(before) ? " " : ""
    const trail = after && !/^\s/.test(after) ? " " : ""
    setText(`${before}${lead}${said}${trail}${after}`)
    queueMicrotask(() => {
      resize()
      input?.focus()
      const caret = before.length + lead.length + said.length
      input?.setSelectionRange(caret, caret)
    })
  }

  /** The microphone button: the first press starts recording, the second writes what was said into the box. */
  async function dictate() {
    setNote(undefined)
    if (voice.listening() === "transcribing") return
    const work = voice.listening() === "recording" ? voice.finish().then(insert) : voice.listen()
    await work.catch((cause: unknown) => setNote(cause instanceof Error ? cause.message : String(cause)))
  }

  /** A recording becomes its words, attached as a text file the model can read. */
  async function hear(file: File): Promise<Attachment[]> {
    if (!voice.info()?.listen) {
      setNote(`${file.name} was not attached: transcribing recordings needs the speech-to-text model from Models.`)
      return []
    }
    setHearing(file.name)
    const result = await voice
      .transcribe(file)
      .catch((cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause))))
      .finally(() => setHearing(undefined))
    if (result instanceof Error || !result.text) {
      setNote(`${file.name} was not attached: ${result instanceof Error ? result.message : "nothing was said in it."}`)
      return []
    }
    const words = new TextEncoder().encode(`Transcript of the recording ${file.name}:\n\n${result.text}\n`)
    const uri = `data:text/plain;charset=utf-8;base64,${btoa(Array.from(words, (byte) => String.fromCharCode(byte)).join(""))}`
    const name = `${file.name.replace(/\.[^.]+$/, "")} transcript.txt`
    return [{ id: crypto.randomUUID(), name, uri, kind: "text", bytes: words.length }]
  }

  async function add(list: File[]) {
    setNote(undefined)
    const recordings = list.filter((file) => !kindOf(file) && isRecording(file))
    const heard: Attachment[] = []
    for (const file of recordings) heard.push(...(await hear(file)))
    if (heard.length > 0) setFiles((current) => [...current, ...heard])
    const accepted = list
      .filter((file) => !recordings.includes(file))
      .flatMap((file) => {
        const kind = kindOf(file)
        if (!kind) {
          setNote(`${file.name} was not attached: only pictures, text files and recordings can be sent for now.`)
          return []
        }
        if (file.size > maxBytes) {
          setNote(`${file.name} was not attached: it is larger than ${bytes(maxBytes)}.`)
          return []
        }
        return [{ file, kind }]
      })
    const read = await Promise.all(
      accepted.map(async ({ file, kind }): Promise<Attachment[]> => {
        const uri = await dataURL(file).catch(() => undefined)
        if (!uri) return []
        return [{ id: crypto.randomUUID(), name: file.name || "pasted picture", uri, kind, bytes: file.size }]
      }),
    )
    setFiles((current) => [...current, ...read.flat()])
  }

  const blind = () => props.vision === false && files().some((file) => file.kind === "image")
  const ready = () => (text().trim().length > 0 || files().length > 0) && !props.disabled

  // Only words can wait: a picture or a file would have to be kept somewhere until then.
  const canWait = () =>
    props.onLater !== undefined && text().trim().length > 0 && files().length === 0 && !props.disabled

  async function later(at: Date) {
    const value = text().trim()
    if (!props.onLater || !value) return
    setNote(undefined)
    setText("")
    queueMicrotask(resize)
    const told = await props.onLater(value, at).catch((cause: unknown) => {
      setText(value)
      queueMicrotask(resize)
      setNote(cause instanceof Error ? cause.message : String(cause))
      return undefined
    })
    setQueued(told)
  }

  async function submit() {
    const value = text().trim()
    const attached = files()
    if (!ready()) return
    setQueued(undefined)
    setText("")
    setFiles([])
    setPopup(undefined)
    queueMicrotask(resize)
    const sent = await props.onSend(value || "See the attached files.", attached)
    if (sent) return
    setText(value)
    setFiles(attached)
    queueMicrotask(resize)
  }

  // The popup follows the text before the caret: a leading slash lists commands, an @ word lists files.
  function track() {
    if (!input) return
    const before = input.value.slice(0, input.selectionStart)
    const command = /^\/([a-z]*)$/i.exec(before)
    if (command && props.commands?.length) {
      setPopup({ type: "command", query: command[1].toLowerCase() })
      setCursor(0)
      return
    }
    const mention = /(^|\s)@([^\s@]*)$/.exec(before)
    if (mention && props.findFiles) {
      setPopup({ type: "mention", query: mention[2], start: before.length - mention[2].length - 1 })
      setCursor(0)
      return
    }
    setPopup(undefined)
  }

  const commands = createMemo(() => {
    const state = popup()
    if (state?.type !== "command") return []
    return (props.commands ?? []).filter((command) => command.name.startsWith(state.query))
  })
  const [found] = createResource(
    () => {
      const state = popup()
      return state?.type === "mention" ? state.query : undefined
    },
    (query) => props.findFiles?.(query).catch(() => []) ?? [],
  )
  const mentions = () => (popup()?.type === "mention" ? (found.latest ?? []) : [])
  const count = () => (popup()?.type === "command" ? commands().length : mentions().length)

  function runCommand(command: Command) {
    setText("")
    setPopup(undefined)
    queueMicrotask(resize)
    command.run()
    input?.focus()
  }

  function pickMention(file: { name: string; uri: string }) {
    const state = popup()
    if (state?.type !== "mention" || !input) return
    const end = input.selectionStart
    const next = `${text().slice(0, state.start)}@${file.name} ${text().slice(end)}`
    setText(next)
    setFiles((current) =>
      current.some((item) => item.uri === file.uri)
        ? current
        : [...current, { id: crypto.randomUUID(), name: file.name, uri: file.uri, kind: "mention" }],
    )
    setPopup(undefined)
    const caret = state.start + file.name.length + 2
    queueMicrotask(() => {
      input?.focus()
      input?.setSelectionRange(caret, caret)
      resize()
    })
  }

  function choose(index: number) {
    const state = popup()
    if (state?.type === "command") {
      const command = commands()[index]
      if (command) runCommand(command)
      return
    }
    const file = mentions()[index]
    if (file) pickMention(file)
  }

  function onKeyDown(event: KeyboardEvent) {
    if (popup() && count() > 0) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault()
        setCursor((value) => (value + (event.key === "ArrowDown" ? 1 : -1) + count()) % count())
        return
      }
      if ((event.key === "Enter" && !event.shiftKey && !event.isComposing) || event.key === "Tab") {
        event.preventDefault()
        choose(cursor())
        return
      }
    }
    if (event.key === "Escape" && popup()) {
      event.preventDefault()
      setPopup(undefined)
      return
    }
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return
    event.preventDefault()
    void submit()
  }

  return (
    <form
      class="bk-composer"
      onSubmit={(event) => {
        event.preventDefault()
        void submit()
      }}
    >
      <div
        class="bk-composer-box"
        classList={{ "bk-dragging": dragging() }}
        onClick={() => input?.focus()}
        onDragOver={(event) => {
          if (!event.dataTransfer?.types.includes("Files")) return
          event.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          setDragging(false)
          const dropped = [...(event.dataTransfer?.files ?? [])]
          if (dropped.length === 0) return
          event.preventDefault()
          void add(dropped)
        }}
      >
        <Show when={popup() && count() > 0}>
          <div class="bk-suggest" role="listbox" aria-label={popup()?.type === "command" ? "Commands" : "Files"}>
            <Show
              when={popup()?.type === "command"}
              fallback={
                <For each={mentions()}>
                  {(file, index) => (
                    <button
                      type="button"
                      role="option"
                      aria-selected={cursor() === index()}
                      class="bk-suggest-row"
                      onMouseEnter={() => setCursor(index())}
                      onMouseDown={(event) => {
                        event.preventDefault()
                        pickMention(file)
                      }}
                    >
                      <Icon name="file" size={14} />
                      <span class="bk-truncate">{file.name}</span>
                    </button>
                  )}
                </For>
              }
            >
              <For each={commands()}>
                {(command, index) => (
                  <button
                    type="button"
                    role="option"
                    aria-selected={cursor() === index()}
                    class="bk-suggest-row"
                    onMouseEnter={() => setCursor(index())}
                    onMouseDown={(event) => {
                      event.preventDefault()
                      runCommand(command)
                    }}
                  >
                    <Icon name={command.icon ?? "command"} size={14} />
                    <span class="bk-suggest-name">/{command.name}</span>
                    <span class="bk-suggest-hint bk-truncate">{command.description}</span>
                  </button>
                )}
              </For>
            </Show>
          </div>
        </Show>

        <Show when={files().length > 0}>
          <ul class="bk-attachments" aria-label="Attached files" onClick={(event) => event.stopPropagation()}>
            <For each={files()}>
              {(file) => (
                <li class="bk-attachment" data-kind={file.kind}>
                  <Show when={file.kind === "image"} fallback={<Icon name="file" size={14} />}>
                    <img src={file.uri} alt="" />
                  </Show>
                  <span class="bk-truncate" title={file.name}>
                    {file.name}
                  </span>
                  <button
                    type="button"
                    class="bk-attachment-remove"
                    aria-label={`Remove ${file.name}`}
                    onClick={() => setFiles((current) => current.filter((item) => item.id !== file.id))}
                  >
                    <Icon name="close" size={11} />
                  </button>
                </li>
              )}
            </For>
          </ul>
        </Show>

        <textarea
          ref={(element) => {
            input = element
            if (props.autofocus) queueMicrotask(() => element.focus())
          }}
          rows={1}
          placeholder={props.disabled ?? props.placeholder}
          aria-label="Message"
          value={text()}
          onInput={(event) => {
            setText(event.currentTarget.value)
            resize()
            track()
          }}
          onClick={track}
          onKeyUp={(event) => {
            if (event.key === "ArrowLeft" || event.key === "ArrowRight") track()
          }}
          onBlur={() => setPopup(undefined)}
          onPaste={(event) => {
            const pasted = [...(event.clipboardData?.files ?? [])]
            if (pasted.length === 0) return
            event.preventDefault()
            void add(pasted)
          }}
          onKeyDown={onKeyDown}
        />
        <div class="bk-composer-bar" onClick={(event) => event.stopPropagation()}>
          <button
            type="button"
            class="bk-icon-button"
            aria-label="Attach pictures, text files or recordings"
            title="Attach pictures, text files or recordings"
            onClick={() => picker?.click()}
          >
            <Icon name="attach" />
          </button>
          <Show when={voice.info()?.listen}>
            <button
              type="button"
              class="bk-icon-button bk-mic"
              data-state={voice.listening()}
              aria-label={voice.listening() === "recording" ? "Stop and write what I said" : "Dictate"}
              aria-pressed={voice.listening() === "recording"}
              title={
                voice.listening() === "recording"
                  ? "Stop and write what I said"
                  : "Dictate. Your voice is turned into text on this Mac."
              }
              disabled={voice.listening() === "transcribing"}
              onClick={() => void dictate()}
            >
              <Show when={voice.listening() !== "transcribing"} fallback={<span class="bk-spinner" />}>
                <Icon name="mic" />
              </Show>
              <Show when={voice.listening() === "recording"}>
                <span class="bk-mic-time">
                  {Math.floor(voice.seconds() / 60)}:{String(voice.seconds() % 60).padStart(2, "0")}
                </span>
              </Show>
            </button>
          </Show>
          <input
            ref={picker}
            type="file"
            multiple
            hidden
            onChange={(event) => {
              void add([...(event.currentTarget.files ?? [])])
              event.currentTarget.value = ""
            }}
          />
          <div class="bk-composer-tools">{props.tools}</div>
          <Show when={canWait()}>
            <MenuV2 gutter={6} placement="top-end">
              <MenuV2.Trigger class="bk-icon-button" aria-label="Send later" title="Send later">
                <Icon name="clock" />
              </MenuV2.Trigger>
              <MenuV2.Portal>
                <MenuV2.Content>
                  <MenuV2.Group>
                    <MenuV2.GroupLabel>Work on it later, answer in the Inbox</MenuV2.GroupLabel>
                    <For each={laterChoices()}>
                      {(choice) => <MenuV2.Item onSelect={() => void later(choice.at)}>{choice.label}</MenuV2.Item>}
                    </For>
                  </MenuV2.Group>
                </MenuV2.Content>
              </MenuV2.Portal>
            </MenuV2>
          </Show>
          <Show
            when={props.busy && !ready()}
            fallback={
              <button type="submit" class="bk-send" disabled={!ready()} aria-label="Send">
                <Icon name="send" />
              </button>
            }
          >
            <button type="button" class="bk-send" data-variant="stop" onClick={props.onStop} aria-label="Stop">
              <Icon name="stop" />
            </button>
          </Show>
        </div>
      </div>
      <Show
        when={
          note() ??
          (hearing() ? `Writing out what is said in ${hearing()}…` : undefined) ??
          (voice.listening() === "recording"
            ? "Listening. Press the microphone again when you are done."
            : undefined) ??
          (blind() ? "This model cannot look at pictures. Pick one marked Vision to use them." : undefined)
        }
        fallback={
          <p class="bk-composer-note" role={queued() ? "status" : undefined}>
            {queued() ?? "Runs on this Mac. Small models make mistakes; check what matters."}
          </p>
        }
      >
        {(message) => (
          <p class="bk-composer-note" data-tone="warning" role="status">
            {message()}
          </p>
        )}
      </Show>
    </form>
  )
}
