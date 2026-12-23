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
import {
  createHubClient,
  type BenchmarksInfo,
  type Download,
  type EngineSettings,
  type HubEvent,
  type InboxInfo,
  type InboxItem,
  type LocalModel,
  type Notice,
  type Privacy,
  type PrivacyInfo,
  type Status,
} from "./client"

function create(status: Status) {
  const client = useClient()
  const api = createHubClient(client.fetch)
  const [sample, setSample] = createSignal<SystemSample>(status.sample)
  const [disk, setDisk] = createSignal<DiskUsage>(status.disk)
  // A failed read (the server restarting, say) keeps the last list; the event loop reads it again on reconnect.
  const [models, { refetch: refetchModels, mutate: setModels }] = createResource(
    (_: unknown, info: { value?: LocalModel[] }) => api.models.list().catch(() => info.value ?? []),
    { initialValue: [] },
  )
  const [engines, setEngines] = createSignal<SupervisorState>()
  const [settings, setSettings] = createSignal<EngineSettings>({ idleUnloadMinutes: 15 })
  const [usage, setUsage] = createSignal<Usage>()
  const [live, setLive] = createSignal(false)
  const [downloads, setDownloads] = createSignal<Download[]>([])
  const [privacy, setPrivacy] = createSignal<PrivacyInfo>({
    offline: false,
    web: "search",
    search: "duckduckgo",
    services: [],
  })
  const [benchmarks, setBenchmarks] = createSignal<BenchmarksInfo>({ results: [] })
  const [notice, setNotice] = createSignal<Notice | undefined>(status.notice)
  const [inbox, setInbox] = createSignal<InboxInfo>({ items: [], unread: 0 })
  const [arrived, setArrived] = createSignal<InboxItem>()
  const [automationsTick, setAutomationsTick] = createSignal(0)
  const listeners = new Set<(event: HubEvent) => void>()

  function apply(event: HubEvent) {
    if (event.type === "system.sample") {
      setSample(event.sample)
      setDisk(event.disk)
    }
    if (event.type === "system.notice") setNotice(event.notice)
    if (event.type === "engines.updated") setEngines(event.state)
    // Titles and other helper requests are a few tokens long; their speed says nothing about the model.
    if (event.type === "engines.usage" && event.usage.kind !== "title" && event.usage.completionTokens >= 16)
      setUsage(event.usage)
    if (event.type === "models.updated") void refetchModels()
    if (event.type === "automations.updated") setAutomationsTick((value) => value + 1)
    if (event.type === "inbox.updated") {
      void api.inbox
        .info()
        .then(setInbox)
        .catch(() => undefined)
      if (event.arrived) setArrived(event.arrived)
    }
    if (event.type === "benchmarks.updated") setBenchmarks(event.info)
    if (event.type === "downloads.updated")
      setDownloads((current) =>
        current.some((item) => item.id === event.download.id)
          ? current.map((item) => (item.id === event.download.id ? event.download : item))
          : [...current, event.download],
      )
    if (event.type === "downloads.removed") setDownloads((current) => current.filter((item) => item.id !== event.id))
    listeners.forEach((listener) => listener(event))
  }

  async function loadEngines() {
    const info = await api.engines.info()
    setEngines(info.state)
    setSettings(info.settings)
    setUsage(info.recent.findLast((item) => item.kind !== "title" && item.completionTokens >= 16))
    setDownloads(await api.library.downloads.list())
    setPrivacy(await api.privacy.get())
    setBenchmarks(await api.benchmarks.info())
    setInbox(await api.inbox.info())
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

  const runnable = createMemo(() =>
    models().filter((model) => model.role === "chat" && model.engine !== "none" && model.engine !== "mflux"),
  )
  const chatModels = createMemo(() => runnable().filter((model) => model.purpose !== "browser"))
  const browserModels = createMemo(() => runnable().filter((model) => model.purpose === "browser"))

  return {
    api,
    status,
    sample,
    disk,
    live,
    models,
    chatModels,
    browserModels,
    engines,
    settings,
    usage,
    downloads,
    /** Measurements of models on this Mac: the one running now, and the latest result for each model. */
    benchmarks,
    async measure(id: string) {
      setBenchmarks(await api.benchmarks.start(id))
    },
    async stopMeasuring() {
      setBenchmarks(await api.benchmarks.stop())
    },
    /** Downloads that are still moving or waiting. */
    activeDownloads: createMemo(() =>
      downloads().filter((item) => ["queued", "downloading", "verifying", "paused"].includes(item.status)),
    ),
    /** True when the offline lock is on: no search, no downloads, no browser. */
    offline: createMemo(() => privacy().offline),
    async setOffline(value: boolean) {
      setPrivacy(await api.privacy.set({ offline: value }))
    },
    /** Something about the machine the user should know right now, such as a model unloaded for lack of memory. */
    notice,
    /** Reminders that came due and results of tasks that ran by themselves, newest first. */
    inbox,
    setInbox,
    /** The item that just arrived, for a passing note on screen; cleared by whoever showed it. */
    arrived,
    clearArrived: () => setArrived(undefined),
    /** Changes whenever a reminder or scheduled task is made, changed, started or finished. */
    automationsTick,
    /** What may leave this Mac: the offline lock, what agents may do on the web, and the search service. */
    privacy,
    async setPrivacy(patch: Partial<Privacy>) {
      setPrivacy(await api.privacy.set(patch))
    },
    /** Memory that is free for a model right now: what other apps leave, plus what the loaded model holds. */
    freeNowBytes: createMemo(() => {
      const id = engines()?.loaded?.id
      const current = id ? models().find((model) => model.id === id) : undefined
      const held = current ? needNowBytes(current) : 0
      return Math.max(0, status.system.memoryBytes - sample().usedBytes + held)
    }),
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

/**
 * Memory a model needs to answer one conversation: its weights, the engine, and one request's context.
 * The full estimate also counts every parallel request, which only a swarm fills.
 */
export function needNowBytes(model: LocalModel) {
  const estimate = model.plan.estimate
  return estimate.weightsBytes + estimate.overheadBytes + estimate.contextBytes / Math.max(model.shape.slots, 1)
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
  // The server may still be starting, or restarting: keep trying instead of failing the whole app.
  const [status] = createResource(async () => {
    const api = createHubClient(client.fetch)
    for (let attempt = 0; ; attempt++) {
      const result = await api.status().catch((cause: unknown) => (attempt >= 20 ? Promise.reject(cause) : undefined))
      if (result) return result
      await new Promise((resolve) => setTimeout(resolve, Math.min(500 * (attempt + 1), 3000)))
    }
  })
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
