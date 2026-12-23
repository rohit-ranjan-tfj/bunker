// Bunker's own features as tools any agent can call: finding and installing models now, pictures, reminders
// and the rest as they arrive.
//
// The hub serves them on a loopback address in the Model Context Protocol's plain request-and-answer form
// (JSON-RPC over HTTP POST), and the harness config names that address as a tool server. The harness then offers
// them like any other tool, under its own permission rules, with no patch to the harness.

import { randomBytes, timingSafeEqual } from "node:crypto"

export type ToolResult = { readonly text: string; readonly failed?: boolean }

export type HubTool = {
  /** Lower-case words joined by underscores. The harness shows it to the model as `bunker_<name>`. */
  readonly name: string
  /** One or two plain sentences: what it does and when to use it. Small models read every word on every turn. */
  readonly description: string
  /** JSON Schema of the arguments: an object. */
  readonly parameters: Record<string, unknown>
  readonly run: (args: Record<string, unknown>) => Promise<string | ToolResult> | string | ToolResult
}

/** The name the harness gives the server in its config, and so the prefix of every tool's name. */
export const serverName = "bunker"

const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"]

type Rpc = { readonly jsonrpc: "2.0"; readonly id?: unknown; readonly method: string; readonly params?: unknown }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isRpc = (value: unknown): value is Rpc =>
  isRecord(value) && value.jsonrpc === "2.0" && typeof value.method === "string"

const fault = (id: unknown, code: number, message: string) => ({
  jsonrpc: "2.0",
  id: id ?? null,
  error: { code, message },
})

const same = (a: string, b: string) => {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

export function createToolServer(options: { readonly version: string; readonly key?: string }) {
  const tools = new Map<string, HubTool>()
  const key = options.key ?? randomBytes(24).toString("hex")

  /** Runs one tool. A tool that throws becomes a failed result the model can read, never a broken connection. */
  async function call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const tool = tools.get(name)
    if (!tool) return { text: `There is no tool called ${name}.`, failed: true }
    return Promise.resolve()
      .then(() => tool.run(args))
      .then((result) => (typeof result === "string" ? { text: result } : result))
      .catch((cause: unknown) => ({ text: cause instanceof Error ? cause.message : String(cause), failed: true }))
  }

  const methods: Record<string, (params: unknown) => Promise<unknown> | unknown> = {
    initialize: (params) => {
      const asked = isRecord(params) && typeof params.protocolVersion === "string" ? params.protocolVersion : ""
      return {
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: serverName, version: options.version },
      }
    },
    ping: () => ({}),
    "tools/list": () => ({
      tools: [...tools.values()].map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.parameters,
      })),
    }),
    "tools/call": async (params) => {
      const name = isRecord(params) && typeof params.name === "string" ? params.name : ""
      const args = isRecord(params) && isRecord(params.arguments) ? params.arguments : {}
      const result = await call(name, args)
      return { content: [{ type: "text", text: result.text }], isError: result.failed === true }
    },
  }

  /** Answers one message. A notification (no id) gets no answer. */
  async function answer(message: unknown): Promise<unknown> {
    if (!isRpc(message)) return fault(isRecord(message) ? message.id : null, -32600, "Not a JSON-RPC 2.0 request.")
    if (message.id === undefined) return undefined
    const method = methods[message.method]
    if (!method) return fault(message.id, -32601, `Unknown method ${message.method}.`)
    return Promise.resolve()
      .then(() => method(message.params))
      .then((result) => ({ jsonrpc: "2.0", id: message.id, result }))
      .catch((cause: unknown) => fault(message.id, -32603, cause instanceof Error ? cause.message : String(cause)))
  }

  async function fetch(request: Request): Promise<Response> {
    if (!same(request.headers.get("authorization") ?? "", `Bearer ${key}`))
      return Response.json({ error: "Not allowed." }, { status: 401 })
    // A page in a browser cannot be the caller: it would send an Origin, and the harness does not.
    if (request.headers.get("origin")) return Response.json({ error: "Not allowed." }, { status: 403 })
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } })
    const parsed: unknown = await request.json().catch(() => undefined)
    if (parsed === undefined) return Response.json(fault(null, -32700, "The body is not JSON."), { status: 400 })
    if (Array.isArray(parsed)) {
      const answers = (await Promise.all(parsed.map(answer))).filter((item) => item !== undefined)
      return answers.length === 0 ? new Response(null, { status: 202 }) : Response.json(answers)
    }
    const single = await answer(parsed)
    return single === undefined ? new Response(null, { status: 202 }) : Response.json(single)
  }

  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch })

  return {
    add(tool: HubTool) {
      tools.set(tool.name, tool)
    },
    list: () => [...tools.values()],
    call,
    fetch,
    url: `http://127.0.0.1:${server.port}/`,
    key,
    /** The entry for the harness config's tool servers. */
    config() {
      return {
        type: "remote" as const,
        url: `http://127.0.0.1:${server.port}/`,
        headers: { Authorization: `Bearer ${key}` },
        oauth: false as const,
        // Small local models call tools directly; the script-writing mode is off for them anyway.
        codemode: false,
        protocol: "legacy" as const,
      }
    },
    async close() {
      await server.stop(true)
    },
  }
}

export type ToolServer = ReturnType<typeof createToolServer>

/** Reads an argument as text, or says which one is missing. */
export function text(args: Record<string, unknown>, name: string) {
  const value = args[name]
  if (typeof value === "string" && value.trim()) return value.trim()
  throw new Error(`Give ${name} as text.`)
}
