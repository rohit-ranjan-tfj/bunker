// The Preview tab beside a conversation: one thing the conversation made, shown as what it is.
//
// Pages and drawings are drawn in a frame served by the hub under its own rules (see the hub's preview.ts), so
// nothing in them can read the app or reach the network. Diagrams, formulas and documents are drawn here.

import type { FileContent, PreviewTicket } from "@bunker/hub/api"
import { Markdown } from "@bunker/session-ui/markdown"
import katex from "katex"
import { mountChart } from "./chart-draw"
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
import { describeError } from "@/lib/format"
import { useClient } from "@/server/client"
import { Icon } from "@/shell/icons"
import { navigate } from "@/shell/route"
import { formulas, kindLabel, outsideFiles, parseTable, type Artifact } from "./artifacts"
import { drawDiagram } from "./diagram"

/** While a reply is still being written the frame is redrawn this often, not at every word. */
const REDRAW_MS = 1500

const drawingPage = (svg: string) =>
  `<!doctype html><meta charset="utf-8"><style>html,body{height:100%;margin:0}body{display:grid;place-items:center;background:#fff}svg{max-width:96vw;max-height:96vh;height:auto}</style>${svg.replace(/^\s*<\?xml[^>]*\?>/, "")}`

const wholePage = (html: string) =>
  /^\s*<!doctype/i.test(html) ? html : `<!doctype html><meta charset="utf-8">${html}`

const fileName = (item: Artifact) =>
  item.file
    ? item.file.slice(item.file.lastIndexOf("/") + 1)
    : `${
        item.title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "") || item.kind
      }.${item.extension}`

/** A chart in the side panel: the same picture the conversation shows, with room to spare. */
function ChartView(props: { source: string }) {
  const [host, setHost] = createSignal<HTMLDivElement>()
  createEffect(() => {
    const element = host()
    if (!element) return
    element.replaceChildren()
    if (!props.source.trim()) return
    const drawn = mountChart(element, props.source)
    if (drawn.toggle) element.append(drawn.toggle)
    if (!drawn.toggle) element.textContent = drawn.error ?? "This chart could not be drawn."
  })
  return <div class="bk-preview-chart bk-embed" ref={setHost} />
}

export function Preview(props: {
  artifacts: readonly Artifact[]
  selected?: string
  onSelect: (id: string) => void
  /** Changes when the conversation moved on, so files on disk are read again. */
  stamp: string
}) {
  const hub = useHub()
  const client = useClient()
  const current = createMemo(() => props.artifacts.find((item) => item.id === props.selected) ?? props.artifacts.at(-1))
  const [mode, setMode] = createSignal<"preview" | "code">("preview")
  const [copied, setCopied] = createSignal(false)
  // Pages the reader let load files from the internet, by id.
  const [allowed, setAllowed] = createSignal<readonly string[]>([])

  const [onDisk] = createResource(
    () => {
      const item = current()
      return item?.file && item.kind !== "picture" ? { path: item.file, stamp: props.stamp } : undefined
    },
    async (input): Promise<{ text?: string } | undefined> => {
      const query = new URLSearchParams({ path: input.path })
      const read = await hub.api.get<FileContent>(`/files/read?${query}`).catch(() => undefined)
      // A drawing is an image to the file reader, so its text is fetched as the picture it is.
      if (read?.kind !== "image") return read
      return client
        .fetch(`/api/bunker/files/raw?${query}`)
        .then((response) => (response.ok ? response.text() : undefined))
        .then((text) => ({ text }))
        .catch(() => undefined)
    },
  )
  const text = createMemo(() => current()?.source ?? onDisk.latest?.text ?? "")
  const table = createMemo(() =>
    current()?.kind === "table" ? parseTable(text()) : { header: [], rows: [], more: false },
  )
  const missing = () => !!current()?.file && current()?.kind !== "picture" && !onDisk.loading && !onDisk.latest?.text

  // What the preview draws: the text itself once it is finished, a recent copy of it while it is being written.
  const [drawn, setDrawn] = createSignal("")
  const pace = { last: 0, timer: undefined as ReturnType<typeof setTimeout> | undefined }
  createEffect(() => {
    const value = text()
    const open = current()?.open ?? false
    clearTimeout(pace.timer)
    const wait = open ? Math.max(0, pace.last + REDRAW_MS - Date.now()) : 0
    pace.timer = setTimeout(() => {
      pace.last = Date.now()
      setDrawn(value)
    }, wait)
  })
  onCleanup(() => clearTimeout(pace.timer))

  // The picture's bytes come through the signed-in fetch and live as an object URL for this view only.
  const [picture, setPicture] = createSignal<{ url: string; blob: Blob }>()
  createEffect(
    on(
      () => (current()?.kind === "picture" ? current()?.file : undefined),
      (file) => {
        const old = picture()
        if (old) URL.revokeObjectURL(old.url)
        setPicture(undefined)
        if (!file) return
        void client
          .fetch(`/api/bunker/files/raw?${new URLSearchParams({ path: file })}`)
          .then((response) => (response.ok ? response.blob() : Promise.reject(new Error("unreadable"))))
          .then((blob) => setPicture({ url: URL.createObjectURL(blob), blob }))
          .catch(() => undefined)
      },
    ),
  )
  onCleanup(() => {
    const old = picture()
    if (old) URL.revokeObjectURL(old.url)
  })

  const framed = () => current()?.kind === "page" || current()?.kind === "drawing"
  const net = () => !!current() && allowed().includes(current()!.id) && !hub.offline()
  const wanted = createMemo(() => (current()?.kind === "page" ? outsideFiles(drawn()) : 0))
  const key = { value: undefined as string | undefined, artifact: undefined as string | undefined }
  type Framed = { id: string; kind: Artifact["kind"]; html: string; net: boolean }
  // The conversation is read again at every word of a reply; the frame is only drawn again when its page changed.
  const framedInput = createMemo(
    (): Framed | undefined => {
      const item = current()
      if (!item || !framed() || mode() !== "preview" || !drawn().trim()) return undefined
      return { id: item.id, kind: item.kind, html: drawn(), net: net() }
    },
    undefined,
    { equals: (a, b) => a?.id === b?.id && a?.kind === b?.kind && a?.html === b?.html && a?.net === b?.net },
  )
  const [frame] = createResource(framedInput, async (input) => {
    const ticket = await hub.api
      .post<PreviewTicket>("/preview", {
        html: input.kind === "drawing" ? drawingPage(input.html) : wholePage(input.html),
        scripts: input.kind === "page",
        net: input.net,
        key: key.artifact === input.id ? key.value : undefined,
      })
      .catch((cause: unknown) => new Error(describeError(cause)))
    if (ticket instanceof Error) return { error: ticket.message }
    key.value = ticket.key
    key.artifact = input.id
    return { src: `${ticket.path}?v=${Date.now()}` }
  })

  const [diagram] = createResource(
    () => (current()?.kind === "diagram" && mode() === "preview" && !current()?.open ? drawn().trim() : undefined),
    async (source) => {
      if (!source) return undefined
      return drawDiagram(source)
    },
  )

  const maths = createMemo(() =>
    current()?.kind === "formula"
      ? formulas(drawn()).map((tex) => katex.renderToString(tex, { displayMode: true, throwOnError: false }))
      : [],
  )

  function copy() {
    void navigator.clipboard
      .writeText(text())
      .then(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1400)
      })
      .catch(() => undefined)
  }

  function save() {
    const item = current()
    if (!item) return
    const blob = item.kind === "picture" ? picture()?.blob : new Blob([text()], { type: "text/plain" })
    if (!blob) return
    const url = URL.createObjectURL(blob)
    const link = document.createElement("a")
    link.href = url
    link.download = fileName(item)
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 2000)
  }

  return (
    <Show
      when={current()}
      keyed={false}
      fallback={
        <div class="bk-workbench-empty">
          <Icon name="eye" size={18} />
          <p>Pages, drawings, diagrams and pictures made in this conversation open here.</p>
        </div>
      }
    >
      {(item) => (
        <>
          <div class="bk-workbench-bar bk-preview-bar">
            <Show
              when={props.artifacts.length > 1}
              fallback={
                <span class="bk-preview-title bk-truncate">
                  {item().title}
                  <Show when={item().open}>
                    <em> · being written</em>
                  </Show>
                </span>
              }
            >
              <select
                class="bk-select bk-preview-pick"
                aria-label="What to show"
                value={item().id}
                onChange={(event) => props.onSelect(event.currentTarget.value)}
              >
                <For each={props.artifacts.toReversed()}>
                  {(option) => (
                    <option value={option.id}>
                      {option.title}
                      {option.title.startsWith(kindLabel[option.kind]) ? "" : ` · ${kindLabel[option.kind]}`}
                    </option>
                  )}
                </For>
              </select>
            </Show>
            <span class="bk-grow" />
            <Show when={item().kind !== "picture"}>
              <div class="bk-tabs" role="tablist" aria-label="How to show it">
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode() === "preview"}
                  onClick={() => setMode("preview")}
                >
                  Preview
                </button>
                <button type="button" role="tab" aria-selected={mode() === "code"} onClick={() => setMode("code")}>
                  Code
                </button>
              </div>
              <button
                type="button"
                class="bk-icon-button"
                aria-label={copied() ? "Copied" : "Copy the code"}
                title={copied() ? "Copied" : "Copy the code"}
                onClick={copy}
              >
                <Icon name={copied() ? "check" : "copy"} size={14} />
              </button>
            </Show>
            <button
              type="button"
              class="bk-icon-button"
              aria-label="Save as a file"
              title="Save as a file"
              onClick={save}
            >
              <Icon name="download" size={14} />
            </button>
          </div>

          <Show when={mode() === "preview" && wanted() > 0 && !net()}>
            <div class="bk-note bk-workbench-note" role="status">
              <Icon name="info" size={14} />
              <span>
                This page asks for {wanted()} {wanted() === 1 ? "file" : "files"} from the internet. Previews load
                nothing from outside, so parts of it may be missing.
              </span>
              <button
                type="button"
                class="bk-button"
                data-variant="quiet"
                disabled={hub.offline()}
                title={hub.offline() ? "The offline lock is on" : "Let this one page load what it asks for"}
                onClick={() => setAllowed((list) => [...list, item().id])}
              >
                Load them
              </button>
            </div>
          </Show>

          <Switch>
            <Match when={missing()}>
              <div class="bk-workbench-empty">
                <Icon name="info" size={18} />
                <p>This file can no longer be read. It may have been moved or deleted.</p>
              </div>
            </Match>
            <Match when={mode() === "code" && item().kind !== "picture"}>
              <pre class="bk-preview-code">{text()}</pre>
            </Match>
            <Match when={framed()}>
              <Show when={frame.latest?.error}>
                <div class="bk-error bk-workbench-note" role="alert">
                  <span>{frame.latest?.error}</span>
                </div>
              </Show>
              {/* A new frame for every address: one frame sent to a second address while the first is still
                  arriving can end up blank. */}
              <Show
                when={frame.latest?.src}
                keyed
                fallback={
                  <div class="bk-workbench-empty">
                    <span class="bk-spinner" aria-hidden="true" />
                  </div>
                }
              >
                {(src) => (
                  <iframe
                    class="bk-preview-frame"
                    title={item().title}
                    src={src}
                    sandbox={item().kind === "page" ? "allow-scripts" : ""}
                    referrerpolicy="no-referrer"
                  />
                )}
              </Show>
            </Match>
            <Match when={item().kind === "diagram"}>
              <Show when={!item().open} fallback={<pre class="bk-preview-code">{text()}</pre>}>
                <Show
                  when={diagram.latest?.svg}
                  fallback={
                    <Show
                      when={diagram.latest?.error}
                      fallback={
                        <div class="bk-workbench-empty">
                          <span class="bk-spinner" aria-hidden="true" />
                        </div>
                      }
                    >
                      <div class="bk-preview-problem">
                        <p>This diagram has a mistake in it, so it cannot be drawn.</p>
                        <pre>{diagram.latest?.error}</pre>
                        <p class="bk-faint">Ask for a corrected version, or open Code to see what was written.</p>
                      </div>
                    </Show>
                  }
                >
                  {/* Mermaid cleans what it draws: no scripts, no outside links. */}
                  {(svg) => <div class="bk-preview-diagram" innerHTML={svg()} />}
                </Show>
              </Show>
            </Match>
            <Match when={item().kind === "chart"}>
              <ChartView source={item().open ? "" : drawn()} />
            </Match>
            <Match when={item().kind === "formula"}>
              <div class="bk-preview-formulas">
                <For each={maths()}>{(html) => <div class="bk-preview-formula" innerHTML={html} />}</For>
              </div>
            </Match>
            <Match when={item().kind === "document"}>
              <div class="bk-preview-doc">
                <Markdown text={drawn()} />
              </div>
            </Match>
            <Match when={item().kind === "table"}>
              <div class="bk-preview-table">
                <table>
                  <thead>
                    <tr>
                      <For each={table().header}>{(name) => <th>{name}</th>}</For>
                    </tr>
                  </thead>
                  <tbody>
                    <For each={table().rows}>
                      {(row) => (
                        <tr>
                          <For each={row}>{(cell) => <td>{cell}</td>}</For>
                        </tr>
                      )}
                    </For>
                  </tbody>
                </table>
                <Show when={table().more}>
                  <p class="bk-faint">The first {table().rows.length} rows. The file has more.</p>
                </Show>
              </div>
            </Match>
            <Match when={item().kind === "picture"}>
              <div class="bk-preview-picture">
                <Show
                  when={picture()}
                  fallback={
                    <div class="bk-workbench-empty">
                      <span class="bk-spinner" aria-hidden="true" />
                    </div>
                  }
                >
                  {(shown) => <img src={shown().url} alt={item().title} />}
                </Show>
                <Show when={item().file?.includes("/files/images/")}>
                  <button type="button" class="bk-link" onClick={() => navigate({ pane: "images" })}>
                    Open Images to edit it or make more
                  </button>
                </Show>
              </div>
            </Match>
          </Switch>
        </>
      )}
    </Show>
  )
}
