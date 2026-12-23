// One model call through the gateway, for the parts of the hub that talk to a model themselves (swarms, the
// browser task runner). Agent sessions do not come through here; the harness makes their calls.

export type CompletePart =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly mime: string; readonly data: Uint8Array }

export type CompleteMessage = {
  readonly role: "system" | "user" | "assistant"
  readonly content: string | readonly CompletePart[]
}

export type CompleteInput = {
  readonly model: string
  readonly messages: readonly CompleteMessage[]
  /** JSON Schema the reply should satisfy. Engines that refuse one are asked without it; check the reply anyway. */
  readonly schema?: object
  readonly maxTokens?: number
  readonly temperature?: number
  readonly topP?: number
  readonly signal?: AbortSignal
  /** Recorded with the usage: who asked, and what for. */
  readonly agent: string
  readonly kind?: string
}

export type CompleteOutput = { text: string; promptTokens?: number; completionTokens?: number; durationMs: number }

type Reply = {
  choices?: { message?: { content?: string | null } }[]
  usage?: { prompt_tokens?: number; completion_tokens?: number }
  error?: { message?: string }
}

const content = (value: CompleteMessage["content"]) =>
  typeof value === "string"
    ? value
    : value.map((part) =>
        part.type === "text"
          ? { type: "text", text: part.text }
          : {
              type: "image_url",
              image_url: { url: `data:${part.mime};base64,${Buffer.from(part.data).toString("base64")}` },
            },
      )

export function createComplete(options: {
  readonly gateway: { readonly url: string; readonly key: string }
  readonly fetch?: typeof fetch
}) {
  const send = options.fetch ?? fetch
  // Models whose engine refused a reply schema; they are asked without one from then on.
  const plain = new Set<string>()

  return async function complete(input: CompleteInput): Promise<CompleteOutput> {
    const started = Date.now()
    const ask = (structured: boolean) =>
      send(`${options.gateway.url}/chat/completions`, {
        method: "POST",
        signal: input.signal,
        headers: {
          authorization: `Bearer ${options.gateway.key}`,
          "content-type": "application/json",
          "x-bunker-agent": input.agent,
          "x-bunker-request-kind": input.kind ?? input.agent,
        },
        body: JSON.stringify({
          model: input.model,
          messages: input.messages.map((message) => ({ role: message.role, content: content(message.content) })),
          stream: false,
          ...(input.maxTokens ? { max_tokens: input.maxTokens } : {}),
          ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
          ...(input.topP === undefined ? {} : { top_p: input.topP }),
          // Short, structured answers: thinking would multiply the time of every one of them.
          chat_template_kwargs: { enable_thinking: false },
          ...(structured
            ? { response_format: { type: "json_schema", json_schema: { name: "reply", schema: input.schema } } }
            : {}),
        }),
      })
    const structured = input.schema !== undefined && !plain.has(input.model)
    const first = await ask(structured)
    // Calls that start together may each be refused once before the engine is known to refuse.
    const refused = structured && first.status === 400
    if (refused) plain.add(input.model)
    const response = refused ? await ask(false) : first
    const body = (await response.json().catch(() => ({}))) as Reply
    if (!response.ok) throw new Error(body.error?.message ?? `The model call failed (${response.status}).`)
    return {
      text: body.choices?.[0]?.message?.content ?? "",
      promptTokens: body.usage?.prompt_tokens,
      completionTokens: body.usage?.completion_tokens,
      durationMs: Date.now() - started,
    }
  }
}

export type CompleteCall = ReturnType<typeof createComplete>

export type StreamInput = {
  readonly model: string
  readonly messages: readonly CompleteMessage[]
  readonly maxTokens?: number
  readonly temperature?: number
  /** Whether the model may think before it answers. */
  readonly thinking?: boolean
  readonly signal?: AbortSignal
  readonly agent: string
  /** Called with each piece as it arrives: part of the answer, or part of the thinking before it. */
  readonly onText: (piece: string, kind: "answer" | "thinking") => void
}

export type StreamOutput = {
  text: string
  thinking: string
  promptTokens?: number
  completionTokens?: number
  /** From sending the request to the first piece of anything, which includes loading the model. */
  firstMs?: number
  /** From the first piece to the last. */
  writingMs: number
  durationMs: number
}

type Chunk = {
  choices?: { delta?: { content?: string | null; reasoning_content?: string | null; reasoning?: string | null } }[]
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null
  error?: { message?: string }
}

/** One model call whose answer arrives in pieces, for the parts of the hub that show it as it is written. */
export function createStream(options: {
  readonly gateway: { readonly url: string; readonly key: string }
  readonly fetch?: typeof fetch
}) {
  const send = options.fetch ?? fetch
  return async function stream(input: StreamInput): Promise<StreamOutput> {
    const started = Date.now()
    const response = await send(`${options.gateway.url}/chat/completions`, {
      method: "POST",
      signal: input.signal,
      headers: {
        authorization: `Bearer ${options.gateway.key}`,
        "content-type": "application/json",
        "x-bunker-agent": input.agent,
        "x-bunker-request-kind": input.agent,
      },
      body: JSON.stringify({
        model: input.model,
        messages: input.messages.map((message) => ({ role: message.role, content: content(message.content) })),
        stream: true,
        stream_options: { include_usage: true },
        ...(input.maxTokens ? { max_tokens: input.maxTokens } : {}),
        ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
        chat_template_kwargs: { enable_thinking: input.thinking === true },
      }),
    })
    if (!response.ok || !response.body) {
      const body = (await response.json().catch(() => ({}))) as Chunk
      throw new Error(body.error?.message ?? `The model call failed (${response.status}).`)
    }
    const out: StreamOutput = { text: "", thinking: "", writingMs: 0, durationMs: 0 }
    const times = { first: 0, last: 0 }
    const take = (line: string) => {
      if (!line.startsWith("data:")) return
      const data = line.slice(5).trim()
      if (!data || data === "[DONE]") return
      const chunk = (() => {
        try {
          return JSON.parse(data) as Chunk
        } catch {
          // A line cut in the middle is not a chunk; the rest of it arrives with the next read.
          return undefined
        }
      })()
      if (!chunk) return
      if (chunk.error?.message) throw new Error(chunk.error.message)
      if (chunk.usage) {
        out.promptTokens = chunk.usage.prompt_tokens
        out.completionTokens = chunk.usage.completion_tokens
      }
      const delta = chunk.choices?.[0]?.delta
      const thought = delta?.reasoning_content ?? delta?.reasoning ?? ""
      const said = delta?.content ?? ""
      if (!thought && !said) return
      times.last = Date.now()
      if (!times.first) times.first = times.last
      if (thought) {
        out.thinking += thought
        input.onText(thought, "thinking")
      }
      if (said) {
        out.text += said
        input.onText(said, "answer")
      }
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    const state = { rest: "" }
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      const lines = (state.rest + decoder.decode(value, { stream: true })).split("\n")
      state.rest = lines.pop() ?? ""
      lines.forEach((line) => take(line.trim()))
    }
    take(state.rest.trim())
    out.durationMs = Date.now() - started
    out.firstMs = times.first ? times.first - started : undefined
    out.writingMs = times.first ? times.last - times.first : 0
    return out
  }
}

export type StreamCall = ReturnType<typeof createStream>
