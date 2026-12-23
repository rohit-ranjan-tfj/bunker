// The hub is Bunker's side of the server process: the model library, the engines, the governor and Bunker's
// settings, behind one HTTP handler. The server mounts it under `/api/bunker` (see mount.ts).

import { budget, machine } from "@bunker/governor/fit"
import { disk, facts, sample } from "@bunker/governor/system"
import type { HubEvent, Status } from "./api"
import { createDb } from "./db"
import { availableEngines, createEngines } from "./engines"
import { createEvents } from "./events"
import { createFiles } from "./files"
import { createLibrary } from "./library"
import { resolveHome } from "./home"
import { createModels } from "./models"
import { createRouter, invalid, notFound } from "./router"

export const prefix = "/api/bunker"
export const version = "0.1.0"
const GiB = 1024 ** 3

export type HubOptions = {
  readonly home?: string
  /** Free disk that downloads and generated files never eat into. */
  readonly reserveBytes?: number
  /** How often live system readings are published while someone is listening. */
  readonly sampleEveryMs?: number
  /** Add the scripted fake engine. Also switched on by BUNKER_FAKE_ENGINE=1. */
  readonly fake?: boolean
  /** A different Hugging Face address and fetch, for tests. */
  readonly huggingFace?: { readonly endpoint?: string; readonly fetch?: typeof fetch }
}

export type Hub = Awaited<ReturnType<typeof createHub>>

export async function createHub(options: HubOptions = {}) {
  const home = resolveHome(options.home)
  const db = createDb(home.db)
  const events = createEvents<HubEvent>()
  const router = createRouter(prefix)
  const system = await facts()
  const target = machine(system.memoryBytes)
  const reserveBytes = options.reserveBytes ?? 20 * GiB

  // Readings are only worth taking while a browser is watching.
  const sampler = setInterval(async () => {
    if (events.size() === 0) return
    const [reading, usage] = await Promise.all([sample(), disk(home.root)])
    events.emit({ type: "system.sample", sample: reading, disk: usage })
  }, options.sampleEveryMs ?? 5_000)

  router.get("/status", async (): Promise<Status> => {
    const [reading, usage] = await Promise.all([sample(), disk(home.root)])
    return {
      version,
      home: home.root,
      folders: { chat: home.chat, work: home.work },
      system,
      sample: reading,
      disk: usage,
      reserveBytes,
      modelBudgetBytes: budget(target),
    }
  })

  router.get("/events", () => events.stream())

  const fake = options.fake ?? process.env.BUNKER_FAKE_ENGINE === "1"
  const holder: { engines?: ReturnType<typeof createEngines>; changed?: () => Promise<void> } = {}
  const library = createLibrary({
    home,
    db,
    machine: target,
    reserveBytes,
    emit: events.emit,
    router,
    changed: () => holder.changed?.() ?? Promise.resolve(),
    async beforeRemove(installedID) {
      const model = (await models.list()).find((item) => item.installedID === installedID)
      if (!model) return
      if (holder.engines?.supervisor.state().loaded?.id === model.id) await holder.engines.supervisor.unload()
      models.settings.reset(model.id)
    },
    endpoint: options.huggingFace?.endpoint,
    fetch: options.huggingFace?.fetch,
  })
  const models = createModels({
    installed: () => library.store.list(),
    db,
    machine: target,
    engines: availableEngines(home, fake),
    extra: () => holder.engines?.fakeModels() ?? [],
  })
  const engines = createEngines({ home, db, models, emit: events.emit, router, budgetBytes: budget(target), fake })
  holder.engines = engines
  createFiles({ home, db, router })

  /** Call after anything about installed models or their settings changes. */
  async function modelsChanged() {
    models.invalidate()
    await engines.writeConfig()
    events.emit({ type: "models.updated" })
  }
  holder.changed = modelsChanged

  router.get("/models", () => models.list())
  router.put("/models/settings", async ({ body }) => {
    const { id, ...patch } = await body<{ id?: string } & Record<string, unknown>>()
    if (!id) invalid("Give the id of the model.")
    if (!(await models.get(id))) notFound("That model")
    models.settings.set(id, patch)
    await modelsChanged()
    return models.get(id)
  })
  router.post("/models/settings/reset", async ({ body }) => {
    const { id } = await body<{ id?: string }>()
    if (!id) invalid("Give the id of the model.")
    models.settings.reset(id)
    await modelsChanged()
    return models.get(id)
  })

  await engines.writeConfig()

  return {
    home,
    db,
    events,
    router,
    system,
    machine: target,
    reserveBytes,
    models,
    engines,
    library,
    modelsChanged,
    /** The harness config file Bunker generates; the server is pointed at it. */
    configPath: engines.configPath,
    fetch: router.fetch,
    async close() {
      clearInterval(sampler)
      await library.close()
      await engines.close()
      db.close()
    },
  }
}
