// The app's live view of server state.
//
// `createData` from the client package owns the synchronised store: it loads on demand, applies the event
// stream, and handles optimistic sends. This provider adds two things on top: a loader for the session list,
// and the legacy-shaped transcript store that the session views read.

import type { SessionInfo } from "@opencode/client"
import { createData } from "@opencode/client/solid"
import type { Message, Part, SessionStatus } from "@bunker/compat/v1"
import { batch, createContext, createEffect, createSignal, onCleanup, useContext, type ParentProps } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { toTranscript } from "@/data/transcript"
import { useClient } from "./client"

type ViewStore = {
  session: never[]
  session_status: Record<string, SessionStatus>
  session_diff: Record<string, never[]>
  message: Record<string, Message[]>
  part: Record<string, Part[]>
}

function create(directory: string) {
  const client = useClient()
  const data = createData({
    api: () => client.api,
    event: client.event,
    connection: client.connection,
    directory,
    onError: (error) => console.warn("refresh failed", error),
  })

  const [view, setView] = createStore<ViewStore>({
    session: [],
    session_status: {},
    session_diff: {},
    message: {},
    part: {},
  })
  const [listed, setListed] = createSignal(false)

  async function loadSessions() {
    const page = await client.api.session.list({ limit: 200, order: "desc", parentID: null })
    batch(() => page.data.forEach((info: SessionInfo) => data.session.remember(info)))
    setListed(true)
  }

  // The list is read once per connection; after that the event stream keeps it current.
  createEffect(() => {
    if (client.connection.status() !== "connected") return
    void loadSessions().catch((error) => console.warn("session list failed", error))
  })

  /**
   * Keeps the legacy-shaped transcript of one session current for as long as the calling component lives.
   * Reconciling by id keeps unchanged messages and parts referentially stable, so a streamed token only
   * re-renders the text it belongs to.
   */
  function watch(sessionID: () => string | undefined) {
    createEffect(() => {
      const id = sessionID()
      if (!id) return
      const transcript = toTranscript(id, data.session.message.list(id))
      batch(() => {
        setView("message", id, reconcile(transcript.messages, { key: "id" }))
        Object.entries(transcript.parts).forEach(([messageID, parts]) =>
          setView("part", messageID, reconcile(parts, { key: "id" })),
        )
        setView("session_status", id, { type: data.session.status(id) === "running" ? "busy" : "idle" })
      })
    })
    onCleanup(() => {
      const id = sessionID()
      if (!id) return
      const messages = view.message[id] ?? []
      batch(() => {
        messages.forEach((message) => setView("part", message.id, undefined!))
        setView("message", id, undefined!)
      })
    })
  }

  return {
    ...data,
    directory,
    view,
    watch,
    sessions: {
      ready: listed,
      reload: loadSessions,
    },
  }
}

export type AppData = ReturnType<typeof create>

const Context = createContext<AppData>()

export function DataProvider(props: ParentProps<{ directory: string }>) {
  return <Context.Provider value={create(props.directory)}>{props.children}</Context.Provider>
}

export function useData() {
  const data = useContext(Context)
  if (!data) throw new Error("useData must be used inside DataProvider")
  return data
}
