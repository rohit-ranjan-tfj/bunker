// Knowledge: the folders and old conversations Bunker can search, and the short list of things it remembers
// about you. Everything here stays on this Mac; a small search model reads the files once and again when they
// change.

import type { KnowledgeInfo, KnowledgeSearch, KnowledgeSource, Memory } from "@bunker/hub/api"
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { useHub } from "@/hub/store"
import { count, describeError, folderName, shortDate, tildePath } from "@/lib/format"
import { useClient } from "@/server/client"
import { FolderPicker } from "@/session/folder-picker"
import { Icon } from "@/shell/icons"
import { navigate } from "@/shell/route"
import { ReferenceSection } from "./reference"

const since = (time: number | undefined, now = Date.now()) => {
  if (!time) return "never"
  const minutes = Math.round((now - time) / 60_000)
  if (minutes < 1) return "just now"
  if (minutes < 60) return `${minutes} min ago`
  if (minutes < 60 * 24) return `${Math.round(minutes / 60)} h ago`
  return shortDate(time)
}

const plural = (value: number, one: string, many: string) => `${count(value)} ${value === 1 ? one : many}`

/** Loads what the hub knows and keeps it current while the component is on screen. */
function useKnowledge() {
  const hub = useHub()
  const [info, setInfo] = createSignal<KnowledgeInfo>()
  const [problem, setProblem] = createSignal<string>()
  const reading = { busy: false, again: false }
  function load() {
    if (reading.busy) {
      reading.again = true
      return
    }
    reading.busy = true
    void hub.api
      .get<KnowledgeInfo>("/knowledge")
      .then(setInfo)
      .catch((cause: unknown) => setProblem(describeError(cause)))
      .finally(() => {
        reading.busy = false
        if (!reading.again) return
        reading.again = false
        load()
      })
  }
  load()
  hub.on((event) => {
    if (event.type === "knowledge.updated" || event.type === "models.updated") load()
  })
  /** Runs a request that answers with the new state, and shows what went wrong if it fails. */
  const apply = (work: Promise<KnowledgeInfo>) =>
    work.then(
      (next) => {
        setProblem(undefined)
        setInfo(next)
        return true
      },
      (cause: unknown) => {
        setProblem(describeError(cause))
        return false
      },
    )
  return { info, problem, setProblem, apply, load }
}

/** A passing question when an agent suggests a memory, shown over any pane. */
export function MemoryToast() {
  const hub = useHub()
  const [shown, setShown] = createSignal<Memory>()
  const seen = new Set<string>()
  const state: { seeded: boolean; timer?: ReturnType<typeof setTimeout> } = { seeded: false }
  const hide = () => {
    clearTimeout(state.timer)
    setShown(undefined)
  }
  function check() {
    void hub.api
      .get<KnowledgeInfo>("/knowledge")
      .then((info) => {
        const fresh = info.memories.filter((memory) => memory.status === "suggested" && !seen.has(memory.id))
        info.memories.forEach((memory) => seen.add(memory.id))
        // What was already waiting when the app opened is in the Knowledge pane, not sprung on the user.
        if (!state.seeded) {
          state.seeded = true
          return
        }
        const next = fresh[0]
        if (!next) return
        clearTimeout(state.timer)
        setShown(next)
        state.timer = setTimeout(hide, 20_000)
      })
      .catch(() => undefined)
  }
  check()
  hub.on((event) => {
    if (event.type === "knowledge.updated") check()
  })
  onCleanup(() => clearTimeout(state.timer))
  const answer = (memory: Memory, keep: boolean) => {
    hide()
    void (
      keep
        ? hub.api.put(`/knowledge/memories/${memory.id}`, { status: "kept" })
        : hub.api.delete(`/knowledge/memories/${memory.id}`)
    ).catch(() => undefined)
  }
  return (
    <Show when={shown()}>
      {(memory) => (
        <div class="bk-toast bk-toast-ask" role="status">
          <div class="bk-toast-body">
            <Icon name="brain" size={15} />
            <span>
              <small>Remember this?</small>
              <strong>{memory().text}</strong>
            </span>
          </div>
          <button type="button" class="bk-button" onClick={() => answer(memory(), true)}>
            Keep
          </button>
          <button type="button" class="bk-button" data-variant="quiet" onClick={() => answer(memory(), false)}>
            No
          </button>
        </div>
      )}
    </Show>
  )
}

export function KnowledgePane(props: { onToggleSidebar: () => void }) {
  const hub = useHub()
  const client = useClient()
  const { info, problem, setProblem, apply } = useKnowledge()
  const [picking, setPicking] = createSignal(false)
  const [notice, setNotice] = createSignal<string>()
  const [importing, setImporting] = createSignal(false)
  const [query, setQuery] = createSignal("")
  const [found, setFound] = createSignal<KnowledgeSearch>()
  const [searching, setSearching] = createSignal(false)
  const [skipped, setSkipped] = createSignal<{ id: string; items: { path: string; reason: string }[] }>()
  const [memory, setMemory] = createSignal("")
  const upload: { input?: HTMLInputElement } = {}

  const sources = () => info()?.sources ?? []
  const ready = () => !!info()?.models.embedder
  const passages = createMemo(() => sources().reduce((sum, source) => sum + source.chunks, 0))
  const suggested = createMemo(() => (info()?.memories ?? []).filter((item) => item.status === "suggested"))
  const kept = createMemo(() => (info()?.memories ?? []).filter((item) => item.status === "kept"))
  const home = () => hub.status.home.replace(/\/Bunker$/, "")

  const stateOf = (source: KnowledgeSource) => {
    const progress = info()?.progress
    if (progress?.source === source.id)
      return {
        tone: "running",
        line:
          progress.total > 0 ? `Reading ${count(progress.done + 1)} of ${count(progress.total)}` : "Looking for files",
        sub: progress.current ? folderName(progress.current) : "",
        share: progress.total > 0 ? progress.done / progress.total : 0,
      }
    if (info()?.waiting.includes(source.id)) return { tone: "queued", line: "Waiting its turn", sub: "" }
    if (source.status === "failed") return { tone: "failed", line: "Could not be read", sub: source.error ?? "" }
    if (source.status === "new" || !source.synced)
      return { tone: "queued", line: "Not read yet", sub: ready() ? "" : "Needs the search model" }
    return {
      tone: "done",
      line: `${plural(source.documents, "file", "files")} · ${plural(source.chunks, "passage", "passages")}`,
      sub: `Read ${since(source.synced)}`,
    }
  }

  async function add(folder: string) {
    setPicking(false)
    setNotice(undefined)
    await apply(hub.api.post<KnowledgeInfo>("/knowledge/sources", { path: folder }))
  }

  async function bringIn(file: File | undefined) {
    if (!file) return
    setImporting(true)
    setNotice(undefined)
    setProblem(undefined)
    const response = await client
      .fetch(`/api/bunker/knowledge/import/upload?${new URLSearchParams({ name: file.name })}`, {
        method: "POST",
        body: file,
      })
      .catch(() => undefined)
    setImporting(false)
    if (upload.input) upload.input.value = ""
    const body = (await response?.json().catch(() => undefined)) as
      | { from?: string; conversations?: number; error?: { message?: string } }
      | undefined
    if (!response?.ok || !body?.conversations)
      return setProblem(body?.error?.message ?? "The file could not be imported.")
    const service = body.from === "chatgpt" ? "ChatGPT" : "Claude"
    setNotice(
      `${plural(body.conversations, "conversation", "conversations")} from ${service} imported.${ready() ? " They are being read now." : " Install the search model to make them searchable."}`,
    )
  }

  async function find() {
    const words = query().trim()
    if (!words || searching()) return
    setSearching(true)
    await hub.api
      .post<KnowledgeSearch>("/knowledge/search", { query: words, limit: 8 })
      .then((result) => {
        setProblem(undefined)
        setFound(result)
      })
      .catch((cause: unknown) => setProblem(describeError(cause)))
    setSearching(false)
  }

  async function showSkipped(source: KnowledgeSource) {
    if (skipped()?.id === source.id) return setSkipped(undefined)
    const items = await hub.api
      .get<{ path: string; reason: string }[]>(`/knowledge/sources/${source.id}/skipped`)
      .catch(() => [])
    setSkipped({ id: source.id, items })
  }

  async function remember() {
    const words = memory().trim()
    if (!words) return
    if (await apply(hub.api.post<KnowledgeInfo>("/knowledge/memories", { text: words }))) setMemory("")
  }

  return (
    <>
      <header class="bk-header">
        <button type="button" class="bk-icon-button" aria-label="Toggle sidebar" onClick={props.onToggleSidebar}>
          <Icon name="sidebar" />
        </button>
        <h1 class="bk-header-title">Knowledge</h1>
        <Show when={passages() > 0}>
          <span class="bk-header-note">{plural(passages(), "passage", "passages")} searchable</span>
        </Show>
        <span class="bk-grow" />
        <Show when={info()?.progress}>
          <button
            type="button"
            class="bk-button"
            data-variant="quiet"
            onClick={() => void apply(hub.api.post<KnowledgeInfo>("/knowledge/stop"))}
          >
            Stop reading
          </button>
        </Show>
      </header>

      <div class="bk-page">
        <div class="bk-page-inner bk-know">
          <Show when={problem()}>
            <div class="bk-error" role="alert">
              <span>{problem()}</span>
              <button type="button" class="bk-icon-button" aria-label="Dismiss" onClick={() => setProblem(undefined)}>
                <Icon name="close" size={14} />
              </button>
            </div>
          </Show>

          <Show when={info() && !ready()}>
            <div class="bk-know-need">
              <Icon name="brain" size={18} />
              <span>
                <strong>Searching needs a small model</strong>
                <span>
                  EmbeddingGemma 2 (1.3 GB) reads your files once and turns each passage into something that can be
                  searched by meaning. It runs beside the chat model.
                </span>
              </span>
              <button type="button" class="bk-button" onClick={() => navigate({ pane: "library" })}>
                Open Models
              </button>
            </div>
          </Show>

          <Show when={passages() > 0}>
            <form
              class="bk-know-find"
              onSubmit={(event) => {
                event.preventDefault()
                void find()
              }}
            >
              <Icon name="search" size={15} />
              <input
                type="search"
                placeholder="Search your folders and conversations"
                aria-label="Search your folders and conversations"
                value={query()}
                onInput={(event) => setQuery(event.currentTarget.value)}
              />
              <button type="submit" class="bk-button" disabled={!query().trim() || searching()}>
                {searching() ? "Searching" : "Search"}
              </button>
            </form>
            <Show when={found()}>
              {(result) => (
                <section class="bk-know-results">
                  <p class="bk-note">
                    <Show when={result().hits.length > 0} fallback={<>Nothing matches “{result().query}”.</>}>
                      {plural(result().hits.length, "passage", "passages")} for “{result().query}” in{" "}
                      {(result().ms / 1000).toFixed(1)} s{result().reranked ? ", best first" : ""}. In Chat, Work and
                      Code the agents search the same way when a question is about your own things.
                    </Show>
                  </p>
                  <ol class="bk-know-hits">
                    <For each={result().hits}>
                      {(hit, index) => (
                        <li class="bk-know-hit">
                          <div class="bk-know-hit-head">
                            <span class="bk-know-number">{index() + 1}</span>
                            <strong class="bk-truncate">{hit.document.title}</strong>
                            <Show when={result().reranked}>
                              <span class="bk-chip" data-quiet>
                                {Math.round(hit.score * 100)}% match
                              </span>
                            </Show>
                          </div>
                          <div class="bk-know-where bk-truncate">
                            {tildePath(hit.document.path, home())} · lines {hit.start}–{hit.end} · {hit.source.name}
                          </div>
                          <p class="bk-know-text">{hit.text}</p>
                        </li>
                      )}
                    </For>
                  </ol>
                </section>
              )}
            </Show>
          </Show>

          <section>
            <div class="bk-know-title">
              <h2 class="bk-section-title">Folders and conversations</h2>
              <span class="bk-grow" />
              <button type="button" class="bk-button" data-variant="quiet" onClick={() => setPicking(true)}>
                <Icon name="plus" size={13} /> Add a folder
              </button>
              <button
                type="button"
                class="bk-button"
                data-variant="quiet"
                disabled={importing()}
                onClick={() => upload.input?.click()}
              >
                <Icon name="upload" size={13} /> {importing() ? "Importing" : "Import ChatGPT or Claude"}
              </button>
              <input
                ref={(element) => (upload.input = element)}
                type="file"
                accept=".zip,.json,application/zip,application/json"
                hidden
                onChange={(event) => void bringIn(event.currentTarget.files?.[0])}
              />
            </div>
            <Show when={notice()}>
              <p class="bk-note">{notice()}</p>
            </Show>
            <Show
              when={sources().length > 0}
              fallback={
                <div class="bk-empty">
                  <span class="bk-empty-icon">
                    <Icon name="brain" size={20} />
                  </span>
                  <strong>Nothing to search yet</strong>
                  <span>
                    Add a folder of notes or documents, or import the export file ChatGPT or Claude sends you (the .zip
                    as it arrives). Text, Markdown, code, web pages, PDF, Word, slides and spreadsheets are read.
                  </span>
                </div>
              }
            >
              <ul class="bk-auto-list">
                <For each={sources()}>
                  {(source) => {
                    const state = () => stateOf(source)
                    return (
                      <li>
                        <div class="bk-auto-row bk-know-row" data-status={state().tone}>
                          <span class="bk-inbox-icon">
                            <Icon name={source.kind === "conversations" ? "chat" : "folder"} size={14} />
                          </span>
                          <span class="bk-auto-main">
                            <span class="bk-auto-name bk-truncate">{source.name}</span>
                            <span class="bk-auto-sub bk-truncate">{tildePath(source.path, home())}</span>
                          </span>
                          <span class="bk-auto-when">
                            <span classList={{ "bk-auto-running": state().tone === "running" }}>{state().line}</span>
                            <small class="bk-truncate">
                              {state().sub}
                              <Show when={state().tone === "done" && source.skipped > 0}>
                                {" · "}
                                <button type="button" class="bk-link" onClick={() => void showSkipped(source)}>
                                  {count(source.skipped)} left out
                                </button>
                              </Show>
                            </small>
                          </span>
                          <span class="bk-auto-actions">
                            <button
                              type="button"
                              class="bk-icon-button"
                              aria-label={`Read ${source.name} again`}
                              title="Read again"
                              disabled={!ready() || state().tone === "running"}
                              onClick={() =>
                                void apply(hub.api.post<KnowledgeInfo>(`/knowledge/sources/${source.id}/sync`))
                              }
                            >
                              <Icon name="refresh" size={14} />
                            </button>
                            <button
                              type="button"
                              class="bk-icon-button"
                              aria-label={`Remove ${source.name}`}
                              title="Stop searching this. Your files are not touched."
                              onClick={() =>
                                void apply(hub.api.delete<KnowledgeInfo>(`/knowledge/sources/${source.id}`))
                              }
                            >
                              <Icon name="trash" size={14} />
                            </button>
                          </span>
                        </div>
                        <Show when={state().share !== undefined}>
                          <div class="bk-know-bar">
                            <span style={{ width: `${Math.round((state().share ?? 0) * 100)}%` }} />
                          </div>
                        </Show>
                        <Show when={skipped()?.id === source.id}>
                          <ul class="bk-know-skipped">
                            <For
                              each={skipped()?.items}
                              fallback={<li>Files that were too large, or more than 5,000 in this folder.</li>}
                            >
                              {(item) => (
                                <li>
                                  <span class="bk-truncate">{tildePath(item.path, home())}</span>
                                  <span class="bk-faint">{item.reason}</span>
                                </li>
                              )}
                            </For>
                          </ul>
                        </Show>
                      </li>
                    )
                  }}
                </For>
              </ul>
            </Show>
          </section>

          <ReferenceSection />

          <section>
            <div class="bk-know-title">
              <h2 class="bk-section-title">Memories</h2>
            </div>
            <p class="bk-note">
              Short facts every agent is told at the start of each conversation. Agents can suggest one when you tell
              them something lasting; only you decide what is kept.
            </p>
            <Show when={suggested().length > 0}>
              <ul class="bk-auto-list bk-know-suggested">
                <For each={suggested()}>
                  {(item) => (
                    <li class="bk-know-memory">
                      <span class="bk-chip">Suggested</span>
                      <span class="bk-know-memory-text">{item.text}</span>
                      <button
                        type="button"
                        class="bk-button"
                        onClick={() =>
                          void apply(hub.api.put<KnowledgeInfo>(`/knowledge/memories/${item.id}`, { status: "kept" }))
                        }
                      >
                        Keep
                      </button>
                      <button
                        type="button"
                        class="bk-button"
                        data-variant="quiet"
                        onClick={() => void apply(hub.api.delete<KnowledgeInfo>(`/knowledge/memories/${item.id}`))}
                      >
                        Dismiss
                      </button>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
            <Show when={kept().length > 0}>
              <ul class="bk-auto-list">
                <For each={kept()}>
                  {(item) => (
                    <li class="bk-know-memory">
                      <span class="bk-know-memory-text">{item.text}</span>
                      <span class="bk-faint">{shortDate(item.created)}</span>
                      <button
                        type="button"
                        class="bk-icon-button"
                        aria-label="Forget this"
                        title="Forget this"
                        onClick={() => void apply(hub.api.delete<KnowledgeInfo>(`/knowledge/memories/${item.id}`))}
                      >
                        <Icon name="trash" size={14} />
                      </button>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
            <form
              class="bk-know-find bk-know-add"
              onSubmit={(event) => {
                event.preventDefault()
                void remember()
              }}
            >
              <input
                type="text"
                maxLength={400}
                placeholder="Something to remember, such as “I am vegetarian” or “Answer in British English”"
                aria-label="Something to remember"
                value={memory()}
                onInput={(event) => setMemory(event.currentTarget.value)}
              />
              <button type="submit" class="bk-button" disabled={!memory().trim()}>
                Remember
              </button>
            </form>
          </section>
        </div>
      </div>

      <Show when={picking()}>
        <FolderPicker current={home()} onPick={(folder) => void add(folder)} onClose={() => setPicking(false)} />
      </Show>
    </>
  )
}
