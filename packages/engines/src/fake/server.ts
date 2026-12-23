// A scripted stand-in for a model engine. It speaks the OpenAI chat API and answers from a small script
// language instead of running a model, so the app and its tests can drive whole sessions with no weights
// loaded and the same output every time.
//
// The last user message selects the behaviour:
//   !say <text>             reply with exactly <text>
//   !think <text>           stream some reasoning, then reply with <text>
//   !tool <name> <json>     call tool <name> with <json> arguments, then report its result
//   !tools <n> <name> <json> call the tool <n> times in one turn
//   !long                   a long markdown reply with a list, a table and code
//   !slow <text>            reply slowly (120 ms per token)
//   !error                  fail with HTTP 500
//   !stall                  open the stream and never finish (for stop and timeout tests)
// Anything else gets a short reply that quotes the prompt.
//
// CLI: bun server.ts [--port 8099] [--delay 12]

export type FakeOptions = {
  readonly port?: number
  readonly hostname?: string
  /** Milliseconds between streamed tokens. */
  readonly delay?: number
  readonly models?: readonly string[]
}

export type FakeRequest = {
  readonly model: string
  readonly stream: boolean
  readonly messages: readonly ChatMessage[]
  readonly tools: readonly string[]
  readonly chat_template_kwargs?: Readonly<Record<string, unknown>>
  readonly tool_choice?: unknown
}

type ChatPart = { readonly type?: string; readonly text?: string }
type ChatMessage = {
  readonly role: string
  readonly content?: string | readonly ChatPart[] | null
  readonly tool_calls?: readonly unknown[]
  readonly tool_call_id?: string
}
type ChatBody = {
  readonly model?: string
  readonly stream?: boolean
  readonly messages?: readonly ChatMessage[]
  readonly tools?: readonly { readonly function?: { readonly name?: string } }[]
  readonly stream_options?: { readonly include_usage?: boolean }
  readonly chat_template_kwargs?: Readonly<Record<string, unknown>>
  readonly tool_choice?: unknown
}

type ToolCall = { readonly id: string; readonly name: string; readonly arguments: string }
type Reply = {
  readonly reasoning?: string
  readonly text?: string
  readonly tools?: readonly ToolCall[]
  readonly delay?: number
  readonly status?: number
  readonly stall?: boolean
}

const defaultModels = ["fake-small", "fake-large"] as const

const long = [
  "Here is a longer answer so the layout can be checked.",
  "",
  "## Steps",
  "",
  "1. Read the request.",
  "2. Plan the change.",
  "3. Make the change and check it.",
  "",
  "| Model | Size | Fits |",
  "| --- | --- | --- |",
  "| fake-small | 3 GB | yes |",
  "| fake-large | 12 GB | no |",
  "",
  "```ts",
  "export function add(a: number, b: number) {",
  "  return a + b",
  "}",
  "```",
  "",
  "Inline `code`, **bold**, and a [link](https://example.com).",
].join("\n")

function textOf(message: ChatMessage | undefined) {
  if (!message?.content) return ""
  if (typeof message.content === "string") return message.content
  return message.content.map((part) => part.text ?? "").join("")
}

function tokens(text: string) {
  return text.match(/\s*\S+|\s+/g) ?? []
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** Decides the reply for one request. Pure, so tests can call it directly. */
export function script(body: ChatBody, turn: number): Reply {
  const messages = body.messages ?? []
  const lastUser = messages.findLastIndex((message) => message.role === "user")
  const prompt = textOf(messages[lastUser]).trim()
  const after = messages.slice(lastUser + 1)
  const results = after.filter((message) => message.role === "tool")
  const system = textOf(messages.find((message) => message.role === "system")).toLowerCase()
  // The command is the last line that starts with "!", so prompts wrapped in extra context still work.
  const command = prompt
    .split("\n")
    .map((line) => line.trim())
    .findLast((line) => line.startsWith("!"))
  const [verb, ...rest] = (command ?? "").split(" ")
  const argument = rest.join(" ").trim()

  // Title, summary and compaction requests carry no tools and ask for a short label.
  if (!command && (body.tools ?? []).length === 0 && system.includes("title"))
    return { text: prompt.replace(/\s+/g, " ").split(" ").slice(0, 5).join(" ") || "New conversation" }

  if (verb === "!error") return { status: 500 }
  if (verb === "!stall") return { stall: true }
  if (verb === "!say") return { text: argument }
  if (verb === "!slow") return { text: argument || "A slow reply, one token at a time.", delay: 120 }
  if (verb === "!long") return { text: long }
  if (verb === "!think") {
    // Like a real engine, no thinking when the request switches it off.
    const off = body.chat_template_kwargs?.enable_thinking === false
    return {
      ...(off
        ? {}
        : { reasoning: "The user wants a considered answer. First restate the question, then answer it briefly." }),
      text: argument || "Here is the considered answer.",
    }
  }
  if (verb === "!tool" || verb === "!tools") {
    if (results.length > 0) {
      const summary = results.map((result) => textOf(result).slice(0, 160)).join("\n---\n")
      return { text: `The tool returned:\n\n${summary}` }
    }
    const count = verb === "!tools" ? Math.max(1, Number(rest[0]) || 1) : 1
    const name = (verb === "!tools" ? rest[1] : rest[0]) ?? "read"
    const json = (verb === "!tools" ? rest.slice(2) : rest.slice(1)).join(" ").trim() || "{}"
    return {
      text: "Running that now.",
      tools: Array.from({ length: count }, (_, index) => ({
        id: `call_${turn}_${index}`,
        name,
        arguments: parseJson(json) === undefined ? "{}" : json,
      })),
    }
  }
  return { text: prompt ? `You said: ${prompt.slice(0, 400)}` : "Hello from the fake engine." }
}

function chunk(model: string, id: string, delta: Record<string, unknown>, finish: string | null = null) {
  return {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  }
}

function usage(body: ChatBody, reply: Reply) {
  const prompt = Math.ceil((body.messages ?? []).reduce((total, message) => total + textOf(message).length, 0) / 4)
  const completion = tokens(`${reply.reasoning ?? ""}${reply.text ?? ""}`).length
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion }
}

function stream(body: ChatBody, reply: Reply, id: string, delay: number, signal: AbortSignal) {
  const model = body.model ?? defaultModels[0]
  const encoder = new TextEncoder()
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (value: unknown) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`))
      send(chunk(model, id, { role: "assistant", content: "" }))
      if (reply.stall) {
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))
        return controller.close()
      }
      const step = reply.delay ?? delay
      for (const token of tokens(reply.reasoning ?? "")) {
        if (signal.aborted) return controller.close()
        send(chunk(model, id, { reasoning_content: token }))
        if (step > 0) await pause(step)
      }
      for (const token of tokens(reply.text ?? "")) {
        if (signal.aborted) return controller.close()
        send(chunk(model, id, { content: token }))
        if (step > 0) await pause(step)
      }
      for (const [index, call] of (reply.tools ?? []).entries()) {
        send(
          chunk(model, id, {
            tool_calls: [{ index, id: call.id, type: "function", function: { name: call.name, arguments: "" } }],
          }),
        )
        // Arguments arrive in pieces, as real engines send them.
        for (const piece of call.arguments.match(/.{1,12}/gs) ?? []) {
          send(chunk(model, id, { tool_calls: [{ index, function: { arguments: piece } }] }))
          if (step > 0) await pause(step)
        }
      }
      send(chunk(model, id, {}, reply.tools?.length ? "tool_calls" : "stop"))
      if (body.stream_options?.include_usage)
        send({
          id,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [],
          usage: usage(body, reply),
        })
      controller.enqueue(encoder.encode("data: [DONE]\n\n"))
      controller.close()
    },
  })
}

function complete(body: ChatBody, reply: Reply, id: string) {
  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: body.model ?? defaultModels[0],
    choices: [
      {
        index: 0,
        finish_reason: reply.tools?.length ? "tool_calls" : "stop",
        message: {
          role: "assistant",
          content: reply.text ?? "",
          ...(reply.reasoning ? { reasoning_content: reply.reasoning } : {}),
          ...(reply.tools?.length
            ? {
                tool_calls: reply.tools.map((call) => ({
                  id: call.id,
                  type: "function",
                  function: { name: call.name, arguments: call.arguments },
                })),
              }
            : {}),
        },
      },
    ],
    usage: usage(body, reply),
  }
}

/** Starts the fake engine. `requests` records what it was asked, for assertions. */
export function startFake(options: FakeOptions = {}) {
  const models = options.models ?? defaultModels
  const requests: FakeRequest[] = []
  const server = Bun.serve({
    hostname: options.hostname ?? "127.0.0.1",
    port: options.port ?? 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (request.method === "GET" && url.pathname === "/health") return Response.json({ status: "ok" })
      if (request.method === "GET" && url.pathname === "/v1/models")
        return Response.json({
          object: "list",
          data: models.map((id) => ({ id, object: "model", created: 0, owned_by: "bunker" })),
        })
      if (request.method === "POST" && url.pathname === "/v1/chat/completions") {
        const body = ((await request.json().catch(() => undefined)) ?? {}) as ChatBody
        requests.push({
          model: body.model ?? "",
          stream: body.stream === true,
          messages: body.messages ?? [],
          tools: (body.tools ?? []).flatMap((tool) => (tool.function?.name ? [tool.function.name] : [])),
          ...(body.chat_template_kwargs ? { chat_template_kwargs: body.chat_template_kwargs } : {}),
          ...(body.tool_choice === undefined ? {} : { tool_choice: body.tool_choice }),
        })
        const id = `chatcmpl-fake-${requests.length}`
        const reply = script(body, requests.length)
        if (reply.status)
          return Response.json(
            { error: { message: "The fake engine was told to fail.", type: "server_error" } },
            { status: reply.status },
          )
        if (body.stream)
          return new Response(stream(body, reply, id, options.delay ?? 12, request.signal), {
            headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
          })
        return Response.json(complete(body, reply, id))
      }
      return Response.json({ error: { message: `No route for ${request.method} ${url.pathname}` } }, { status: 404 })
    },
  })
  return {
    url: `http://${server.hostname}:${server.port}/v1`,
    port: server.port,
    requests,
    stop: () => server.stop(true),
  }
}

if (import.meta.main) {
  const flag = (name: string) => {
    const index = process.argv.indexOf(`--${name}`)
    return index === -1 ? undefined : process.argv[index + 1]
  }
  const fake = startFake({ port: Number(flag("port") ?? 8099), delay: Number(flag("delay") ?? 12) })
  console.log(`fake engine listening on ${fake.url}`)
}
