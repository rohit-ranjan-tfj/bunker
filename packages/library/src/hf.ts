// Hugging Face Hub client: repository search, file listings and download URLs.
//
// Only read-only endpoints are used. The endpoint and `fetch` are injectable so the rest of the
// library can be exercised offline against a fake hub.

export type RepoFile = { readonly path: string; readonly size: number; readonly sha256?: string }

export type RepoSummary = {
  readonly id: string
  readonly author: string
  readonly downloads: number
  readonly likes: number
  /** ISO 8601 timestamp as the hub reports it; empty when the hub leaves it out. */
  readonly lastModified: string
  readonly tags: string[]
  readonly pipeline?: string
  readonly library?: string
  readonly gated: boolean
}

export type RepoInfo = RepoSummary & { readonly license?: string; readonly sha?: string; readonly files: RepoFile[] }

export type SearchInput = {
  readonly query: string
  readonly limit?: number
  readonly author?: string
  readonly filter?: string
  readonly sort?: "downloads" | "likes" | "lastModified"
}

export type Hub = ReturnType<typeof createHub>

/** A failed hub request. `status` is the HTTP status, or 0 when the hub could not be reached at all. */
export class HubError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = "HubError"
    this.status = status
  }
}

// Search results carry only id, likes, downloads and tags unless the rest is asked for by name.
// `expand[]` adds exactly these fields; `full=true` would also add every repository's file list.
const SEARCH_FIELDS = [
  "author",
  "downloads",
  "gated",
  "lastModified",
  "library_name",
  "likes",
  "pipeline_tag",
  "private",
  "tags",
]

export function createHub(options: { endpoint?: string; fetch?: typeof fetch; token?: string } = {}) {
  const endpoint = (options.endpoint ?? "https://huggingface.co").replace(/\/+$/, "")
  const fetcher = options.fetch ?? fetch

  /** Headers every hub request should carry; the download queue uses them for file requests. */
  const headers = (): Record<string, string> => (options.token ? { authorization: `Bearer ${options.token}` } : {})

  const json = async (url: string, subject: string): Promise<unknown> => {
    const response = await fetcher(url, { headers: headers() }).catch((cause: unknown) => {
      throw new HubError(0, `Could not reach Hugging Face: ${cause instanceof Error ? cause.message : String(cause)}`)
    })
    if (response.ok)
      return response.json().catch(() => {
        throw new HubError(502, `Hugging Face sent a response for ${subject} that is not JSON`)
      })
    await response.body?.cancel()
    throw new HubError(response.status, describe(response.status, subject))
  }

  return {
    headers,

    async search(input: SearchInput): Promise<RepoSummary[]> {
      const url = new URL(`${endpoint}/api/models`)
      url.searchParams.set("search", input.query)
      url.searchParams.set("limit", String(input.limit ?? 20))
      url.searchParams.set("sort", input.sort ?? "downloads")
      url.searchParams.set("direction", "-1")
      if (input.author) url.searchParams.set("author", input.author)
      if (input.filter) url.searchParams.set("filter", input.filter)
      SEARCH_FIELDS.forEach((field) => url.searchParams.append("expand[]", field))
      const body = await json(url.toString(), "the model search")
      if (!Array.isArray(body)) throw new HubError(502, "Hugging Face sent an unexpected search response")
      return body.map(summary).filter((repo) => repo.id !== "")
    },

    async info(repo: string, revision?: string): Promise<RepoInfo> {
      const at = revision === undefined ? "" : `/revision/${encodeURIComponent(revision)}`
      const subject = revision === undefined ? repo : `${repo} at revision ${revision}`
      const raw = record(await json(`${endpoint}/api/models/${segments(repo)}${at}?blobs=true`, subject))
      const base = summary(raw)
      return {
        ...base,
        license:
          text(record(raw.cardData).license) ??
          base.tags.find((tag) => tag.startsWith("license:"))?.slice("license:".length),
        sha: text(raw.sha),
        files: (Array.isArray(raw.siblings) ? raw.siblings : []).flatMap(file),
      }
    },

    /** The `/resolve/` URL of one file. It redirects to a CDN and honours `Range`. */
    url(repo: string, path: string, revision = "main") {
      return `${endpoint}/${segments(repo)}/resolve/${encodeURIComponent(revision)}/${segments(path)}`
    },
  }
}

function summary(value: unknown): RepoSummary {
  const raw = record(value)
  const id = text(raw.id) ?? text(raw.modelId) ?? ""
  return {
    id,
    author: text(raw.author) ?? (id.includes("/") ? id.slice(0, id.indexOf("/")) : ""),
    downloads: count(raw.downloads),
    likes: count(raw.likes),
    lastModified: text(raw.lastModified) ?? text(raw.createdAt) ?? "",
    tags: Array.isArray(raw.tags) ? raw.tags.filter((tag): tag is string => typeof tag === "string") : [],
    pipeline: text(raw.pipeline_tag),
    library: text(raw.library_name),
    // `false` for open repositories, otherwise the approval mode ("auto" or "manual").
    gated: typeof raw.gated === "string" || raw.gated === true,
  }
}

function file(value: unknown): RepoFile[] {
  const raw = record(value)
  const path = text(raw.rfilename)
  if (path === undefined) return []
  const lfs = record(raw.lfs)
  // For large files `size` can be the size of the pointer; the real size is on the LFS record.
  return [{ path, size: typeof lfs.size === "number" ? lfs.size : count(raw.size), sha256: text(lfs.sha256) }]
}

function describe(status: number, subject: string) {
  // The hub also answers 401 for repositories that do not exist when no token is sent.
  if (status === 401 || status === 403)
    return `Hugging Face refused access to ${subject}: it needs a login or licence acceptance, or it does not exist`
  if (status === 404) return `${subject} was not found on Hugging Face`
  if (status === 429) return "Hugging Face is rate limiting requests; try again in a moment"
  return `Hugging Face answered HTTP ${status} for ${subject}`
}

function segments(path: string) {
  return path.split("/").map(encodeURIComponent).join("/")
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {}
}

function text(value: unknown) {
  return typeof value === "string" ? value : undefined
}

function count(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}
