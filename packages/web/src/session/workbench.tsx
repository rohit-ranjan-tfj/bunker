// The panel beside a Work or Code conversation: what the agent changed (with undo), and the folder's files.

import type { FileContent, FileEntry } from "@bunker/hub/api"
import { File } from "@bunker/session-ui/file"
import { SessionReview } from "@bunker/session-ui/session-review"
import type { SessionInfo } from "@opencode/client"
import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  Match,
  on,
  onCleanup,
  Show,
  Switch,
} from "solid-js"
import { useHub } from "@/hub/store"
import { bytes, describeError, tildePath } from "@/lib/format"
import { useClient } from "@/server/client"
import { Icon } from "@/shell/icons"
import type { Artifact } from "./artifacts"
import { Preview } from "./preview"
import { Terminal } from "./terminal"

export type WorkbenchTab = "changes" | "files" | "terminal" | "preview"

export function Workbench(props: {
  session?: SessionInfo
  directory: string
  home: string
  /** Changes whenever the conversation moved on, so the list of changes is read again. */
  stamp: string
  busy: boolean
  /** The message the last request started with: undoing goes back to just before it. */
  lastRequestID?: string
  tab: WorkbenchTab
  /** Whether this pane offers a shell. */
  terminal: boolean
  /** Whether this pane works in a folder. Chat does not: there the panel only shows previews. */
  folder: boolean
  /** What the conversation made that can be looked at. */
  artifacts: readonly Artifact[]
  shown?: string
  onShow: (id: string) => void
  onTab: (tab: WorkbenchTab) => void
  onClose: () => void
  onCount: (count: number) => void
}) {
  const client = useClient()
  const [problem, setProblem] = createSignal<string>()
  const [working, setWorking] = createSignal(false)
  const [style, setStyle] = createSignal<"unified" | "split">("unified")
  const tab = (): WorkbenchTab => {
    if (!props.folder) return "preview"
    if (props.tab === "terminal" && !props.terminal) return "changes"
    if (props.tab === "preview" && props.artifacts.length === 0) return "changes"
    return props.tab
  }
  // The shell starts the first time its tab is opened, then stays alive while the panel is open.
  const [shell, setShell] = createSignal(false)
  createEffect(() => {
    if (tab() === "terminal") setShell(true)
  })
  const sessionID = () => props.session?.id
  const [diffs, { refetch }] = createResource(
    () => (sessionID() ? { id: sessionID()!, stamp: props.stamp } : undefined),
    (input) =>
      client.api.session
        .diff({ sessionID: input.id })
        .then((result) => ({ id: input.id, items: [...result] }))
        .catch(() => ({ id: input.id, items: [] })),
  )
  // What was read for another conversation is never shown for this one, nor for a new one with none yet.
  const list = createMemo(() => (diffs.latest?.id === sessionID() ? (diffs.latest?.items ?? []) : []))
  createEffect(() => props.onCount(list().length))
  const undone = () => props.session?.revert
  const totals = createMemo(() =>
    list().reduce((sum, item) => ({ added: sum.added + item.additions, removed: sum.removed + item.deletions }), {
      added: 0,
      removed: 0,
    }),
  )

  function act(work: () => Promise<unknown>) {
    setProblem(undefined)
    setWorking(true)
    void work()
      .then(() => refetch())
      .catch((cause: unknown) => setProblem(describeError(cause)))
      .finally(() => setWorking(false))
  }
  const undo = () => {
    const id = sessionID()
    const messageID = props.lastRequestID
    if (!id || !messageID) return
    act(() => client.api.session.revert.stage({ sessionID: id, messageID, files: true }))
  }
  const restore = () => {
    const id = sessionID()
    if (id) act(() => client.api.session.revert.clear({ sessionID: id }))
  }

  return (
    <aside class="bk-workbench" aria-label={props.folder ? "Changes, files and previews" : "Previews"}>
      <header class="bk-workbench-head">
        <div class="bk-tabs" role="tablist">
          <Show when={props.folder}>
            <button type="button" role="tab" aria-selected={tab() === "changes"} onClick={() => props.onTab("changes")}>
              Changes
              <Show when={list().length > 0 && !undone()}>
                <span class="bk-tab-count">{list().length}</span>
              </Show>
            </button>
            <button type="button" role="tab" aria-selected={tab() === "files"} onClick={() => props.onTab("files")}>
              Files
            </button>
          </Show>
          <Show when={props.artifacts.length > 0 || !props.folder}>
            <button type="button" role="tab" aria-selected={tab() === "preview"} onClick={() => props.onTab("preview")}>
              Preview
              <Show when={props.artifacts.length > 1}>
                <span class="bk-tab-count">{props.artifacts.length}</span>
              </Show>
            </button>
          </Show>
          <Show when={props.terminal}>
            <button
              type="button"
              role="tab"
              aria-selected={tab() === "terminal"}
              onClick={() => props.onTab("terminal")}
            >
              Terminal
            </button>
          </Show>
        </div>
        <span class="bk-grow" />
        <button type="button" class="bk-icon-button" aria-label="Close panel" onClick={props.onClose}>
          <Icon name="close" size={14} />
        </button>
      </header>

      <Show when={problem()}>
        <div class="bk-error bk-workbench-note" role="alert">
          <span>{problem()}</span>
        </div>
      </Show>

      <Show when={shell() && props.terminal}>
        <Terminal directory={props.directory} visible={tab() === "terminal"} />
      </Show>
      <Show when={tab() === "files"}>
        <Files directory={props.directory} home={props.home} stamp={props.stamp} />
      </Show>
      <Show when={tab() === "preview"}>
        <Preview artifacts={props.artifacts} selected={props.shown} onSelect={props.onShow} stamp={props.stamp} />
      </Show>
      <Show when={tab() === "changes"}>
        <Show when={undone()}>
          <div class="bk-note bk-workbench-note" role="status">
            <Icon name="info" size={14} />
            <span>The changes from your last request are undone.</span>
            <button type="button" class="bk-button" data-variant="quiet" disabled={working()} onClick={restore}>
              Restore them
            </button>
          </div>
        </Show>
        <Show
          when={list().length > 0 && !undone()}
          fallback={
            <div class="bk-workbench-empty">
              <Icon name="check" size={18} />
              <p>
                {undone()
                  ? "The files are back as they were before your last request."
                  : sessionID()
                    ? "No files were changed by the last request."
                    : "Changes the agent makes will be listed here."}
              </p>
            </div>
          }
        >
          <div class="bk-workbench-bar">
            <span>
              {list().length} {list().length === 1 ? "file" : "files"}
              <span class="bk-plus"> +{totals().added}</span>
              <span class="bk-minus"> −{totals().removed}</span>
            </span>
            <span class="bk-grow" />
            <Show when={!undone() && props.lastRequestID}>
              <button
                type="button"
                class="bk-button"
                data-variant="quiet"
                disabled={working() || props.busy}
                title="Put every file back as it was before your last request"
                onClick={undo}
              >
                <Icon name="refresh" size={14} /> Undo changes
              </button>
            </Show>
          </div>
          <div class="bk-workbench-scroll">
            <SessionReview
              diffs={list()}
              diffStyle={style()}
              onDiffStyleChange={setStyle}
              classes={{ root: "bk-review", header: "bk-review-head" }}
            />
          </div>
        </Show>
      </Show>
    </aside>
  )
}

function Files(props: { directory: string; home: string; stamp: string }) {
  const hub = useHub()
  const [opened, setOpened] = createSignal<string>()
  return (
    <Show
      when={opened()}
      fallback={
        <div class="bk-workbench-scroll bk-tree" role="tree" aria-label={`Files in ${props.directory}`}>
          <p class="bk-tree-root" title={props.directory}>
            <Icon name="folder" size={14} /> {tildePath(props.directory, props.home)}
          </p>
          <Folder path={props.directory} depth={0} stamp={props.stamp} onOpen={setOpened} />
        </div>
      }
      keyed
    >
      {(path) => <Viewer path={path} directory={props.directory} api={hub.api} onBack={() => setOpened(undefined)} />}
    </Show>
  )
}

function Folder(props: { path: string; depth: number; stamp: string; onOpen: (path: string) => void }) {
  const hub = useHub()
  const [entries] = createResource(
    () => ({ path: props.path, stamp: props.stamp }),
    (input) => hub.api.get<FileEntry[]>(`/files/tree?${new URLSearchParams({ path: input.path })}`).catch(() => []),
  )
  const [open, setOpen] = createSignal<Record<string, boolean>>({})
  return (
    <For
      each={entries.latest ?? []}
      fallback={
        <Show when={!entries.loading}>
          <p class="bk-faint bk-tree-empty" style={{ "padding-left": `${12 + props.depth * 14}px` }}>
            Empty
          </p>
        </Show>
      }
    >
      {(entry) => (
        <>
          <button
            type="button"
            class="bk-tree-row"
            role="treeitem"
            aria-expanded={entry.kind === "folder" ? Boolean(open()[entry.path]) : undefined}
            style={{ "padding-left": `${8 + props.depth * 14}px` }}
            onClick={() =>
              entry.kind === "folder"
                ? setOpen((value) => ({ ...value, [entry.path]: !value[entry.path] }))
                : props.onOpen(entry.path)
            }
          >
            <Show when={entry.kind === "folder"} fallback={<span class="bk-tree-gap" />}>
              <Icon
                name="chevron"
                size={11}
                class={open()[entry.path] ? "bk-tree-chevron" : "bk-tree-chevron bk-turn"}
              />
            </Show>
            <Icon name={entry.kind === "folder" ? "folder" : "file"} size={14} />
            <span class="bk-truncate">{entry.name}</span>
            <Show when={entry.kind === "file"}>
              <span class="bk-tree-size">{bytes(entry.bytes)}</span>
            </Show>
          </button>
          <Show when={entry.kind === "folder" && open()[entry.path]}>
            <Folder path={entry.path} depth={props.depth + 1} stamp={props.stamp} onOpen={props.onOpen} />
          </Show>
        </>
      )}
    </For>
  )
}

function Viewer(props: { path: string; directory: string; api: ReturnType<typeof useHub>["api"]; onBack: () => void }) {
  const client = useClient()
  const [content] = createResource(
    () => props.path,
    (path) => props.api.get<FileContent>(`/files/read?${new URLSearchParams({ path })}`),
  )
  const name = () => props.path.slice(props.directory.length + 1) || props.path
  // Pictures come as raw bytes through the signed-in fetch, then live as an object URL for this view only.
  const [picture, setPicture] = createSignal<string>()
  createEffect(
    on(
      () => content(),
      (value) => {
        if (value?.kind !== "image") return
        void client
          .fetch(`/api/bunker/files/raw?${new URLSearchParams({ path: value.path })}`)
          .then((response) =>
            response.ok ? response.blob() : Promise.reject(new Error("The picture could not be read.")),
          )
          .then((blob) => setPicture(URL.createObjectURL(blob)))
          .catch(() => undefined)
      },
    ),
  )
  onCleanup(() => {
    const url = picture()
    if (url) URL.revokeObjectURL(url)
  })

  return (
    <>
      <div class="bk-workbench-bar">
        <button type="button" class="bk-icon-button" aria-label="Back to files" onClick={props.onBack}>
          <Icon name="chevron" size={13} class="bk-back" />
        </button>
        <span class="bk-truncate" title={props.path}>
          {name()}
        </span>
        <span class="bk-grow" />
        <Show when={content()}>{(value) => <span class="bk-faint">{bytes(value().bytes)}</span>}</Show>
      </div>
      <div class="bk-workbench-scroll bk-viewer">
        <Switch>
          <Match when={content.loading}>
            <p class="bk-faint bk-pad">
              <span class="bk-spinner" aria-hidden="true" /> Opening
            </p>
          </Match>
          <Match when={content.error}>
            <p class="bk-error" role="alert">
              {describeError(content.error)}
            </p>
          </Match>
          <Match when={content()?.kind === "text"}>
            <File mode="text" file={{ name: name(), contents: content()?.text ?? "" }} />
          </Match>
          <Match when={content()?.kind === "image"}>
            <Show when={picture()} fallback={<p class="bk-faint bk-pad">Loading the picture</p>}>
              {(url) => <img class="bk-viewer-image" src={url()} alt={name()} />}
            </Show>
          </Match>
          <Match when={content()?.kind === "too-large"}>
            <p class="bk-faint bk-pad">This file is {bytes(content()?.bytes ?? 0)}, too large to show here.</p>
          </Match>
          <Match when={true}>
            <p class="bk-faint bk-pad">This file is not text, so there is nothing to show.</p>
          </Match>
        </Switch>
      </div>
    </>
  )
}
