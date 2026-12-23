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
  /** What the request's plan reported about it: characters saved, calls repaired, and so on. */
  readonly notes?: Record<string, unknown>
}

/**
 * Watches a streamed reply one event at a time and decides what is sent on. It may hold events back, change
 * them, or ask for the request to be abandoned and sent again with another body.
 */
export type StreamPolicy = {
  event(payload: Record<string, unknown>): {
    readonly emit: readonly Record<string, unknown>[]
    readonly restart?: Record<string, unknown>
  }
  /** The reply ended: whatever was held back. */
  end(): Record<string, unknown>[]
  /** The same for a reply that was not streamed. */
  whole?(payload: Record<string, unknown>): Record<string, unknown>
}

/** How one request is to be handled: the body to send, and optionally a policy for the reply. */
export type RequestPlan = {
  readonly body: Record<string, unknown>
  readonly policy?: StreamPolicy
  /** Read when the request is over and added to its usage record. */
  readonly notes?: () => Record<string, unknown> | undefined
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
  /** Like `prepare`, with a say over the reply as well. Used in place of `prepare` when both are given. */
  readonly plan?: (body: Record<string, unknown>, model: string, context: RequestContext) => RequestPlan
  /** Turns a request away with a reason the caller shows, before anything is loaded. */
  readonly refuse?: (
    context: RequestContext,
    model: string,
  ) => { readonly message: string; readonly code: string } | undefined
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

/**
 * Runs a server-sent-events body through a policy. Each event is decoded, measured, shown to the policy, and
 * whatever the policy returns is sent on. When the policy asks for a restart, the current reply is dropped and
 * `again` supplies the next one, which continues on the same outgoing stream.
 */
function rewrite(
  body: ReadableStream<Uint8Array>,
  policy: StreamPolicy,
  meter: Meter,
  again: (body: Record<string, unknown>) => Promise<ReadableStream<Uint8Array> | undefined>,
  done: () => void,
) {
  const encoder = new TextEncoder()
  const state = { reader: body.getReader(), decoder: new TextDecoder(), text: "", finished: false }
  const finish = () => {
    if (state.finished) return
    state.finished = true
    done()
  }
  const frame = (events: readonly Record<string, unknown>[]) =>
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const close = () => {
        controller.enqueue(encoder.encode(`${frame(policy.end())}data: [DONE]\n\n`))
        finish()
        controller.close()
      }
      // One read may produce nothing to send (the policy is holding it), so read until something goes out.
      for (;;) {
        const chunk = await state.reader.read().catch(() => ({ done: true as const, value: undefined }))
        if (chunk.done || !chunk.value) return close()
        const at = performance.now()
        state.text += state.decoder.decode(chunk.value, { stream: true })
        const lines = state.text.split("\n")
        state.text = lines.pop() ?? ""
        const out: Record<string, unknown>[] = []
        const turn: { restart?: Record<string, unknown> } = {}
        for (const line of lines) {
          if (!line.startsWith("data:")) continue
          const payload = record(parse(line.slice(5).trim()))
          if (!payload) continue
          observe(meter, payload, at)
          const decision = policy.event(payload)
          out.push(...decision.emit)
          if (!decision.restart) continue
          turn.restart = decision.restart
          break
        }
        if (turn.restart) {
          await state.reader.cancel().catch(() => undefined)
          const next = await again(turn.restart)
          if (out.length > 0) controller.enqueue(encoder.encode(frame(out)))
          if (!next) return close()
          state.reader = next.getReader()
          state.decoder = new TextDecoder()
          state.text = ""
          if (out.length > 0) return
          continue
        }
        if (out.length === 0) continue
        controller.enqueue(encoder.encode(frame(out)))
        return
      }
    },
    cancel(reason) {
      finish()
      return state.reader.cancel(reason)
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
    const context: RequestContext = {
      kind: request.headers.get("x-bunker-request-kind") ?? undefined,
      agent: request.headers.get("x-bunker-agent") ?? undefined,
      sessionID: request.headers.get("x-opencode-session-id") ?? undefined,
    }
    // Asked before any model is loaded: a request that will not be served should not empty the memory for it.
    const refused = options.refuse?.(context, model)
    if (refused) {
      options.onUsage?.({
        model,
        path,
        ok: false,
        status: 400,
        promptTokens: 0,
        completionTokens: 0,
        waitMs: 0,
        totalMs: 0,
        at: Date.now(),
        ...context,
        notes: { refused: refused.code },
      })
      return fail(400, refused.message, refused.code)
    }
    const started = performance.now()
    const lease = await options.supervisor.acquire(model).catch((cause: unknown) => cause)
    if (lease instanceof EngineError)
      // A model that cannot load will not load on a retry either. A 4xx makes the caller stop and show the reason.
      return fail(lease.code === "unknown_model" ? 404 : 400, lease.message, `engine_${lease.code}`)
    if (lease instanceof Error || !lease || typeof lease !== "object" || !("endpoint" in lease))
      return fail(503, lease instanceof Error ? lease.message : "The engine is not available.", "engine_unavailable")
    const leased = lease as Awaited<ReturnType<Supervisor["acquire"]>>
    const sent = performance.now()
    const meter: Meter = { promptTokens: 0, completionTokens: 0, deltas: 0 }
    const plan: RequestPlan = options.plan?.(body, model, context) ?? {
      body: options.prepare?.(body, model, context) ?? body,
    }
    const settle = (status: number) => {
      leased.release()
      const finishedAt = performance.now()
      const completion = meter.completionTokens || meter.deltas
      const span =
        meter.firstTokenAt !== undefined && meter.lastTokenAt !== undefined ? meter.lastTokenAt - meter.firstTokenAt : 0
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
        notes: plan.notes?.(),
      })
    }
    const send = (outgoing: Record<string, unknown>) =>
      fetch(`${leased.endpoint.url}${path.slice(3)}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...leased.endpoint.headers },
        body: JSON.stringify({ ...outgoing, model: leased.endpoint.model }),
        signal: request.signal,
      }).catch((cause: unknown) => cause)
    const upstream = await send(plan.body)
    if (!(upstream instanceof Response)) {
      settle(502)
      return fail(
        502,
        `The engine did not answer: ${upstream instanceof Error ? upstream.message : String(upstream)}`,
        "engine_unreachable",
      )
    }
    const type = upstream.headers.get("content-type") ?? "application/json"
    if (!upstream.body) {
      settle(upstream.status)
      return new Response(null, { status: upstream.status })
    }
    const policy = upstream.ok ? plan.policy : undefined
    if (type.includes("text/event-stream")) {
      const again = async (next: Record<string, unknown>) => {
        const retry = await send(next)
        return retry instanceof Response && retry.ok && retry.body ? retry.body : undefined
      }
      const stream = policy
        ? rewrite(upstream.body, policy, meter, again, () => settle(upstream.status))
        : tap(upstream.body, meter, () => settle(upstream.status))
      return new Response(stream, {
        status: upstream.status,
        headers: { "content-type": type, "cache-control": "no-cache" },
      })
    }
    const text = await upstream.text().catch(() => "")
    const payload = parse(text)
    observe(meter, payload, performance.now())
    settle(upstream.status)
    const reply = policy?.whole && record(payload) ? JSON.stringify(policy.whole(record(payload) ?? {})) : text
    return new Response(reply, { status: upstream.status, headers: { "content-type": type } })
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
      if (request.headers.get("authorization") !== `Bearer ${key}`)
        return fail(401, "A valid key is required.", "unauthorized")
      if (request.method === "GET" && url.pathname === "/v1/models") {
        const models = await options.models()
        return Response.json({
          object: "list",
          data: models.map((model) => ({
            id: model.id,
            object: "model",
            created: 0,
            owned_by: "bunker",
            name: model.name,
          })),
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
