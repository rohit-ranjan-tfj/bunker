// The gateway is the one address the agent harness talks to for local models. It speaks the OpenAI API, asks
// the supervisor to make the requested model ready, forwards the request to whichever engine holds it, and
// measures the reply as it streams past.

import { EngineError, type Supervisor } from "./supervisor"

export type GatewayModel = {
  readonly id: string
  readonly name?: string
  readonly context?: number
  readonly output?: number
  readonly vision?: boolean
  readonly tools?: boolean
  readonly reasoning?: boolean
}

export type Usage = {
  readonly model: string
  readonly path: string
  readonly ok: boolean
  readonly status: number
  readonly promptTokens: number
  readonly completionTokens: number
  /** Time spent waiting for the model to be ready (loading or queued behind a switch). */
  readonly waitMs: number
  /** From sending to the engine until the first generated token. */
  readonly firstTokenMs?: number
  readonly totalMs: number
  /** Generation speed after the first token. */
  readonly tokensPerSecond?: number
  /** Prompt processing speed, when the engine reports it. */
  readonly promptTokensPerSecond?: number
  readonly at: number
  readonly kind?: string
  readonly agent?: string
  readonly sessionID?: string
}

/** What the caller said about a request, from its headers. */
export type RequestContext = {
  /** `primary`, `title`, `compaction`, `generate`, or nothing when the caller is not the harness. */
  readonly kind?: string
  readonly agent?: string
  readonly sessionID?: string
}

export type GatewayOptions = {
  readonly supervisor: Supervisor
  readonly models: () => Promise<readonly GatewayModel[]> | readonly GatewayModel[]
  /** Last chance to adjust a request before it goes to the engine (thinking level, token caps). */
  readonly prepare?: (body: Record<string, unknown>, model: string, context: RequestContext) => Record<string, unknown>
  readonly onUsage?: (usage: Usage) => void
  readonly port?: number
  /** Requests must carry this as a bearer token. Generated when not given. */
  readonly key?: string
}

type Meter = {
  promptTokens: number
  completionTokens: number
  deltas: number
  firstTokenAt?: number
  lastTokenAt?: number
  tokensPerSecond?: number
  promptTokensPerSecond?: number
}

const proxied = new Set(["/v1/chat/completions", "/v1/completions", "/v1/embeddings", "/v1/responses", "/v1/rerank"])

function fail(status: number, message: string, type: string) {
  return Response.json({ error: { message, type, code: type } }, { status })
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

/** Reads one decoded chat chunk or completion for token counts and timings. */
function observe(meter: Meter, payload: unknown, at: number) {
  const body = record(payload)
  if (!body) return
  const usage = record(body.usage)
  if (usage) {
    if (typeof usage.prompt_tokens === "number") meter.promptTokens = usage.prompt_tokens
    if (typeof usage.completion_tokens === "number") meter.completionTokens = usage.completion_tokens
  }
  // llama.cpp reports its own measured speeds on the last chunk.
  const timings = record(body.timings)
  if (timings) {
    if (typeof timings.predicted_per_second === "number") meter.tokensPerSecond = timings.predicted_per_second
    if (typeof timings.prompt_per_second === "number") meter.promptTokensPerSecond = timings.prompt_per_second
  }
  const choice = Array.isArray(body.choices) ? record(body.choices[0]) : undefined
  const delta = record(choice?.delta)
  if (!delta) return
  const produced =
    (typeof delta.content === "string" && delta.content !== "") ||
    (typeof delta.reasoning_content === "string" && delta.reasoning_content !== "") ||
    (typeof delta.reasoning === "string" && delta.reasoning !== "") ||
    Array.isArray(delta.tool_calls)
  if (!produced) return
  meter.deltas += 1
  meter.firstTokenAt ??= at
  meter.lastTokenAt = at
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** Passes a server-sent-events body through unchanged while feeding each event to the meter. */
function tap(body: ReadableStream<Uint8Array>, meter: Meter, done: () => void) {
  const decoder = new TextDecoder()
  const pending = { text: "" }
  const finished = { done: false }
  const finish = () => {
    if (finished.done) return
    finished.done = true
    done()
  }
  const reader = body.getReader()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = await reader.read().catch(() => ({ done: true as const, value: undefined }))
      if (chunk.done || !chunk.value) {
        finish()
        return controller.close()
      }
      const at = performance.now()
      pending.text += decoder.decode(chunk.value, { stream: true })
      const lines = pending.text.split("\n")
      pending.text = lines.pop() ?? ""
      lines
        .filter((line) => line.startsWith("data:") && !line.includes("[DONE]"))
        .forEach((line) => observe(meter, parse(line.slice(5).trim()), at))
      controller.enqueue(chunk.value)
    },
    cancel(reason) {
      finish()
      return reader.cancel(reason)
    },
  })
}

export function startGateway(options: GatewayOptions) {
  const key = options.key ?? crypto.randomUUID().replaceAll("-", "")

  async function forward(request: Request, path: string) {
    const body = record(await request.json().catch(() => undefined))
    if (!body || typeof body.model !== "string")
      return fail(400, "The request needs a JSON body with a model.", "invalid_request")
    const model = body.model
    const started = performance.now()
    const lease = await options.supervisor.acquire(model).catch((cause: unknown) => cause)
    if (lease instanceof EngineError)
      // A model that cannot load will not load on a retry either. A 4xx makes the caller stop and show the reason.
      return fail(lease.code === "unknown_model" ? 404 : 400, lease.message, `engine_${lease.code}`)
    if (lease instanceof Error || !lease || typeof lease !== "object" || !("endpoint" in lease))
      return fail(503, lease instanceof Error ? lease.message : "The engine is not available.", "engine_unavailable")
    const leased = lease as Awaited<ReturnType<Supervisor["acquire"]>>
    const sent = performance.now()
    const context: RequestContext = {
      kind: request.headers.get("x-bunker-request-kind") ?? undefined,
      agent: request.headers.get("x-bunker-agent") ?? undefined,
      sessionID: request.headers.get("x-opencode-session-id") ?? undefined,
    }
    const meter: Meter = { promptTokens: 0, completionTokens: 0, deltas: 0 }
    const settle = (status: number) => {
      leased.release()
      const finishedAt = performance.now()
      const completion = meter.completionTokens || meter.deltas
      const span = meter.firstTokenAt !== undefined && meter.lastTokenAt !== undefined ? meter.lastTokenAt - meter.firstTokenAt : 0
      options.onUsage?.({
        model,
        path,
        ok: status >= 200 && status < 300,
        status,
        promptTokens: meter.promptTokens,
        completionTokens: completion,
        waitMs: Math.round(sent - started),
        firstTokenMs: meter.firstTokenAt === undefined ? undefined : Math.round(meter.firstTokenAt - sent),
        totalMs: Math.round(finishedAt - sent),
        tokensPerSecond:
          meter.tokensPerSecond ?? (span > 0 && completion > 1 ? ((completion - 1) / span) * 1000 : undefined),
        promptTokensPerSecond: meter.promptTokensPerSecond,
        at: Date.now(),
        ...context,
      })
    }
    const outgoing = { ...(options.prepare?.(body, model, context) ?? body), model: leased.endpoint.model }
    const upstream = await fetch(`${leased.endpoint.url}${path.slice(3)}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...leased.endpoint.headers },
      body: JSON.stringify(outgoing),
      signal: request.signal,
    }).catch((cause: unknown) => cause)
    if (!(upstream instanceof Response)) {
      settle(502)
      return fail(502, `The engine did not answer: ${upstream instanceof Error ? upstream.message : String(upstream)}`, "engine_unreachable")
    }
    const type = upstream.headers.get("content-type") ?? "application/json"
    if (!upstream.body) {
      settle(upstream.status)
      return new Response(null, { status: upstream.status })
    }
    if (type.includes("text/event-stream"))
      return new Response(tap(upstream.body, meter, () => settle(upstream.status)), {
        status: upstream.status,
        headers: { "content-type": type, "cache-control": "no-cache" },
      })
    const text = await upstream.text().catch(() => "")
    observe(meter, parse(text), performance.now())
    settle(upstream.status)
    return new Response(text, { status: upstream.status, headers: { "content-type": type } })
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: options.port ?? 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url)
      // Only this machine's own address is a valid Host; anything else is a rebinding attempt from a web page.
      const host = request.headers.get("host") ?? ""
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return fail(403, "Forbidden.", "forbidden")
      if (request.headers.get("authorization") !== `Bearer ${key}`) return fail(401, "A valid key is required.", "unauthorized")
      if (request.method === "GET" && url.pathname === "/v1/models") {
        const models = await options.models()
        return Response.json({
          object: "list",
          data: models.map((model) => ({ id: model.id, object: "model", created: 0, owned_by: "bunker", name: model.name })),
        })
      }
      if (request.method === "POST" && proxied.has(url.pathname)) return forward(request, url.pathname)
      return fail(404, `No route for ${request.method} ${url.pathname}.`, "not_found")
    },
  })

  return {
    url: `http://127.0.0.1:${server.port}/v1`,
    port: server.port,
    key,
    stop: () => server.stop(true),
  }
}

export type Gateway = ReturnType<typeof startGateway>
