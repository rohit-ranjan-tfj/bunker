// Swarms: the hub's side of the Swarms pane. @bunker/swarm does the orchestration; this file gives it model
// calls through the gateway, a place to keep runs, and routes for the app.
//
// Every agent is one request to the same loaded model, so a swarm is as wide as the model's parallel slots and
// never loads a second model.

import {
  createFileStore,
  createSwarm,
  SwarmError,
  templates,
  type Complete,
  type Run,
  type RunSession,
  type SourceDocument,
  type SwarmEvent,
  type Template,
} from "@bunker/swarm"
import { readdir, stat } from "node:fs/promises"
import path from "node:path"
import type { HubEvent, LocalModel, SwarmRunSummary, SwarmsInfo } from "./api"
import { createComplete } from "./complete"
import type { Home } from "./home"
import { HttpError, invalid, type createRouter } from "./router"

export type SwarmsOptions = {
  readonly home: Home
  readonly router: ReturnType<typeof createRouter>
  readonly emit: (event: HubEvent) => void
  /** Where model calls go: the gateway's address and key. */
  readonly gateway: { readonly url: string; readonly key: string }
  readonly models: () => Promise<LocalModel[]>
  readonly defaultModel: () => Promise<string | undefined> | string | undefined
  /** The shape of the model in memory right now, if one is. */
  readonly loaded: () => { readonly id: string; readonly slots: number; readonly contextTokens: number } | undefined
  /** Resolves a folder the user may read from, or refuses. */
  readonly inside: (folder: string) => Promise<string>
  readonly fetch?: typeof fetch
  /** One full agent session, for templates whose agents need tools. */
  readonly runSession?: RunSession
  /** Templates of the hub's own, offered after the built-in ones: those that need the web. */
  readonly templates?: readonly Template[]
}

const statuses: Record<SwarmError["code"], number> = {
  invalid_input: 400,
  unknown_template: 404,
  no_sessions: 409,
  not_found: 404,
  quorum: 409,
  budget: 409,
  cancelled: 409,
}

const DOCUMENT_LIMIT = 200
const DOCUMENT_BYTES = 400 * 1024
const DEPTH = 3
const SKIPPED = new Set(["node_modules", ".git", "dist", "build", "target", ".venv", "__pycache__"])

const summary = (run: Run): SwarmRunSummary => {
  const agents = run.stages.flatMap((stage) => stage.agents)
  return {
    id: run.id,
    template: run.template,
    title: run.title,
    model: run.model,
    status: run.status,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    finishedAt: run.finishedAt,
    tokens: run.tokens,
    agents: agents.length,
    finished: agents.filter((agent) => agent.status === "done").length,
    error: run.error,
  }
}

export function createSwarms(options: SwarmsOptions) {
  const call = createComplete({ gateway: options.gateway, fetch: options.fetch })
  // The shape of the model the latest run was started with, until that model is in memory and reports its own.
  const planned = { slots: 1, contextTokens: 8192 }

  const complete: Complete = (request) =>
    call({
      model: request.model,
      messages: request.messages,
      schema: request.schema,
      maxTokens: request.maxTokens,
      temperature: request.temperature,
      signal: request.signal,
      agent: "swarm",
      kind: request.label ?? "swarm",
    })

  const shape = (model: string) => {
    const loaded = options.loaded()
    return loaded?.id === model ? loaded : undefined
  }
  const current = { model: "" }

  const swarm = createSwarm({
    templates: [...templates, ...(options.templates ?? [])],
    complete,
    runSession: options.runSession,
    // The read-only agent and the one that may change files, by the names in the harness config.
    agents: { explore: "explore", build: "code" },
    store: createFileStore(path.join(options.home.db, "swarms")),
    limit: () => shape(current.model)?.slots ?? planned.slots,
    contextTokens: () => shape(current.model)?.contextTokens ?? planned.contextTokens,
    emit: (event: SwarmEvent) => options.emit({ type: "swarms.updated", event }),
  })

  /** Engine errors become answers the app can show as they are. */
  const safely = <Result>(work: Promise<Result>) =>
    work.catch((cause: unknown) => {
      if (cause instanceof SwarmError) throw new HttpError(statuses[cause.code], cause.message, cause.code)
      throw cause
    })

  async function pick(wanted: unknown) {
    const models = (await options.models()).filter(
      (model) => model.role === "chat" && model.engine !== "none" && model.purpose === undefined,
    )
    const id = typeof wanted === "string" && wanted ? wanted : await options.defaultModel()
    const model =
      models.find((item) => item.id === id) ?? (typeof wanted === "string" && wanted ? undefined : models[0])
    if (!model) throw new HttpError(409, "Install a chat model in Models first.", "no_model")
    return model
  }

  /** The text files in a folder, a few levels deep, as documents for a template. Binary and huge files are left out. */
  async function documents(folder: string) {
    const root = await options.inside(folder)
    const found: SourceDocument[] = []
    const left = { skipped: 0 }
    const walk = async (directory: string, depth: number): Promise<void> => {
      const entries = (await readdir(directory, { withFileTypes: true }).catch(() => [])).toSorted((a, b) =>
        a.name.localeCompare(b.name, undefined, { numeric: true }),
      )
      await entries.reduce(async (earlier, entry) => {
        await earlier
        if (entry.name.startsWith(".") || SKIPPED.has(entry.name)) return
        const full = path.join(directory, entry.name)
        if (entry.isDirectory()) return depth < DEPTH ? walk(full, depth + 1) : undefined
        if (!entry.isFile()) return
        const info = await stat(full).catch(() => undefined)
        if (!info || info.size === 0) return
        if (found.length >= DOCUMENT_LIMIT || info.size > DOCUMENT_BYTES) return void (left.skipped += 1)
        const bytes = new Uint8Array(await Bun.file(full).arrayBuffer())
        // A zero byte near the start is the usual sign of a file that is not text.
        if (bytes.subarray(0, 8192).includes(0)) return void (left.skipped += 1)
        found.push({ id: path.relative(root, full), title: entry.name, text: new TextDecoder().decode(bytes) })
      }, Promise.resolve())
    }
    await walk(root, 1)
    return { folder: root, documents: found, skipped: left.skipped }
  }

  async function info(): Promise<SwarmsInfo> {
    const runs = await swarm.list()
    const active = swarm.active()
    return {
      templates: swarm.templates.map((template) => ({
        name: template.name,
        title: template.title,
        description: template.description,
        fields: template.fields,
        needsSessions: template.needsSessions,
      })),
      runs: runs.toSorted((a, b) => b.createdAt - a.createdAt).map(summary),
      active,
    }
  }

  const router = options.router
  router.get("/swarms", info)

  router.get("/swarms/run", async ({ url }) => {
    const run = await swarm.get(url.searchParams.get("id") ?? "")
    if (!run) throw new HttpError(404, "That run was not found.", "not_found")
    return run
  })

  router.post("/swarms/documents", async ({ body }) => {
    const input = await body<{ path?: string }>()
    if (!input.path) invalid("Give the folder to read.")
    return documents(input.path)
  })

  /** How big a run would be, before starting it. */
  router.post("/swarms/estimate", async ({ body }) => {
    const input = await body<{ template?: string; input?: unknown; model?: string }>()
    const template = swarm.templates.find((item) => item.name === input.template)
    if (!template) throw new HttpError(404, "There is no such template.", "unknown_template")
    const model = await pick(input.model)
    return {
      ...template.estimate(input.input, model.shape.slots, model.shape.contextTokens),
      model: { id: model.id, name: model.name },
      slots: model.shape.slots,
      contextTokens: model.shape.contextTokens,
    }
  })

  async function start(input: { template?: string; input?: unknown; model?: string; title?: string }) {
    if (!input.template) invalid("Choose a template.")
    const model = await pick(input.model)
    planned.slots = model.shape.slots
    planned.contextTokens = model.shape.contextTokens
    current.model = model.id
    const template = input.template
    return safely(
      Promise.resolve().then(() => swarm.start({ template, input: input.input, model: model.id, title: input.title })),
    )
  }

  router.post("/swarms", async ({ body }) =>
    start(await body<{ template?: string; input?: unknown; model?: string; title?: string }>()),
  )

  const act = (name: "cancel" | "resume") =>
    router.post(`/swarms/${name}`, async ({ body }) => {
      const { id } = await body<{ id?: string }>()
      return safely(Promise.resolve().then(() => swarm[name](id ?? "")))
    })
  act("cancel")
  act("resume")

  router.delete("/swarms", async ({ body }) => {
    const { id } = await body<{ id?: string }>()
    await safely(Promise.resolve().then(() => swarm.remove(id ?? "")))
    return { ok: true }
  })

  return { swarm, info, documents, complete, start }
}
