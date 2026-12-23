// Engines inside the hub: the supervisor, the gateway the agent harness calls, and the config that tells the
// harness about both.

import { createFakeDriver } from "@bunker/engines/fake/driver"
import { startGateway, type Usage } from "@bunker/engines/gateway"
import { createLlamaCpp } from "@bunker/engines/llamacpp"
import { createOmlx, omlxBinary } from "@bunker/engines/omlx"
import { createSupervisor } from "@bunker/engines/supervisor"
import { existsSync } from "node:fs"
import { chmod, readFile, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import { bunkerAgents } from "./agents"
import type { EngineSettings, EnginesInfo, HubEvent, LocalModel } from "./api"
import type { Db } from "./db"
import type { Home } from "./home"
import type { Models } from "./models"
import { HttpError, invalid, notFound, type createRouter } from "./router"

/** The provider id the agent harness knows local models by. Session model ids are `bunker/<model id>`. */
export const providerID = "bunker"

const defaults: EngineSettings = { idleUnloadMinutes: 15 }

export type EnginesOptions = {
  readonly home: Home
  readonly db: Db
  readonly models: Models
  readonly emit: (event: HubEvent) => void
  readonly router: ReturnType<typeof createRouter>
  /** Memory a model may use on this machine, from the governor. */
  readonly budgetBytes: number
  /** Add the scripted fake engine and its models. For tests and for trying the app without weights. */
  readonly fake?: boolean
}

/** Engines present on this machine, by the model format each runs. */
export function availableEngines(home: Home, fake = false): Partial<Record<LocalModel["format"], LocalModel["engine"]>> {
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

  const supervisor = createSupervisor({
    drivers: [
      createOmlx({
        home: options.home.root,
        logPath: path.join(options.home.logs, "omlx.log"),
        memoryCeilingBytes: options.budgetBytes,
      }),
      createLlamaCpp({ logPath: path.join(options.home.logs, "llamacpp.log") }),
      ...(fake ? [fake.driver] : []),
    ],
    resolve: (id) => options.models.ref(id),
    shape: (model) => options.models.shape(model.id),
    idleUnloadMs: () => settings.get().idleUnloadMinutes * 60_000,
    onChange: (state) => options.emit({ type: "engines.updated", state }),
  })

  const thinking = new Map<string, boolean | undefined>()
  async function thinkingFor(id: string) {
    if (thinking.has(id)) return thinking.get(id)
    const choice = (await options.models.get(id))?.settings.thinking
    const value = choice === "on" ? true : choice === "off" ? false : undefined
    thinking.set(id, value)
    return value
  }

  const gateway = startGateway({
    supervisor,
    models: async () =>
      (await options.models.list())
        .filter((model) => model.engine !== "none" && model.engine !== "mflux")
        .map((model) => ({ id: model.id, name: model.name, context: model.shape.contextTokens })),
    prepare(body, model, context) {
      // BUNKER_DUMP_REQUESTS=1 keeps every request body under logs/requests, to see what the harness sends.
      if (process.env.BUNKER_DUMP_REQUESTS === "1")
        void Bun.write(
          path.join(options.home.logs, "requests", `${Date.now()}-${context.kind ?? "direct"}.json`),
          JSON.stringify(body, null, 1),
        )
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
      const choice = thinking.get(model) ?? (context.agent === "chat" ? false : undefined)
      if (choice === undefined) return body
      return { ...body, chat_template_kwargs: { ...kwargs, enable_thinking: choice } }
    },
    onUsage(usage) {
      recent.push(usage)
      if (recent.length > 200) recent.shift()
      options.emit({ type: "engines.usage", usage })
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

  /** The part of the harness config Bunker owns: the local provider, its models, and helper-agent tuning. */
  async function harnessConfig() {
    const models = (await options.models.list()).filter(
      (model) => model.role === "chat" && model.engine !== "none" && model.engine !== "mflux",
    )
    await Promise.all(models.map((model) => thinkingFor(model.id)))
    const preferred = settings.get().defaultModel
    const first = models.find((model) => model.id === preferred) ?? models.toSorted((a, b) => b.bytes - a.bytes).find((model) => model.plan.fit === "fits") ?? models[0]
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
      agents: bunkerAgents(),
    }
  }

  const configPath = path.join(options.home.state, "bunker.harness.json")

  /** Writes the config file the harness watches. The gateway key in it is only good on this machine. */
  async function writeConfig() {
    thinking.clear()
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
    if (patch.idleUnloadMinutes !== undefined && !(patch.idleUnloadMinutes >= 0)) invalid("idleUnloadMinutes must be 0 or more.")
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

  return {
    supervisor,
    gateway,
    configPath,
    writeConfig,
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
        settings: {},
        shape,
        recommended: shape,
        plan: {
          estimate: { weightsBytes: 0, contextBytes: 0, overheadBytes: 0, totalBytes: 0, source: "heuristic" },
          budgetBytes: 0,
          headroomBytes: 0,
          fit: "fits",
        },
      }))
    },
    async close() {
      gateway.stop()
      await supervisor.close()
    },
  }
}

export type Engines = ReturnType<typeof createEngines>
