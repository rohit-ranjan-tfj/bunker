// The message box: text, attachments, file mentions, slash commands, and send or stop.

import { createMemo, createResource, createSignal, For, Show, type JSX } from "solid-js"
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
  onStop: () => void
}) {
  const [text, setText] = createSignal("")
  const [files, setFiles] = createSignal<Attachment[]>([])
  const [note, setNote] = createSignal<string>()
  const [dragging, setDragging] = createSignal(false)
  const [popup, setPopup] = createSignal<Popup>()
  const [cursor, setCursor] = createSignal(0)
  let input: HTMLTextAreaElement | undefined
  let picker: HTMLInputElement | undefined

  function resize() {
    if (!input) return
    input.style.height = "auto"
    input.style.height = `${Math.min(input.scrollHeight, 260)}px`
  }

  async function add(list: File[]) {
    setNote(undefined)
    const accepted = list.flatMap((file) => {
      const kind = kindOf(file)
      if (!kind) {
        setNote(`${file.name} was not attached: only pictures and text files can be sent for now.`)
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

  async function submit() {
    const value = text().trim()
    const attached = files()
    if (!ready()) return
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
            aria-label="Attach pictures or text files"
            title="Attach pictures or text files"
            onClick={() => picker?.click()}
          >
            <Icon name="attach" />
          </button>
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
          note() ?? (blind() ? "This model cannot look at pictures. Pick one marked Vision to use them." : undefined)
        }
        fallback={<p class="bk-composer-note">Runs on this Mac. Small models make mistakes; check what matters.</p>}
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
