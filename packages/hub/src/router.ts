// A small request router for Bunker's own API. Handlers are plain functions over web `Request`s, so they can be
// tested by calling `fetch` on the router with no server running.

export type Context = {
  readonly request: Request
  readonly url: URL
  readonly params: Readonly<Record<string, string>>
  /** The parsed JSON body, or an empty object when there is none. */
  readonly body: <Body extends object = Record<string, unknown>>() => Promise<Body>
}

export type Handler = (context: Context) => unknown

type Route = {
  readonly method: string
  readonly pattern: RegExp
  readonly keys: readonly string[]
  readonly handler: Handler
}

/** An error that becomes an HTTP response with this status and a message the UI can show as it is. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message)
  }
}

export function notFound(what: string): never {
  throw new HttpError(404, `${what} was not found.`, "not_found")
}

export function invalid(message: string): never {
  throw new HttpError(400, message, "invalid")
}

function compile(path: string) {
  const keys: string[] = []
  const source = path
    .split("/")
    .map((segment) => {
      if (segment === "*") {
        keys.push("rest")
        return "(.*)"
      }
      if (!segment.startsWith(":")) return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      keys.push(segment.slice(1))
      return "([^/]+)"
    })
    .join("/")
  return { pattern: new RegExp(`^${source}/?$`), keys }
}

function failure(error: unknown) {
  if (error instanceof HttpError)
    return Response.json({ error: { message: error.message, code: error.code ?? "error" } }, { status: error.status })
  const message = error instanceof Error ? error.message : String(error)
  console.error("[bunker] request failed:", error)
  return Response.json({ error: { message, code: "internal" } }, { status: 500 })
}

export function createRouter(prefix: string) {
  const routes: Route[] = []
  const add = (method: string) => (path: string, handler: Handler) => {
    routes.push({ method, ...compile(prefix + path), handler })
  }

  async function fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const matches = routes.flatMap((route) => {
      const match = route.pattern.exec(url.pathname)
      return match ? [{ route, match }] : []
    })
    if (matches.length === 0) return failure(new HttpError(404, `No route for ${url.pathname}.`, "not_found"))
    const found = matches.find((item) => item.route.method === request.method)
    if (!found) return failure(new HttpError(405, `${request.method} is not allowed on ${url.pathname}.`, "method"))
    const params = Object.fromEntries(
      found.route.keys.map((key, index) => [key, decodeURIComponent(found.match[index + 1] ?? "")]),
    )
    const body = async <Body extends object>() => {
      const text = await request.text()
      if (!text.trim()) return {} as Body
      const parsed: unknown = await Promise.resolve(text)
        .then(JSON.parse)
        .catch(() => invalid("The request body is not valid JSON."))
      if (!parsed || typeof parsed !== "object") return invalid("The request body must be a JSON object.")
      return parsed as Body
    }
    return Promise.resolve()
      .then(() => found.route.handler({ request, url, params, body }))
      .then((result) => (result instanceof Response ? result : Response.json(result ?? { ok: true })))
      .catch(failure)
  }

  return { get: add("GET"), post: add("POST"), put: add("PUT"), patch: add("PATCH"), delete: add("DELETE"), fetch }
}
