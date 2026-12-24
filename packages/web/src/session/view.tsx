// One conversation in a session pane: header, transcript, what it is waiting on, and the message box.
// With no session open it is the pane's start screen.

import { DataProvider as TranscriptProvider } from "@bunker/session-ui/context"
import { SessionTurn } from "@bunker/session-ui/session-turn"
import { createEffect, createMemo, createSignal, For, on, Show } from "solid-js"
import { useHub, type LocalModel } from "@/hub/store"
import { describeError, seconds, speed, tildePath } from "@/lib/format"
import { useClient } from "@/server/client"
import { useData } from "@/server/data"
import { Icon } from "@/shell/icons"
import { paneAgent, paneInfo } from "@/shell/panes"
import { navigate, route, type SessionPane } from "@/shell/route"
import { useVoice } from "@/voice/voice"
import { findArtifacts, shownInline } from "./artifacts"
import "./embeds"
import "./tools"
import { Composer, type Attachment, type Command } from "./composer"
import { Docks, whileCreating } from "./docks"
import { FolderPicker } from "./folder-picker"
import { queuedNote, whenText } from "./later"
import { createModelChoice, providerID } from "./model"
import { ModelPicker } from "./model-picker"
import { Workbench, type WorkbenchTab } from "./workbench"

const starters: Record<SessionPane, readonly string[]> = {
  chat: [
    "Explain how a heat pump works, simply",
    "Draft a polite email declining a meeting",
    "Give me a 20-minute workout with no equipment",
    "Compare SQLite and Postgres for a small app",
  ],
  work: [
    "List what is in this folder and what each file is for",
    "Summarise every document here in one paragraph each",
    "Find the notes that mention deadlines",
    "Analyse the spreadsheet here and chart what stands out",
  ],
  code: [
    "Explain how this project is organised",
    "Find where the app starts and trace the first request",
    "List the TODO and FIXME comments by file",
    "Suggest three small cleanups, do not change anything yet",
  ],
  maintain: [
    "Which models are installed, and is there a newer Qwen that fits this Mac?",
    "Find a small model that is good at coding and tell me its exact name",
    "Add the model you just found to Bunker's own picks",
    "Change the Chat start screen heading to say hello",
  ],
}

const headings: Record<SessionPane, string> = {
  chat: "What is on your mind?",
  work: "What should get done?",
  code: "What are we building?",
  maintain: "What should change in Bunker?",
}

export function SessionView(props: { onToggleSidebar: () => void }) {
  const client = useClient()
  const data = useData()
  const hub = useHub()
  const voice = useVoice()
  const pane = () => route().pane as SessionPane
  const sessionID = () => route().id
  const session = createMemo(() => {
    const id = sessionID()
    return id ? data.session.get(id) : undefined
  })
  const choice = createModelChoice(hub, pane, session)
  const [error, setError] = createSignal<string>()
  // The folder a new Work or Code session will start in; each pane remembers its last one.
  const folderKey = () => `bunker.folder.${pane()}`
  const [picked, setPicked] = createSignal<Record<string, string | undefined>>({})
  const folder = () => picked()[pane()] ?? localStorage.getItem(folderKey()) ?? undefined
  const [choosing, setChoosing] = createSignal(false)
  // The side panel with changes and files, for the panes that work in a folder.
  // On a narrow window the panel covers the conversation, so it never starts open there.
  const saved = localStorage.getItem("bunker.workbench")
  const [bench, setBench] = createSignal<{ open: boolean; tab: WorkbenchTab }>(
    saved
      ? {
          ...(JSON.parse(saved) as { open: boolean; tab: WorkbenchTab }),
          ...(window.innerWidth < 1240 ? { open: false } : {}),
        }
      : { open: false, tab: "changes" },
  )
  const [changed, setChanged] = createSignal(0)
  function updateBench(next: Partial<{ open: boolean; tab: WorkbenchTab }>) {
    setBench((value) => ({ ...value, ...next }))
    localStorage.setItem("bunker.workbench", JSON.stringify(bench()))
  }
  const benchOpen = () => bench().open && (pane() !== "chat" || artifacts().length > 0)
  // On a narrow window the panel covers the conversation, so moving to another one puts it away.
  createEffect(
    on(
      () => `${pane()}:${sessionID() ?? ""}`,
      () => {
        if (window.innerWidth < 1240 && bench().open) setBench((value) => ({ ...value, open: false }))
      },
      { defer: true },
    ),
  )
  function chooseFolder(next: string) {
    localStorage.setItem(folderKey(), next)
    setPicked((value) => ({ ...value, [pane()]: next }))
    setChoosing(false)
  }
  let scroller: HTMLDivElement | undefined

  data.watch(sessionID)

  createEffect(
    on(sessionID, (id) => {
      setError(undefined)
      if (!id) return
      void data.session.sync(id).catch(() => undefined)
      void data.session.message.sync(id).catch(() => undefined)
      void data.session.pending.sync(id).catch(() => undefined)
    }),
  )

  const messages = createMemo(() => {
    const id = sessionID()
    return id ? (data.view.message[id] ?? []) : []
  })
  const turns = createMemo(() => messages().filter((message) => message.role === "user"))
  const status = createMemo(() => {
    const id = sessionID()
    return id ? data.view.session_status[id] : undefined
  })
  const busy = createMemo(() => status()?.type === "busy")
  const pending = createMemo(() => {
    const id = sessionID()
    return id ? data.session.pending.list(id).flatMap((item) => (item.type === "user" ? [item] : [])) : []
  })
  const directory = () => session()?.location.directory ?? fixedFolder() ?? folder() ?? hub.status.folders.work
  // Chat has its own folder and Maintain works in Bunker's source; the other panes let the user choose.
  const fixedFolder = () =>
    pane() === "chat" ? hub.status.folders.chat : pane() === "maintain" ? hub.status.folders.source : undefined
  const home = () => hub.status.userHome
  const loading = createMemo(() => {
    const state = hub.engines()?.loading
    return state && state.id === choice.current()?.id ? state : undefined
  })
  const lastUsage = createMemo(() => {
    const usage = hub.usage()
    return usage && usage.sessionID === sessionID() && usage.kind === "primary" ? usage : undefined
  })

  // What this conversation made that can be looked at: it opens beside the conversation as it appears.
  const artifacts = createMemo(() => findArtifacts(messages(), data.view.part, directory()))
  const [shown, setShown] = createSignal<string>()
  const known = { session: undefined as string | undefined, ids: new Set<string>() }
  createEffect(() => {
    const id = sessionID()
    const list = artifacts()
    const fresh = list.filter((item) => !known.ids.has(item.id))
    const sameSession = known.session === id
    known.session = id
    known.ids = new Set(list.map((item) => item.id))
    // Only what appears while the reader is here opens by itself, and only where there is room beside the text.
    if (!sameSession || fresh.length === 0 || !busy()) return
    setShown(fresh.at(-1)?.id)
    // Diagrams, drawings and pictures are already in the conversation; only a page or a document needs the room.
    if (fresh.every((item) => shownInline.includes(item.kind))) return
    if (window.innerWidth >= 1100) updateBench({ open: true, tab: "preview" })
  })
  function showPreview() {
    const open = benchOpen() && (pane() === "chat" || bench().tab === "preview")
    updateBench(open ? { open: false } : { open: true, tab: "preview" })
  }

  // Follow the newest output while the reader is already at the bottom.
  createEffect(() => {
    messages().length
    pending().length
    const last = messages().at(-1)
    if (last) (data.view.part[last.id] ?? []).forEach((part) => ("text" in part ? part.text.length : 0))
    if (!scroller) return
    const nearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 200
    if (nearBottom) queueMicrotask(() => scroller?.scrollTo({ top: scroller.scrollHeight }))
  })
  createEffect(on(sessionID, () => queueMicrotask(() => scroller?.scrollTo({ top: scroller.scrollHeight }))))

  async function create() {
    const model = choice.current()
    const created = data.session.create({
      agent: paneAgent[pane()],
      location: { directory: directory() },
      ...(model ? { model: { providerID, id: model.id } } : {}),
    })
    whileCreating(created.id, created.request)
    navigate({ pane: pane(), id: created.id }, { replace: true })
    return created.request
      .then((info) => info.id)
      .catch((cause: unknown) => {
        navigate({ pane: pane() }, { replace: true })
        setError(describeError(cause))
        return undefined
      })
  }

  async function send(text: string, attached: Attachment[] = []) {
    setError(undefined)
    const id = sessionID() ?? (await create())
    if (!id) return false
    const files = attached.map((file) => ({
      uri: file.uri,
      name: file.name,
      source: file.kind === "mention" ? ({ type: "uri", uri: file.uri } as const) : ({ type: "inline" } as const),
    }))
    return data.session
      .prompt({ sessionID: id, text, ...(files.length > 0 ? { files } : {}) })
      .then(() => true)
      .catch((cause: unknown) => {
        setError(describeError(cause))
        return false
      })
  }

  /** Hands the message to the schedule: it is worked on at that time, in a conversation of its own. */
  async function later(text: string, at: Date) {
    const agent = paneAgent[pane()]
    await hub.api.post("/automations", {
      when: whenText(at),
      action: {
        type: "prompt",
        agent,
        prompt: text,
        ...(pane() === "chat" ? {} : { directory: directory() }),
        ...(choice.current() ? { model: choice.current()?.id } : {}),
        // A night's worth: this is for models too slow to wait for.
        minutes: 480,
      },
    })
    return queuedNote(at)
  }

  function stop() {
    const id = sessionID()
    if (id) void client.api.session.interrupt({ sessionID: id }).catch(() => undefined)
  }

  function pick(model: LocalModel) {
    choice.remember(model.id)
    const id = sessionID()
    if (!id) return
    void client.api.session
      .switchModel({ sessionID: id, model: { providerID, id: model.id } })
      .then(() => data.session.sync(id))
      .catch((cause: unknown) => setError(describeError(cause)))
  }

  // Left on automatic, Chat answers at once and Work and Code think first. The chip shows what will happen
  // here and flips it for this model.
  const thinkingOn = () => {
    const setting = choice.current()?.settings.thinking ?? "auto"
    return setting === "on" || (setting === "auto" && pane() !== "chat")
  }
  function toggleThinking() {
    const model = choice.current()
    if (!model) return
    void hub
      .updateModel(model.id, { thinking: thinkingOn() ? "off" : "on" })
      .catch((cause: unknown) => setError(describeError(cause)))
  }

  const commands = createMemo<Command[]>(() => {
    const id = sessionID()
    const inFolder = pane() !== "chat"
    return [
      { name: "new", description: "Start a new conversation", icon: "plus", run: () => navigate({ pane: pane() }) },
      ...(id
        ? [
            {
              name: "compact",
              description: "Summarise the conversation so far to free up room",
              icon: "sparkle",
              run: () =>
                void client.api.session
                  .compact({ sessionID: id })
                  .catch((cause: unknown) => setError(describeError(cause))),
            } satisfies Command,
          ]
        : []),
      ...(choice.current()?.reasoning
        ? [
            {
              name: "think",
              description: thinkingOn() ? "Turn thinking off for this model" : "Turn thinking on for this model",
              icon: "brain",
              run: toggleThinking,
            } satisfies Command,
          ]
        : []),
      ...(inFolder
        ? [
            {
              name: "changes",
              description: "Show what the last request changed, and undo it",
              icon: "panel",
              run: () => updateBench({ open: true, tab: "changes" }),
            } satisfies Command,
            {
              name: "files",
              description: "Browse the files in this folder",
              icon: "folder",
              run: () => updateBench({ open: true, tab: "files" }),
            } satisfies Command,
            ...(pane() === "code" || pane() === "maintain"
              ? [
                  {
                    name: "terminal",
                    description: "Open a shell in this folder",
                    icon: "terminal",
                    run: () => updateBench({ open: true, tab: "terminal" }),
                  } satisfies Command,
                ]
              : []),
          ]
        : []),
      ...(inFolder && !id
        ? [
            {
              name: "folder",
              description: "Choose the folder to work in",
              icon: "folder",
              run: () => setChoosing(true),
            } satisfies Command,
          ]
        : []),
      {
        name: "models",
        description: "Download, tune or remove models",
        icon: "library",
        run: () => navigate({ pane: "library" }),
      },
    ]
  })

  function findFiles(query: string) {
    const root = directory()
    return client.api.file
      .find({ location: { directory: root }, query, type: "file", limit: 8 })
      .then((result) =>
        result.data.map((entry) => ({ name: entry.path, uri: new URL(`file://${root}/${entry.path}`).href })),
      )
  }

  const tools = () => (
    <>
      <ModelPicker current={choice.current()} onPick={pick} />
      <Show when={choice.current()?.reasoning}>
        <button
          type="button"
          class="bk-chip"
          data-quiet=""
          aria-pressed={thinkingOn()}
          onClick={toggleThinking}
          title="Thinking first gives better answers to hard questions, and slower replies"
        >
          <Icon name="brain" size={14} />
          {thinkingOn() ? "Thinking: on" : "Thinking: off"}
        </button>
      </Show>
      <Show when={pane() !== "chat"}>
        <Show
          when={!sessionID() && pane() !== "maintain"}
          fallback={
            <span class="bk-chip" data-static="" title={directory()}>
              <Icon name="folder" size={14} />
              <span class="bk-truncate">{tildePath(directory(), home())}</span>
            </span>
          }
        >
          <button
            type="button"
            class="bk-chip"
            data-quiet=""
            title={`Working in ${directory()}. Click to choose another folder.`}
            onClick={() => setChoosing(true)}
          >
            <Icon name="folder" size={14} />
            <span class="bk-truncate">{tildePath(directory(), home())}</span>
            <Icon name="chevron" size={12} />
          </button>
        </Show>
      </Show>
    </>
  )

  return (
    <>
      <header class="bk-header">
        <button type="button" class="bk-icon-button" aria-label="Toggle sidebar" onClick={props.onToggleSidebar}>
          <Icon name="sidebar" />
        </button>
        <h1 class="bk-header-title bk-truncate">
          {sessionID() ? session()?.title?.trim() || "Untitled" : paneInfo(pane()).label}
        </h1>
        <span class="bk-grow" />
        <Show when={loading()}>
          <span class="bk-header-note" role="status">
            <span class="bk-spinner" aria-hidden="true" /> Loading {choice.current()?.name}
          </span>
        </Show>
        <Show when={!loading() && lastUsage()} keyed>
          {(usage) => (
            <span class="bk-header-note" title="Speed of the last reply">
              <Icon name="bolt" size={14} />
              {speed(usage.tokensPerSecond) ?? "—"}
              <Show when={usage.firstTokenMs !== undefined}> · first word {seconds(usage.firstTokenMs ?? 0)}</Show>
            </span>
          )}
        </Show>
        <Show when={artifacts().length > 0}>
          <button
            type="button"
            class="bk-chip"
            data-quiet=""
            aria-pressed={benchOpen() && (pane() === "chat" || bench().tab === "preview")}
            title="Pages, drawings, diagrams and pictures made in this conversation"
            onClick={showPreview}
          >
            <Icon name="eye" size={14} />
            {artifacts().length === 1 ? "Preview" : `Previews · ${artifacts().length}`}
          </button>
        </Show>
        <Show when={pane() !== "chat"}>
          <button
            type="button"
            class="bk-icon-button bk-bench-toggle"
            aria-label="Changes and files"
            aria-pressed={benchOpen()}
            title="Changes and files"
            onClick={() => updateBench({ open: !bench().open })}
          >
            <Icon name="panel" />
            <Show when={changed() > 0 && !benchOpen()}>
              <span class="bk-count">{changed()}</span>
            </Show>
          </button>
        </Show>
      </header>

      <div class="bk-body">
        <div class="bk-column">
          <Show
            when={sessionID()}
            fallback={
              <div class="bk-start">
                <div class="bk-start-inner">
                  <h2>{headings[pane()]}</h2>
                  <p>{paneInfo(pane()).summary} Everything runs on this Mac.</p>
                  <div class="bk-starters">
                    <For each={starters[pane()]}>
                      {(text) => (
                        <button type="button" class="bk-starter" onClick={() => void send(text)}>
                          {text}
                        </button>
                      )}
                    </For>
                  </div>
                </div>
              </div>
            }
            keyed
          >
            {(id) => (
              <div class="bk-transcript" ref={scroller}>
                <div class="bk-transcript-inner">
                  <TranscriptProvider
                    data={data.view}
                    directory={directory()}
                    sessionID={id}
                    modelName={(_, modelID) => {
                      const model = hub.model(modelID)
                      return model ? [model.name, model.quant].filter(Boolean).join(" ") : undefined
                    }}
                    speech={
                      voice.info()?.speak
                        ? {
                            speaking: voice.speaking,
                            speak: (part, words) => void voice.speak(part, words),
                            stop: voice.stop,
                          }
                        : undefined
                    }
                  >
                    <For each={turns()}>
                      {(message) => (
                        <SessionTurn sessionID={id} messageID={message.id} status={status()} showReasoningSummaries />
                      )}
                    </For>
                  </TranscriptProvider>
                  <For each={pending()}>{(item) => <div class="bk-pending">{item.payload.text}</div>}</For>
                </div>
              </div>
            )}
          </Show>

          <div class="bk-bottom">
            <Show when={error()}>
              <div class="bk-error" role="alert">
                <span>{error()}</span>
                <button type="button" class="bk-icon-button" aria-label="Dismiss" onClick={() => setError(undefined)}>
                  <Icon name="close" size={14} />
                </button>
              </div>
            </Show>
            <Show when={sessionID()} keyed>
              {(id) => <Docks sessionID={id} />}
            </Show>
            <Composer
              busy={busy()}
              autofocus
              placeholder={sessionID() ? "Reply" : `Message Bunker`}
              disabled={hub.chatModels().length === 0 ? "Install a model in Models to start" : undefined}
              tools={tools()}
              vision={choice.current()?.vision}
              commands={commands()}
              findFiles={pane() === "chat" ? undefined : findFiles}
              onSend={send}
              onLater={!sessionID() && pane() !== "maintain" ? later : undefined}
              onStop={stop}
            />
          </div>
        </div>
        <Show when={benchOpen()}>
          <Workbench
            session={session()}
            directory={directory()}
            home={home()}
            stamp={`${messages().length}:${busy()}:${session()?.revert?.messageID ?? ""}`}
            busy={busy()}
            lastRequestID={turns().at(-1)?.id}
            tab={bench().tab}
            terminal={pane() === "code" || pane() === "maintain"}
            folder={pane() !== "chat"}
            artifacts={artifacts()}
            shown={shown()}
            onShow={setShown}
            onTab={(tab) => updateBench({ tab })}
            onClose={() => updateBench({ open: false })}
            onCount={setChanged}
          />
        </Show>
      </div>
      <Show when={choosing()}>
        <FolderPicker current={directory()} onPick={chooseFolder} onClose={() => setChoosing(false)} />
      </Show>
    </>
  )
}
