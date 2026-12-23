// A stand-in for huggingface.co that serves the three endpoints the library uses, with switches for
// the ways a real download goes wrong. Everything is in memory and bound to a random local port.

export type FakeFile = { readonly path: string; readonly bytes: Uint8Array<ArrayBuffer>; readonly lfs?: boolean }

export type FakeRepo = {
  readonly id: string
  readonly files: readonly FakeFile[]
  readonly tags?: string[]
  readonly library?: string
  readonly pipeline?: string
  readonly gated?: false | "auto" | "manual"
  readonly license?: string
  readonly downloads?: number
  readonly likes?: number
  readonly sha?: string
}

export type FileRequest = {
  readonly repo: string
  readonly path: string
  /** The requested byte range, end exclusive. */
  readonly range?: readonly [number, number]
  readonly status: number
  readonly authorization: string | null
}

const CHUNK = 16 * 1024
const DEFAULT_FIELDS = ["likes", "private", "downloads", "tags", "pipeline_tag", "library_name", "createdAt", "modelId"]

/** Deterministic pseudo-random bytes (xorshift32), so tests can compare hashes. */
export function bytes(seed: number, size: number) {
  const state = { value: seed >>> 0 || 1 }
  return Uint8Array.from({ length: size }, () => {
    state.value ^= state.value << 13
    state.value ^= state.value >>> 17
    state.value ^= state.value << 5
    state.value >>>= 0
    return state.value & 0xff
  })
}

export function sha256(data: Uint8Array) {
  return new Bun.CryptoHasher("sha256").update(data).digest("hex")
}

export function fakeHub(repos: readonly FakeRepo[]) {
  const switches: {
    /** Bytes per second of every file response; 0 sends at full speed. */
    throttle: number
    /** Answer range requests with 200 and the whole file. */
    ignoreRange: boolean
    /** File requests, counted from 1, that are answered with HTTP 500. */
    failures: Set<number>
    /** Answer every file request with this status. */
    status?: number
    /** Path of a file whose bytes are served inverted, while the listing keeps the real hash. */
    corrupt?: string
  } = { throttle: 0, ignoreRange: false, failures: new Set() }
  const files: FileRequest[] = []
  const api: { readonly url: URL; readonly authorization: string | null }[] = []

  const search = (url: URL) => {
    const query = (url.searchParams.get("search") ?? "").toLowerCase()
    const author = url.searchParams.get("author")
    const filter = url.searchParams.get("filter")
    const expand = url.searchParams.getAll("expand[]")
    const sort = url.searchParams.get("sort") === "likes" ? "likes" : "downloads"
    return Response.json(
      repos
        .filter((repo) => repo.id.toLowerCase().includes(query))
        .filter((repo) => !author || repo.id.startsWith(`${author}/`))
        .filter((repo) => !filter || repo.tags?.includes(filter))
        .toSorted((a, b) => (b[sort] ?? 0) - (a[sort] ?? 0))
        .slice(0, Number(url.searchParams.get("limit") ?? 20))
        .map((repo) => {
          const full: Record<string, unknown> = describe(repo)
          // Like the real hub: without `expand[]` only a fixed handful of fields comes back.
          return Object.fromEntries(
            ["_id", "id", ...(expand.length > 0 ? expand : DEFAULT_FIELDS)].map((field) => [field, full[field]]),
          )
        }),
    )
  }

  const info = (segments: string[]) => {
    const repo = repos.find((candidate) => candidate.id === `${segments[0]}/${segments[1]}`)
    // The real hub answers 401, not 404, for an unknown repository when no token is sent.
    if (!repo) return Response.json({ error: "Invalid username or password." }, { status: 401 })
    if (segments[2] === "revision" && segments[3] !== "main" && segments[3] !== repo.sha)
      return Response.json({ error: `Invalid rev id: ${segments[3]}` }, { status: 404 })
    return Response.json({
      ...describe(repo),
      sha: repo.sha ?? "0000000000000000000000000000000000000001",
      disabled: false,
      cardData: repo.license ? { license: repo.license } : {},
      siblings: [
        { rfilename: ".gitattributes", size: 1570, blobId: "a".repeat(40) },
        ...repo.files.map((file) => ({
          rfilename: file.path,
          size: file.bytes.length,
          blobId: "b".repeat(40),
          ...(file.lfs ? { lfs: { sha256: sha256(file.bytes), size: file.bytes.length, pointerSize: 135 } } : {}),
        })),
      ],
    })
  }

  const resolve = (request: Request, segments: string[]) => {
    const repo = repos.find((candidate) => candidate.id === `${segments[0]}/${segments[1]}`)
    const path = segments.slice(4).join("/")
    const file = repo?.files.find((candidate) => candidate.path === path)
    const match = /^bytes=(\d+)-(\d*)$/.exec(request.headers.get("range") ?? "")
    const size = file?.bytes.length ?? 0
    const range = match
      ? ([Number(match[1]), match[2] === "" ? size : Math.min(Number(match[2]) + 1, size)] as const)
      : undefined
    const status =
      switches.status ??
      (switches.failures.has(files.length + 1) ? 500 : !file ? 404 : range && !switches.ignoreRange ? 206 : 200)
    files.push({
      repo: `${segments[0]}/${segments[1]}`,
      path,
      range,
      status,
      authorization: request.headers.get("authorization"),
    })
    if (!file || status >= 400) return Response.json({ error: `HTTP ${status}` }, { status })
    const content = switches.corrupt === path ? file.bytes.map((byte) => byte ^ 0xff) : file.bytes
    const body = status === 206 && range ? content.subarray(range[0], range[1]) : content
    return new Response(switches.throttle > 0 ? paced(body, () => switches.throttle) : body, {
      status,
      headers: {
        "accept-ranges": "bytes",
        ...(status === 206 && range ? { "content-range": `bytes ${range[0]}-${range[1] - 1}/${size}` } : {}),
      },
    })
  }

  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      const segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent)
      if (segments[0] === "api" && segments[1] === "models") {
        api.push({ url, authorization: request.headers.get("authorization") })
        return segments.length === 2 ? search(url) : info(segments.slice(2))
      }
      if (segments[2] === "resolve") return resolve(request, segments)
      return new Response("Not found", { status: 404 })
    },
  })

  return {
    endpoint: `http://localhost:${server.port}`,
    switches,
    /** Every file request so far, in arrival order. */
    files,
    /** Every API request so far. */
    api,
    stop: () => server.stop(true),
  }
}

function describe(repo: FakeRepo) {
  return {
    _id: Bun.hash(repo.id).toString(16),
    id: repo.id,
    modelId: repo.id,
    author: repo.id.slice(0, repo.id.indexOf("/")),
    likes: repo.likes ?? 0,
    private: false,
    downloads: repo.downloads ?? 0,
    tags: [...(repo.tags ?? []), ...(repo.license ? [`license:${repo.license}`] : [])],
    pipeline_tag: repo.pipeline,
    library_name: repo.library,
    gated: repo.gated ?? false,
    createdAt: "2026-03-01T10:00:00.000Z",
    lastModified: "2026-03-02T15:00:30.000Z",
  }
}

/** Sends `data` in small chunks, waiting between them for as long as the current rate asks. */
function paced(data: Uint8Array<ArrayBuffer>, rate: () => number) {
  const position = { at: 0 }
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      if (position.at >= data.length) return controller.close()
      if (rate() > 0) await Bun.sleep((CHUNK / rate()) * 1000)
      controller.enqueue(data.subarray(position.at, position.at + CHUNK))
      position.at += CHUNK
    },
  })
}
