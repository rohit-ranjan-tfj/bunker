// Agent sessions started by Bunker itself: a swarm stage that needs tools, a scheduled task, a reminder that
// runs a prompt. The hub lives inside the server but talks to it the way the app does, over its own API on the
// loopback address, so a session started here is an ordinary session: it shows in its pane, with its history.

export type SessionsServer = { readonly url: string; readonly password: string }

export type RunInput = {
  readonly agent: string
  /** The folder the agent works in. */
  readonly directory: string
  readonly model: string
  readonly prompt: string
  readonly signal?: AbortSignal
  /**
   * What happens when the agent asks for permission. `wait`: the question stays open for the user to answer in
   * the app. `reject`: nobody is there, so the answer is no and the agent carries on without it.
   */
  readonly asks: "wait" | "reject"
  /** Gives up after this long. Default 30 minutes. */
  readonly timeoutMs?: number
}

export type RunOutput = {
  readonly sessionID: string
  /** The agent's last message. */
  readonly text: string
  /** Questions that were answered with a no because nobody was there. */
  readonly rejected: readonly string[]
  readonly seconds: number
}

type Part = { type?: string; text?: string }
type Message = { type?: string; content?: Part[] | string }
type Permission = { id: string; action?: string; resources?: string[] }

const POLL_MS = 800

/** Responses come as the value itself or wrapped in `data`. */
const unwrap = <Value>(body: unknown): Value =>
  (body && typeof body === "object" && "data" in body ? (body as { data: Value }).data : body) as Value

const list = <Item>(body: unknown): Item[] => {
  const value = unwrap<unknown>(body)
  if (Array.isArray(value)) return value as Item[]
  if (value && typeof value === "object")
    return (Object.values(value).find((item) => Array.isArray(item)) as Item[] | undefined) ?? []
  return []
}

export function createSessions(options: { server: () => SessionsServer | undefined; fetch?: typeof fetch }) {
  const send = options.fetch ?? fetch

  async function call(method: string, route: string, body?: unknown) {
    const server = options.server()
    if (!server) throw new Error("Bunker's server is still starting. Try again in a moment.")
    const response = await send(`${server.url}${route}`, {
      method,
      headers: {
        authorization: `Basic ${Buffer.from(`opencode:${server.password}`).toString("base64")}`,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await response.text()
    const parsed: unknown = text ? JSON.parse(text) : undefined
    if (!response.ok) throw new Error(`The session could not be driven (${response.status} on ${route}).`)
    return parsed
  }

  /** Starts a session, sends one prompt and waits until the agent has nothing more to do. */
  async function run(input: RunInput): Promise<RunOutput> {
    const started = Date.now()
    const session = unwrap<{ id: string }>(
      await call("POST", "/api/session", {
        agent: input.agent,
        location: { directory: input.directory },
        model: { providerID: "bunker", id: input.model },
      }),
    )
    const base = `/api/session/${session.id}`
    const stop = () => void call("POST", `${base}/interrupt`).catch(() => undefined)
    input.signal?.addEventListener("abort", stop, { once: true })
    const rejected: string[] = []
    const deadline = started + (input.timeoutMs ?? 30 * 60_000)

    const settle = async (): Promise<Message[]> => {
      if (input.signal?.aborted) throw new Error("Stopped.")
      if (Date.now() > deadline) {
        stop()
        throw new Error("The session ran out of time.")
      }
      await Bun.sleep(POLL_MS)
      if (input.asks === "reject") {
        const waiting = list<Permission>(await call("GET", `${base}/permission`))
        await Promise.all(
          waiting.map((item) => {
            rejected.push([item.action, ...(item.resources ?? [])].filter(Boolean).join(" "))
            return call("POST", `${base}/permission/${item.id}/reply`, { decision: "reject" })
          }),
        )
      }
      const messages = list<Message>(await call("GET", `${base}/context`))
      return messages.length > 1 && messages.at(-1)?.type === "idle" ? messages : settle()
    }

    await call("POST", `${base}/prompt`, { text: input.prompt })
    const messages = await settle().finally(() => input.signal?.removeEventListener("abort", stop))
    const last = messages.findLast(
      (message) =>
        message.type === "assistant" &&
        Array.isArray(message.content) &&
        message.content.some((part) => part.type === "text" && part.text?.trim()),
    )
    const text = Array.isArray(last?.content)
      ? last.content
          .filter((part) => part.type === "text")
          .map((part) => part.text ?? "")
          .join("\n")
          .trim()
      : ""
    return { sessionID: session.id, text, rejected, seconds: Math.round((Date.now() - started) / 1000) }
  }

  /** The folders of recent conversations: the places the user has chosen to let agents work in. */
  async function directories(limit = 200): Promise<string[]> {
    if (!options.server()) return []
    const listed = (await call("GET", `/api/session?limit=${limit}&order=desc`).catch(() => undefined)) as
      | { data?: { location?: { directory?: string } }[] }
      | undefined
    const found = (listed?.data ?? []).flatMap((session) =>
      typeof session.location?.directory === "string" ? [session.location.directory] : [],
    )
    return [...new Set(found)]
  }

  return { run, directories, ready: () => options.server() !== undefined }
}

export type Sessions = ReturnType<typeof createSessions>
