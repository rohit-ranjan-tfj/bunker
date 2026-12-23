// Bunker's own API, served by the hub under /api/bunker in the same server as the harness API.

import type {
  Benchmark,
  BenchmarksInfo,
  CatalogEntry,
  Download,
  EngineSettings,
  EnginesInfo,
  ErrorBody,
  HubEvent,
  ImageJob,
  ImageModel,
  ImagePreset,
  ImageRecord,
  ImagesInfo,
  ImagesState,
  LocalModel,
  ModelSettings,
  Notice,
  Preset,
  RemoteRepo,
  RemoteVariant,
  SearchResult,
  BrowserApproval,
  BrowserInfo,
  BrowserInput,
  BrowserSessionInfo,
  BrowserSettings,
  BrowserTask,
  Status,
  Privacy,
  PrivacyInfo,
  SwarmAgent,
  SwarmField,
  SwarmRun,
  SwarmRunSummary,
  ArenaAnswer,
  ArenaInfo,
  ArenaInput,
  ArenaRun,
  Automation,
  AutomationAction,
  AutomationPreview,
  AutomationsInfo,
  InboxInfo,
  InboxItem,
  NotificationSettings,
  SwarmsInfo,
  SwarmTemplate,
  WebAccess,
} from "@bunker/hub/api"

export type {
  ArenaAnswer,
  ArenaInfo,
  ArenaInput,
  ArenaRun,
  Benchmark,
  BenchmarksInfo,
  CatalogEntry,
  Download,
  EngineSettings,
  EnginesInfo,
  HubEvent,
  ImageJob,
  ImageModel,
  ImagePreset,
  ImageRecord,
  ImagesInfo,
  ImagesState,
  LocalModel,
  ModelSettings,
  Notice,
  Preset,
  Privacy,
  PrivacyInfo,
  RemoteRepo,
  RemoteVariant,
  SearchResult,
  BrowserApproval,
  BrowserInfo,
  BrowserInput,
  BrowserSessionInfo,
  BrowserSettings,
  BrowserTask,
  Status,
  SwarmAgent,
  SwarmField,
  SwarmRun,
  SwarmRunSummary,
  Automation,
  AutomationAction,
  AutomationPreview,
  AutomationsInfo,
  InboxInfo,
  InboxItem,
  NotificationSettings,
  SwarmsInfo,
  SwarmTemplate,
  WebAccess,
}

/** What the form sends to make or change an automation: when, how often, and what happens. */
export type AutomationInput = {
  name?: string
  when: string
  repeat: string
  action: AutomationAction
}

export type BrowserActionResult = { ok: boolean; message: string; urlChanged: boolean; code?: string }
export type BrowserFrameMeta = { at: number; width: number; height: number }

export type SwarmEstimate = {
  agents: number
  stages: number
  waves: number
  slots: number
  contextTokens: number
  model: { id: string; name: string }
}
export type SwarmDocument = { id: string; title?: string; text: string }
export type SwarmDocuments = { folder: string; documents: SwarmDocument[]; skipped: number }

/** What the app sends to ask for a picture. Anything left out takes the model's default. */
export type ImageRequest = {
  prompt: string
  model?: string
  width?: number
  height?: number
  steps?: number
  seed?: number
  guidance?: number
  strength?: number
}

export class HubError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message)
  }
}

type Fetcher = (path: string, init?: RequestInit) => Promise<Response>

const prefix = "/api/bunker"

export function createHubClient(fetcher: Fetcher) {
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetcher(`${prefix}${path}`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    })
    const text = await response.text()
    const parsed: unknown = text ? JSON.parse(text) : undefined
    if (response.ok) return parsed as T
    const error = (parsed as ErrorBody | undefined)?.error
    throw new HubError(response.status, error?.message ?? `The request failed (${response.status}).`, error?.code)
  }

  return {
    get: <T>(path: string) => call<T>("GET", path),
    post: <T>(path: string, body?: unknown) => call<T>("POST", path, body ?? {}),
    put: <T>(path: string, body: unknown) => call<T>("PUT", path, body),
    delete: <T>(path: string, body?: unknown) => call<T>("DELETE", path, body),
    status: () => call<Status>("GET", "/status"),
    models: {
      list: () => call<LocalModel[]>("GET", "/models"),
      update: (id: string, patch: ModelSettings) => call<LocalModel>("PUT", "/models/settings", { id, ...patch }),
      reset: (id: string) => call<LocalModel>("POST", "/models/settings/reset", { id }),
    },
    benchmarks: {
      info: () => call<BenchmarksInfo>("GET", "/benchmarks"),
      start: (id: string) => call<BenchmarksInfo>("POST", "/benchmarks", { id }),
      stop: () => call<BenchmarksInfo>("POST", "/benchmarks/stop"),
    },
    engines: {
      info: () => call<EnginesInfo>("GET", "/engines"),
      load: (id: string) => call<EnginesInfo>("POST", "/engines/load", { id }),
      unload: () => call<EnginesInfo>("POST", "/engines/unload"),
      update: (patch: Partial<EngineSettings>) => call<EnginesInfo>("PUT", "/engines/settings", patch),
    },
    library: {
      catalog: () => call<CatalogEntry[]>("GET", "/library/catalog"),
      search: (input: { query: string; format: "all" | "mlx" | "gguf"; sort: "downloads" | "recent" }) =>
        call<SearchResult[]>(
          "GET",
          `/library/search?${new URLSearchParams({ q: input.query, format: input.format, sort: input.sort })}`,
        ),
      repo: (id: string) => call<RemoteRepo>("GET", `/library/repo?${new URLSearchParams({ id })}`),
      remove: (installedID: string) =>
        call<{ freedBytes: number }>("DELETE", "/library/installed", { id: installedID }),
      downloads: {
        list: () => call<Download[]>("GET", "/library/downloads"),
        start: (input: { repo: string; variant?: string; companions?: string[] }) =>
          call<Download>("POST", "/library/downloads", input),
        pause: (id: string) => call<Download[]>("POST", "/library/downloads/pause", { id }),
        resume: (id: string) => call<Download[]>("POST", "/library/downloads/resume", { id }),
        cancel: (id: string) => call<Download[]>("POST", "/library/downloads/cancel", { id }),
        clear: (id: string) => call<Download[]>("POST", "/library/downloads/clear", { id }),
      },
    },
    images: {
      info: () => call<ImagesInfo>("GET", "/images"),
      gallery: () => call<ImageRecord[]>("GET", "/images/gallery"),
      generate: (input: ImageRequest) => call<ImageJob>("POST", "/images/generate", input),
      edit: (input: ImageRequest & { from?: string; references?: string[] }) =>
        call<ImageJob>("POST", "/images/edit", input),
      upscale: (from: string) => call<ImageJob>("POST", "/images/upscale", { from }),
      cancel: (id: string) => call<ImageJob>("POST", "/images/jobs/cancel", { id }),
      remove: (id: string) => call<{ ok: boolean }>("DELETE", "/images/gallery", { id }),
      release: () => call<ImagesState>("POST", "/images/release"),
      /** Sends one picture from the user to use as a reference; answers with where it was put. */
      async reference(file: Blob) {
        const response = await fetcher(`${prefix}/images/reference`, {
          method: "POST",
          body: file,
          headers: { "content-type": file.type },
        })
        const parsed: unknown = await response.json().catch(() => undefined)
        if (response.ok) return parsed as { path: string; bytes: number }
        const error = (parsed as ErrorBody | undefined)?.error
        throw new HubError(response.status, error?.message ?? "The picture could not be sent.", error?.code)
      },
      /** A picture's bytes, small for the grid or whole. The caller owns the object URL it makes from them. */
      async picture(id: string, size: "thumb" | "file") {
        const response = await fetcher(`${prefix}/images/${size}?${new URLSearchParams({ id })}`)
        if (!response.ok) throw new HubError(response.status, "The picture could not be read.")
        return response.blob()
      },
    },
    browser: {
      info: () => call<BrowserInfo>("GET", "/browser"),
      settings: (patch: Partial<BrowserSettings>) => call<BrowserInfo>("PUT", "/browser/settings", patch),
      open: (url?: string) => call<BrowserSessionInfo>("POST", "/browser/sessions", { url }),
      close: (id: string) => call<{ ok: boolean }>("DELETE", "/browser/sessions", { id }),
      go: (id: string, url: string) => call<BrowserActionResult>("POST", "/browser/navigate", { id, url }),
      move: (id: string, to: "back" | "forward" | "reload") =>
        call<BrowserActionResult>("POST", "/browser/navigate", { id, to }),
      control: (id: string, owner: "user" | "agent") =>
        call<{ ok: boolean }>("POST", "/browser/control", { id, owner }),
      input: (id: string, input: BrowserInput) => call<{ ok: boolean }>("POST", "/browser/input", { id, input }),
      start: (input: { goal: string; session?: string; url?: string; driver?: string }) =>
        call<BrowserTask>("POST", "/browser/tasks", input),
      stop: (id: string) => call<{ ok: boolean }>("POST", "/browser/tasks/stop", { id }),
      answer: (id: string, approved: boolean, remember = false) =>
        call<{ ok: boolean }>("POST", "/browser/approvals", { id, approved, remember }),
      /** The newest picture of a tab, or nothing when there is none newer than `after`. */
      async frame(id: string, after: number) {
        const response = await fetcher(`${prefix}/browser/frame?${new URLSearchParams({ id, after: String(after) })}`)
        if (response.status === 204) return undefined
        if (!response.ok) throw new HubError(response.status, "The page could not be shown.")
        const meta = JSON.parse(response.headers.get("x-bunker-frame") ?? "{}") as Partial<BrowserFrameMeta>
        return {
          blob: await response.blob(),
          at: meta.at ?? Date.now(),
          width: meta.width ?? 1280,
          height: meta.height ?? 720,
        }
      },
    },
    swarms: {
      info: () => call<SwarmsInfo>("GET", "/swarms"),
      run: (id: string) => call<SwarmRun>("GET", `/swarms/run?${new URLSearchParams({ id })}`),
      start: (input: { template: string; input: unknown; model?: string; title?: string }) =>
        call<SwarmRun>("POST", "/swarms", input),
      estimate: (input: { template: string; input: unknown; model?: string }) =>
        call<SwarmEstimate>("POST", "/swarms/estimate", input),
      documents: (path: string) => call<SwarmDocuments>("POST", "/swarms/documents", { path }),
      cancel: (id: string) => call<SwarmRun>("POST", "/swarms/cancel", { id }),
      resume: (id: string) => call<SwarmRun>("POST", "/swarms/resume", { id }),
      remove: (id: string) => call<{ ok: boolean }>("DELETE", "/swarms", { id }),
    },
    automations: {
      info: () => call<AutomationsInfo>("GET", "/automations"),
      create: (input: AutomationInput) => call<Automation>("POST", "/automations", input),
      update: (id: string, input: AutomationInput) => call<Automation>("PUT", "/automations", { id, ...input }),
      preview: (input: { when: string; repeat: string }) =>
        call<AutomationPreview>("POST", "/automations/preview", input),
      pause: (id: string) => call<Automation>("POST", "/automations/pause", { id }),
      resume: (id: string) => call<Automation>("POST", "/automations/resume", { id }),
      run: (id: string) => call<Automation>("POST", "/automations/run", { id }),
      remove: (id: string) => call<{ ok: boolean }>("DELETE", "/automations", { id }),
    },
    inbox: {
      info: () => call<InboxInfo>("GET", "/inbox"),
      read: (input: { id?: string; all?: boolean; read?: boolean }) => call<InboxInfo>("POST", "/inbox/read", input),
      /** Removes one item, or with `read: true` everything that has been read. */
      remove: (input: { id?: string; read?: boolean }) => call<InboxInfo>("DELETE", "/inbox", input),
    },
    arena: {
      info: () => call<ArenaInfo>("GET", "/arena"),
      run: (id: string) => call<ArenaRun>("GET", `/arena/run?${new URLSearchParams({ id })}`),
      start: (input: ArenaInput) => call<ArenaRun>("POST", "/arena", input),
      stop: () => call<ArenaInfo>("POST", "/arena/stop"),
      pick: (id: string, model?: string) => call<ArenaRun>("POST", "/arena/pick", { id, model }),
      remove: (id: string) => call<ArenaInfo>("DELETE", "/arena", { id }),
    },
    notifications: {
      get: () => call<NotificationSettings>("GET", "/settings/notifications"),
      set: (patch: Partial<NotificationSettings>) =>
        call<NotificationSettings>("PUT", "/settings/notifications", patch),
    },
    privacy: {
      get: () => call<PrivacyInfo>("GET", "/settings/privacy"),
      set: (patch: Partial<Privacy>) => call<PrivacyInfo>("PUT", "/settings/privacy", patch),
    },
    /**
     * Reads the hub's event stream until it ends or `signal` aborts. Resolves either way; the caller decides
     * whether to connect again. `fetch` is used instead of EventSource so the credential stays in a header.
     */
    async events(onEvent: (event: HubEvent) => void, signal: AbortSignal) {
      const response = await fetcher(`${prefix}/events`, { signal, headers: { accept: "text/event-stream" } })
      if (!response.ok || !response.body) throw new HubError(response.status, "The event stream did not open.")
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
      let buffered = ""
      while (true) {
        const { value, done } = await reader.read()
        if (done) return
        buffered += value
        const frames = buffered.split("\n\n")
        buffered = frames.pop() ?? ""
        frames.forEach((frame) => {
          const data = frame
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart())
            .join("\n")
          if (!data) return
          onEvent(JSON.parse(data) as HubEvent)
        })
      }
    },
  }
}

export type HubClient = ReturnType<typeof createHubClient>
