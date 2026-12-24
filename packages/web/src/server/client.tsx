// The connection to the local server: one API client, one event stream, shared by the whole app.

import { OpenCode, type OpenCodeClient, type OpenCodeEvent } from "@opencode/client"
import { createClientConnection } from "@opencode/client/solid"
import { createGlobalEmitter } from "@solid-primitives/event-bus"
import { createContext, onCleanup, useContext, type ParentProps } from "solid-js"

type EventMap = { [Type in OpenCodeEvent["type"]]: Extract<OpenCodeEvent, { type: Type }> }

/** In a build the app is served by the server itself; in development Vite proxies /api and /auth to it. */
export const baseUrl = location.origin

export type Client = {
  readonly api: OpenCodeClient
  readonly baseUrl: string
  readonly authorization: string
  readonly event: {
    readonly on: ReturnType<typeof createGlobalEmitter<EventMap>>["on"]
    readonly listen: ReturnType<typeof createGlobalEmitter<EventMap>>["listen"]
  }
  readonly connection: ReturnType<typeof createClientConnection>
  /** Fetch a server path with credentials, for endpoints the generated client does not cover. */
  readonly fetch: (path: string, init?: RequestInit) => Promise<Response>
}

const Context = createContext<Client>()

/** The signed-in fetch, kept for drawing code that runs outside any component. */
const signedIn: { fetch?: Client["fetch"] } = {}

/** Fetch a server path with credentials from anywhere in the app, once someone is signed in. */
export const signedFetch: Client["fetch"] = (path, init) =>
  signedIn.fetch ? signedIn.fetch(path, init) : Promise.reject(new Error("Not signed in."))

export function ClientProvider(props: ParentProps<{ authorization: string }>) {
  const headers = { authorization: props.authorization }
  const api = OpenCode.make({ baseUrl, headers })
  const events = createGlobalEmitter<EventMap>()
  const connection = createClientConnection(api, {
    onEvent: (event) => events.emit(event.type, event as never),
    pageLifecycle: true,
  })
  onCleanup(() => events.clear())

  const client: Client = {
    api,
    baseUrl,
    authorization: props.authorization,
    event: { on: events.on, listen: events.listen },
    connection,
    fetch: (path, init) =>
      fetch(`${baseUrl}${path}`, { ...init, headers: { ...headers, ...(init?.headers as Record<string, string>) } }),
  }
  signedIn.fetch = client.fetch
  return <Context.Provider value={client}>{props.children}</Context.Provider>
}

export function useClient() {
  const client = useContext(Context)
  if (!client) throw new Error("useClient must be used inside ClientProvider")
  return client
}
