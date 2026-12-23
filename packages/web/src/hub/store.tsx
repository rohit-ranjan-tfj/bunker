// Live state from the hub: this Mac's memory and disk, the models on it, and what the engines are doing.

import type { DiskUsage, SupervisorState, SystemSample, Usage } from "@bunker/hub/api"
import {
  createContext,
  createMemo,
  createResource,
  createSignal,
  onCleanup,
  Show,
  useContext,
  type JSX,
  type ParentProps,
} from "solid-js"
import { useClient } from "@/server/client"
import { createHubClient, type EngineSettings, type HubEvent, type LocalModel, type Status } from "./client"

function create(status: Status) {
  const client = useClient()
  const api = createHubClient(client.fetch)
  const [sample, setSample] = createSignal<SystemSample>(status.sample)
  const [disk, setDisk] = createSignal<DiskUsage>(status.disk)
  const [models, { refetch: refetchModels, mutate: setModels }] = createResource(() => api.models.list(), {
    initialValue: [],
  })
  const [engines, setEngines] = createSignal<SupervisorState>()
  const [settings, setSettings] = createSignal<EngineSettings>({ idleUnloadMinutes: 15 })
  const [usage, setUsage] = createSignal<Usage>()
  const [live, setLive] = createSignal(false)
  const listeners = new Set<(event: HubEvent) => void>()

  function apply(event: HubEvent) {
    if (event.type === "system.sample") {
      setSample(event.sample)
      setDisk(event.disk)
    }
    if (event.type === "engines.updated") setEngines(event.state)
    if (event.type === "engines.usage") setUsage(event.usage)
    if (event.type === "models.updated") void refetchModels()
    listeners.forEach((listener) => listener(event))
  }

  async function loadEngines() {
    const info = await api.engines.info()
    setEngines(info.state)
    setSettings(info.settings)
    setUsage(info.recent.at(-1))
  }

  // One event stream for the app's lifetime; after a drop, state is read again so nothing is missed.
  const stop = new AbortController()
  async function follow() {
    while (!stop.signal.aborted) {
      await loadEngines().catch(() => undefined)
      await api
        .events((event) => {
          setLive(true)
          apply(event)
        }, stop.signal)
        .catch(() => undefined)
      setLive(false)
      if (stop.signal.aborted) return
      await new Promise((resolve) => setTimeout(resolve, 1500))
      void refetchModels()
    }
  }
  void follow()
  onCleanup(() => stop.abort())

  const chatModels = createMemo(() =>
    models().filter((model) => model.role === "chat" && model.engine !== "none" && model.engine !== "mflux"),
  )

  return {
    api,
    status,
    sample,
    disk,
    live,
    models,
    chatModels,
    engines,
    settings,
    usage,
    /** The model in memory right now, if any. */
    loaded: createMemo(() => {
      const id = engines()?.loaded?.id
      return id ? models().find((model) => model.id === id) : undefined
    }),
    model: (id: string | undefined) => (id ? models().find((model) => model.id === id) : undefined),
    refresh: {
      models: () => refetchModels(),
      engines: loadEngines,
    },
    async updateModel(id: string, patch: Parameters<typeof api.models.update>[1]) {
      const updated = await api.models.update(id, patch)
      setModels((current) => current.map((model) => (model.id === id ? updated : model)))
      return updated
    },
    async updateEngines(patch: Partial<EngineSettings>) {
      const info = await api.engines.update(patch)
      setSettings(info.settings)
    },
    /** Runs `listener` for every hub event until the calling component is disposed. */
    on(listener: (event: HubEvent) => void) {
      listeners.add(listener)
      onCleanup(() => listeners.delete(listener))
    },
  }
}

export type Hub = ReturnType<typeof create>
export type { LocalModel }

const Context = createContext<Hub>()

function Provide(props: ParentProps<{ status: Status }>) {
  return <Context.Provider value={create(props.status)}>{props.children}</Context.Provider>
}

/** Reads the hub's status once, then provides the live store. */
export function HubProvider(props: ParentProps<{ fallback: JSX.Element }>) {
  const client = useClient()
  const [status] = createResource(() => createHubClient(client.fetch).status())
  return (
    <Show when={status()} fallback={props.fallback} keyed>
      {(loaded) => <Provide status={loaded}>{props.children}</Provide>}
    </Show>
  )
}

export function useHub() {
  const hub = useContext(Context)
  if (!hub) throw new Error("useHub must be used inside HubProvider")
  return hub
}
