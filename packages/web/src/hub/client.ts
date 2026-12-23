// Bunker's own API, served by the hub under /api/bunker in the same server as the harness API.

import type {
  CatalogEntry,
  Download,
  EngineSettings,
  EnginesInfo,
  ErrorBody,
  HubEvent,
  LocalModel,
  ModelSettings,
  RemoteRepo,
  RemoteVariant,
  SearchResult,
  Status,
} from "@bunker/hub/api"

export type {
  CatalogEntry,
  Download,
  EngineSettings,
  EnginesInfo,
  HubEvent,
  LocalModel,
  ModelSettings,
  RemoteRepo,
  RemoteVariant,
  SearchResult,
  Status,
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
      remove: (installedID: string) => call<{ freedBytes: number }>("DELETE", "/library/installed", { id: installedID }),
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
    privacy: {
      get: () => call<{ offline: boolean }>("GET", "/settings/privacy"),
      set: (patch: { offline: boolean }) => call<{ offline: boolean }>("PUT", "/settings/privacy", patch),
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
