// Engines inside the hub: the supervisor, the gateway the agent harness calls, and the config that tells the
// harness about both.

import { createFakeDriver } from "@bunker/engines/fake/driver"
import { startGateway, type Usage } from "@bunker/engines/gateway"
import { createLlamaCpp } from "@bunker/engines/llamacpp"
import { createOmlx, omlxBinary } from "@bunker/engines/omlx"
import { createSupervisor } from "@bunker/engines/supervisor"
import { OFF, ON, prepare as prepareRequest, type Mode, type PolicyNote } from "@bunker/smallmodel"
import { existsSync } from "node:fs"
import { chmod, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { createCompactionGuard, LOOP_MESSAGE } from "./compaction"
import { bunkerAgents, type Guard, type Personal } from "./agents"
import { serverName, type ToolServer } from "./tools/server"
import type { EngineCache, EngineSettings, EnginesInfo, HubEvent, LocalModel, WebAccess } from "./api"
import type { Db } from "./db"
import type { Home } from "./home"
import type { Models } from "./models"
import { HttpError, invalid, notFound, type createRouter } from "./router"

/** Disk the MLX engine may fill with the start of recent conversations. */
const PROMPT_CACHE_GB = 4

/** The size of everything in a folder, as the disk counts it. Nothing there counts as nothing. */
export async function folderBytes(folder: string) {
  if (!existsSync(folder)) return 0
  const child = Bun.spawn(["du", "-sk", folder], { stdout: "pipe", stderr: "ignore" })
  const text = await new Response(child.stdout).text()
  await child.exited
  return (Number.parseInt(text, 10) || 0) * 1024
}

/** The provider id the agent harness knows local models by. Session model ids are `bunker/<model id>`. */
export const providerID = "bunker"

const defaults: EngineSettings = { idleUnloadMinutes: 15 }

export type EnginesOptions = {
  readonly home: Home
  readonly db: Db
  readonly models: Models
  readonly emit: (event: HubEvent) => void
  readonly router: ReturnType<typeof createRouter>
  /** What agents may do on the web right now, and which search service they use. Off when not given. */
  readonly web?: () => WebAccess
  readonly search?: () => string
  /** Bunker's own tools, served to the harness as a tool server. */
  readonly tools?: ToolServer
  /** Bunker's own source folder, for the Maintain agent. */
  readonly source?: string
  /** What agents are told about the user. Read every time the config is written. */
  readonly personal?: () => Personal | undefined
  /** Whether the data-analysis tools can be offered. */
  readonly analysis?: () => boolean
  /** How agents are kept from Bunker's own keys; see `Guard`. */
  readonly guard?: () => Guard | undefined
  /** Told of every request served, for the usage tally. */
  readonly served?: (usage: Usage) => void
  /** Memory a model may use on this machine, from the governor. */
  readonly budgetBytes: number
  /** Add the scripted fake engine and its models. For tests and for trying the app without weights. */
  readonly fake?: boolean
}

/** Engines present on this machine, by the model format each runs. */
export function availableEngines(
  home: Home,
  fake = false,
): Partial<Record<LocalModel["format"], LocalModel["engine"]>> {
  return {
    ...(existsSync(omlxBinary(home.root)) ? { mlx: "omlx" as const } : {}),
    ...(Bun.which("llama-server") ? { gguf: "llamacpp" as const } : {}),
    ...(fake ? { other: "fake" as const } : {}),
  }
}

export function createEngines(options: EnginesOptions) {
  const settings = options.db.setting<EngineSettings>("engines", defaults)
  const recent: Usage[] = []
  const fake = options.fake ? createFakeDriver({ delay: 15 }) : undefined

  const omlx = createOmlx({
    home: options.home.root,
    logPath: path.join(options.home.logs, "omlx.log"),
    memoryCeilingBytes: options.budgetBytes,
    promptCacheSize: `${PROMPT_CACHE_GB}GB`,
  })
  const supervisor = createSupervisor({
    drivers: [
      omlx,
      createLlamaCpp({ logPath: path.join(options.home.logs, "llamacpp.log") }),
      ...(fake ? [fake.driver] : []),
    ],
    resolve: (id) => options.models.ref(id),
    shape: (model) => options.models.shape(model.id),
    idleUnloadMs: () => settings.get().idleUnloadMinutes * 60_000,
    onChange: (state) => options.emit({ type: "engines.updated", state }),
  })

  // What the gateway needs to know about each model on every request, read once and kept until models change.
  type Known = { readonly thinking: boolean | undefined; readonly mode: Mode }
  const known = new Map<string, Known>()
  async function learn(id: string) {
    const model = await options.models.get(id)
    const choice = model?.settings.thinking
    const base = model?.small ? ON : OFF
    known.set(id, {
      thinking: choice === "on" ? true : choice === "off" ? false : undefined,
      mode: { ...base, thinkingBudgetTokens: model?.settings.thinkingBudget ?? base.thinkingBudgetTokens },
    })
  }

  /** The thinking switch and the output caps for one request. */
  function shape(body: Record<string, unknown>, model: string, context: { kind?: string; agent?: string }) {
    const existing = body.chat_template_kwargs
    const kwargs = existing && typeof existing === "object" ? (existing as Record<string, unknown>) : {}
    // Helper requests write a few words. Thinking first only makes the user wait, and a title with no
    // token limit can run for minutes on a small model.
    if (context.kind === "title")
      return { ...body, max_tokens: 40, chat_template_kwargs: { ...kwargs, enable_thinking: false } }
    if (context.kind === "compaction" || context.agent === "summary")
      return { ...body, chat_template_kwargs: { ...kwargs, enable_thinking: false } }
    if ("enable_thinking" in kwargs) return body
    // The per-model switch decides. Left on automatic, Chat answers at once and the agents that plan and
    // use tools keep the model's own default, which is to think first.
    const choice = known.get(model)?.thinking ?? (context.agent === "chat" ? false : undefined)
    if (choice === undefined) return body
    return { ...body, chat_template_kwargs: { ...kwargs, enable_thinking: choice } }
  }

  const compaction = createCompactionGuard()

  const gateway = startGateway({
    supervisor,
    refuse: (context) =>
      compaction.looping(context) ? { message: LOOP_MESSAGE, code: "bunker_summary_loop" } : undefined,
    models: async () =>
      (await options.models.list())
        .filter((model) => model.role === "chat" && model.engine !== "none" && model.engine !== "mflux")
        .map((model) => ({ id: model.id, name: model.name, context: model.shape.contextTokens })),
    plan(body, model, context) {
      // BUNKER_DUMP_REQUESTS=1 keeps every request body under logs/requests, to see what the harness sends.
      if (process.env.BUNKER_DUMP_REQUESTS === "1")
        void Bun.write(
          path.join(options.home.logs, "requests", `${Date.now()}-${context.kind ?? "direct"}.json`),
          JSON.stringify(body, null, 1),
        )
      const prepared = prepareRequest(shape(body, model, context), known.get(model)?.mode ?? OFF)
      if (process.env.BUNKER_DUMP_REQUESTS === "1")
        void Bun.write(
          path.join(options.home.logs, "requests", `${Date.now()}-${context.kind ?? "direct"}-sent.json`),
          JSON.stringify(prepared.body, null, 1),
        )
      const notes: PolicyNote[] = []
      return {
        body: prepared.body,
        policy: prepared.policy((note) => notes.push(note)),
        notes() {
          const count = (type: PolicyNote["type"]) => notes.filter((note) => note.type === type).length
          const summary = {
            savedChars: prepared.before - prepared.after,
            hints: prepared.hints,
            repeats: prepared.repeats >= 3 ? prepared.repeats : 0,
            stopped: prepared.stopped,
            repaired: count("repaired") + count("text-call"),
            thinkingCut: count("thinking-cut") > 0,
          }
          // Only what happened is worth keeping.
          const kept = Object.entries(summary).filter(([, value]) => value !== 0 && value !== false)
          return kept.length > 0 ? Object.fromEntries(kept) : undefined
        },
      }
    },
    onUsage(usage) {
      recent.push(usage)
      if (recent.length > 200) recent.shift()
      options.emit({ type: "engines.usage", usage })
      options.served?.(usage)
      // Keep each model's latest real speed; a long enough reply is a fair sample.
      if (usage.ok && usage.tokensPerSecond && usage.completionTokens >= 32)
        options.models.recordSpeed(usage.model, {
          tokensPerSecond: Math.round(usage.tokensPerSecond * 10) / 10,
          promptTokensPerSecond: usage.promptTokensPerSecond && Math.round(usage.promptTokensPerSecond),
          firstTokenMs: usage.firstTokenMs,
          at: usage.at,
        })
    },
  })

  /**
   * The model a new conversation starts with: the user's choice, else the largest general model that fits in
   * memory. Models trained for one job (operating a browser) and the scripted test models are never the default.
   */
  function choose(models: readonly LocalModel[]) {
    const general = models.filter((model) => model.purpose === undefined)
    const real = general.filter((model) => model.engine !== "fake")
    return (
      models.find((model) => model.id === settings.get().defaultModel) ??
      real.toSorted((a, b) => b.bytes - a.bytes).find((model) => model.plan.fit === "fits") ??
      real[0] ??
      general[0] ??
      models[0]
    )
  }

  async function defaultModel() {
    const models = (await options.models.list()).filter(
      (model) => model.role === "chat" && model.engine !== "none" && model.engine !== "mflux",
    )
    return choose(models)?.id
  }

  /** The part of the harness config Bunker owns: the local provider, its models, and helper-agent tuning. */
  async function harnessConfig() {
    const models = (await options.models.list()).filter(
      (model) => model.role === "chat" && model.engine !== "none" && model.engine !== "mflux",
    )
    await Promise.all(models.map((model) => learn(model.id)))
    const first = choose(models)
    const web = options.web?.() ?? "off"
    return {
      $schema: "https://opencode.ai/config.json",
      update: "disable",
      share: "disabled",
      providers: {
        [providerID]: {
          name: "On this Mac",
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: gateway.url, apiKey: gateway.key },
          models: Object.fromEntries(
            models.map((model) => [
              model.id,
              {
                name: model.quant ? `${model.name} (${model.quant})` : model.name,
                limit: {
                  context: model.shape.contextTokens,
                  output: Math.min(model.settings.maxOutputTokens ?? 8192, Math.floor(model.shape.contextTokens / 2)),
                },
                capabilities: {
                  tools: model.tools,
                  input: model.vision ? ["text", "image"] : ["text"],
                  output: ["text"],
                  temperature: true,
                },
              },
            ]),
          ),
        },
      },
      ...(first ? { model: `${providerID}/${first.id}` } : {}),
      default_agent: "chat",
      agents: bunkerAgents(web, options.source, options.personal?.(), options.guard?.(), options.analysis?.()),
      ...(options.tools ? { mcp: { servers: { [serverName]: options.tools.config() } } } : {}),
      // The plan tool (todowrite) is opt-in upstream. Every Bunker agent that works in a folder uses it.
      experimental: { todo: true },
      // With the web switched off the harness offers no search tool at all.
      websearch: web === "off" ? false : { provider: options.search?.() ?? "duckduckgo" },
    }
  }

  const configPath = path.join(options.home.state, "bunker.harness.json")

  /** Writes the config file the harness watches. The gateway key in it is only good on this machine. */
  async function writeConfig() {
    known.clear()
    const next = JSON.stringify(await harnessConfig(), null, 2)
    // The harness reloads on every change to the file, so leave it alone when nothing in it changed.
    if ((await readFile(configPath, "utf8").catch(() => "")) === next) return
    const temporary = `${configPath}.tmp`
    await writeFile(temporary, next, { mode: 0o600 })
    await chmod(temporary, 0o600)
    await rename(temporary, configPath)
  }

  function info(): EnginesInfo {
    return { state: supervisor.state(), settings: settings.get(), recent: recent.slice(-50) }
  }

  const router = options.router
  router.get("/engines", info)
  router.put("/engines/settings", async ({ body }) => {
    const patch = await body<Partial<EngineSettings>>()
    if (patch.idleUnloadMinutes !== undefined && !(patch.idleUnloadMinutes >= 0))
      invalid("idleUnloadMinutes must be 0 or more.")
    settings.set({ ...settings.get(), ...patch })
    if ("defaultModel" in patch) await writeConfig()
    return info()
  })
  router.post("/engines/load", async ({ body }) => {
    const { id } = await body<{ id?: string }>()
    if (!id) invalid("Give the id of the model to load.")
    if (!(await options.models.get(id))) notFound("That model")
    const lease = await supervisor.acquire(id).catch((cause: unknown) => {
      throw new HttpError(503, cause instanceof Error ? cause.message : String(cause), "load_failed")
    })
    lease.release()
    return info()
  })
  router.post("/engines/unload", async () => {
    await supervisor.unload()
    return info()
  })

  // The MLX engine keeps the start of recent conversations on disk so a long one does not have to be read again
  // from the top. It fills to its limit in ordinary use, so the space is shown, and can be had back.
  const cacheFolder = path.join(options.home.state, "omlx", "cache")
  const cache = async (): Promise<EngineCache> => ({
    bytes: await folderBytes(cacheFolder),
    limitBytes: PROMPT_CACHE_GB * 1024 ** 3,
  })
  router.get("/engines/cache", cache)
  router.delete("/engines/cache", async () => {
    // Inside a claim no model is in memory and none can load, so the engine can be stopped and its files removed.
    // It starts again by itself with the next request.
    await supervisor.claim("Clearing the model cache", async () => {
      await omlx.stop()
      await rm(cacheFolder, { recursive: true, force: true })
    })
    return cache()
  })

  return {
    supervisor,
    gateway,
    configPath,
    writeConfig,
    defaultModel,
    info,
    fakeModels(): LocalModel[] {
      if (!fake) return []
      const shape = { contextTokens: 32768, slots: 4, cacheBits: 16 as const }
      return ["fake-small", "fake-large"].map((name) => ({
        id: `fake/${name}`,
        installedID: `fake/${name}`,
        repo: `bunker/${name}`,
        name: name === "fake-small" ? "Fake small (scripted)" : "Fake large (scripted)",
        format: "other",
        engine: "fake",
        role: "chat",
        bytes: 0,
        path: "",
        modified: 0,
        vision: false,
        tools: true,
        reasoning: true,
        contextMax: 32768,
        small: name === "fake-small",
        settings: {},
        shape,
        recommended: shape,
        plan: {
          estimate: { weightsBytes: 0, contextBytes: 0, overheadBytes: 0, totalBytes: 0, source: "heuristic" },
          budgetBytes: 0,
          headroomBytes: 0,
          fit: "fits",
        },
        presets: [],
      }))
    },
    async close() {
      gateway.stop()
      await supervisor.close()
    },
  }
}

export type Engines = ReturnType<typeof createEngines>
