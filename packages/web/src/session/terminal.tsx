// A shell in the working folder, for the person at the keyboard. It is theirs: the agent's own commands
// run through the harness and its approvals, never through this.

import { FitAddon } from "@xterm/addon-fit"
import { Terminal as Xterm } from "@xterm/xterm"
import "@xterm/xterm/css/xterm.css"
import { useTheme } from "@bunker/kit/theme/context"
import { createEffect, createSignal, on, onCleanup, onMount, Show } from "solid-js"
import { describeError } from "@/lib/format"
import { useClient } from "@/server/client"

function colours(element: HTMLElement) {
  const style = getComputedStyle(element)
  const read = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback
  return {
    background: read("--v2-background-bg-base", "#ffffff"),
    foreground: read("--v2-text-text-base", "#1a1a1a"),
    cursor: read("--v2-text-text-base", "#1a1a1a"),
    selectionBackground: read("--v2-background-bg-layer-02", "#d0d0d0"),
  }
}

export function Terminal(props: { directory: string; visible: boolean }) {
  const client = useClient()
  const theme = useTheme()
  const [problem, setProblem] = createSignal<string>()
  const [ended, setEnded] = createSignal(false)
  let host: HTMLDivElement | undefined
  let term: Xterm | undefined
  let fit: FitAddon | undefined
  let socket: WebSocket | undefined
  let ptyID: string | undefined
  const location = () => ({ directory: props.directory })

  function resize() {
    if (!term || !fit || !host || host.clientWidth === 0) return
    fit.fit()
    const id = ptyID
    if (id)
      void client.api.pty
        .update({ ptyID: id, location: location(), size: { rows: term.rows, cols: term.cols } })
        .catch(() => undefined)
  }

  async function start() {
    if (!host) return
    setProblem(undefined)
    setEnded(false)
    term?.dispose()
    term = new Xterm({
      fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace',
      fontSize: 12.5,
      lineHeight: 1.25,
      cursorBlink: true,
      scrollback: 5000,
      theme: colours(host),
    })
    fit = new FitAddon()
    term.loadAddon(fit)
    term.open(host)
    fit.fit()

    const created = await client.api.pty.create({ location: location(), cwd: props.directory, title: "Bunker" })
    ptyID = created.data.id
    const token = await client.api.pty.connect.token({ ptyID, location: location(), "x-opencode-ticket": "1" })
    const url = new URL(`/api/pty/${encodeURIComponent(ptyID)}/connect`, client.baseUrl)
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
    url.searchParams.set("location[directory]", props.directory)
    url.searchParams.set("cursor", "0")
    url.searchParams.set("ticket", token.data.ticket)
    socket = new WebSocket(url)
    socket.binaryType = "arraybuffer"
    const decoder = new TextDecoder()
    socket.onmessage = (event) => {
      if (typeof event.data === "string") return term?.write(event.data)
      const bytes = new Uint8Array(event.data as ArrayBuffer)
      // A leading zero byte marks a control frame (the output position), which is not for the screen.
      if (bytes[0] === 0) return
      term?.write(decoder.decode(bytes, { stream: true }))
    }
    socket.onclose = () => setEnded(true)
    term.onData((data) => {
      if (socket?.readyState === WebSocket.OPEN) socket.send(data)
    })
    resize()
    if (props.visible) term.focus()
  }

  function stop() {
    socket?.close()
    const id = ptyID
    if (id) void client.api.pty.remove({ ptyID: id, location: location() }).catch(() => undefined)
    ptyID = undefined
  }

  onMount(() => {
    void start().catch((cause: unknown) => setProblem(describeError(cause)))
    const observer = new ResizeObserver(() => resize())
    if (host) observer.observe(host)
    onCleanup(() => observer.disconnect())
  })
  onCleanup(() => {
    stop()
    term?.dispose()
  })

  createEffect(
    on(
      () => props.visible,
      (visible) => {
        if (!visible) return
        queueMicrotask(() => {
          resize()
          term?.focus()
        })
      },
    ),
  )
  // Follow the app's colours when the scheme or theme changes.
  createEffect(
    on([theme.mode, theme.themeId], () => {
      queueMicrotask(() => {
        if (term && host) term.options.theme = colours(host)
      })
    }),
  )

  return (
    <div class="bk-terminal" style={{ display: props.visible ? undefined : "none" }}>
      <Show when={problem()}>
        <p class="bk-error" role="alert">
          The terminal could not start: {problem()}
        </p>
      </Show>
      <div class="bk-terminal-host" ref={host} />
      <Show when={ended() && !problem()}>
        <div class="bk-terminal-ended">
          <span>The shell has ended.</span>
          <button
            type="button"
            class="bk-button"
            data-variant="quiet"
            onClick={() => {
              stop()
              void start().catch((cause: unknown) => setProblem(describeError(cause)))
            }}
          >
            Start a new one
          </button>
        </div>
      </Show>
    </div>
  )
}
