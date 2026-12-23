import { DataProvider as TranscriptProvider } from "@bunker/session-ui/context"
import { SessionTurn } from "@bunker/session-ui/session-turn"
import { createEffect, createMemo, createSignal, For, on, Show } from "solid-js"
import { useClient } from "@/server/client"
import { useData } from "@/server/data"

/** One conversation: its transcript and the box that sends to it. With no session it is the new-chat screen. */
export function SessionView(props: { sessionID?: string; onCreated: (sessionID: string) => void }) {
  const client = useClient()
  const data = useData()
  const [error, setError] = createSignal<string>()
  let scroller: HTMLDivElement | undefined

  data.watch(() => props.sessionID)

  createEffect(
    on(
      () => props.sessionID,
      (sessionID) => {
        setError(undefined)
        if (!sessionID) return
        void data.session.sync(sessionID).catch(() => undefined)
        void data.session.message.sync(sessionID).catch(() => undefined)
        void data.session.pending.sync(sessionID).catch(() => undefined)
      },
    ),
  )

  const messages = createMemo(() => (props.sessionID ? (data.view.message[props.sessionID] ?? []) : []))
  const turns = createMemo(() => messages().filter((message) => message.role === "user"))
  const status = createMemo(() => (props.sessionID ? data.view.session_status[props.sessionID] : undefined))
  const busy = createMemo(() => status()?.type === "busy")
  const pending = createMemo(() =>
    props.sessionID
      ? data.session.pending.list(props.sessionID).flatMap((item) => (item.type === "user" ? [item] : []))
      : [],
  )

  // Follow the newest output while the reader is already at the bottom.
  createEffect(() => {
    messages().length
    pending().length
    const last = messages().at(-1)
    if (last) (data.view.part[last.id] ?? []).forEach((part) => ("text" in part ? part.text.length : 0))
    if (!scroller) return
    const nearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 160
    if (nearBottom) queueMicrotask(() => scroller?.scrollTo({ top: scroller.scrollHeight }))
  })

  async function send(text: string) {
    setError(undefined)
    const sessionID = props.sessionID ?? (await create())
    if (!sessionID) return false
    return data.session
      .prompt({ sessionID, text })
      .then(() => true)
      .catch((cause: unknown) => {
        setError(describe(cause))
        return false
      })
  }

  async function create() {
    const created = data.session.create({})
    return created.request
      .then((info) => {
        props.onCreated(info.id)
        return info.id
      })
      .catch((cause: unknown) => {
        setError(describe(cause))
        return undefined
      })
  }

  function stop() {
    if (!props.sessionID) return
    void client.api.session.interrupt({ sessionID: props.sessionID }).catch(() => undefined)
  }

  return (
    <>
      <Show
        when={props.sessionID}
        fallback={
          <div class="bk-empty">
            <h2>What are we working on?</h2>
            <p>Everything here runs on this Mac. Nothing you type leaves it.</p>
          </div>
        }
        keyed
      >
        {(sessionID) => (
          <div class="bk-transcript" ref={scroller}>
            <div class="bk-transcript-inner">
              <TranscriptProvider data={data.view} directory={data.directory} sessionID={sessionID}>
                <For each={turns()}>
                  {(message) => (
                    <SessionTurn
                      sessionID={sessionID}
                      messageID={message.id}
                      status={status()}
                      showReasoningSummaries
                    />
                  )}
                </For>
              </TranscriptProvider>
              <For each={pending()}>
                {(item) => <div class="bk-pending">{item.payload.text}</div>}
              </For>
            </div>
          </div>
        )}
      </Show>
      <Show when={error()}>
        <div class="bk-error" role="alert">
          {error()}
        </div>
      </Show>
      <Composer busy={busy()} onSend={send} onStop={stop} />
    </>
  )
}

function Composer(props: { busy: boolean; onSend: (text: string) => Promise<boolean>; onStop: () => void }) {
  const [text, setText] = createSignal("")
  let input: HTMLTextAreaElement | undefined

  function resize() {
    if (!input) return
    input.style.height = "auto"
    input.style.height = `${Math.min(input.scrollHeight, 240)}px`
  }

  async function submit() {
    const value = text().trim()
    if (!value) return
    setText("")
    queueMicrotask(resize)
    const sent = await props.onSend(value)
    if (!sent) setText(value)
  }

  return (
    <form
      class="bk-composer"
      onSubmit={(event) => {
        event.preventDefault()
        void submit()
      }}
    >
      <div class="bk-composer-box">
        <textarea
          ref={input}
          rows={1}
          placeholder="Message Bunker"
          aria-label="Message"
          value={text()}
          onInput={(event) => {
            setText(event.currentTarget.value)
            resize()
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || event.isComposing) return
            event.preventDefault()
            void submit()
          }}
        />
        <Show
          when={props.busy && !text().trim()}
          fallback={
            <button type="submit" class="bk-button" disabled={!text().trim()}>
              Send
            </button>
          }
        >
          <button type="button" class="bk-button" data-variant="quiet" onClick={props.onStop}>
            Stop
          </button>
        </Show>
      </div>
    </form>
  )
}

function describe(cause: unknown) {
  if (cause instanceof Error) return cause.message
  if (cause && typeof cause === "object" && "message" in cause && typeof cause.message === "string") return cause.message
  return "The request failed."
}
