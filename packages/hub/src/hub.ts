// The hub is Bunker's side of the server process: the model library, the engines, the governor and Bunker's
// settings, behind one HTTP handler. The server mounts it under `/api/bunker` (see mount.ts).

import { createAccess } from "./access"
import { createAnalysis } from "./analysis"
import os from "node:os"
import path from "node:path"
import { adopt } from "@bunker/engines/children"
import { budget, machine } from "@bunker/governor/fit"
import { initial as initialGuard, step as guardStep, type GuardState } from "@bunker/governor/guard"
import { disk, facts, sample, type SystemSample } from "@bunker/governor/system"
import type { ErrorBody, HubEvent, Notice, Status } from "./api"
import { createApple, createAppleHelper, type AppleHelper } from "./apple"
import { createAutomations } from "./automations"
import { createBackups } from "./backup"
import { createBenchmarks } from "./bench"
import { createDb } from "./db"
import { availableEngines, createEngines } from "./engines"
import { createEvents } from "./events"
import { createFiles } from "./files"
import { createImagesRoutes } from "./images"
import { createPictureSearch } from "./picture-search"
import { createLook } from "./picture-look"
import { createWebPictures } from "./web-pictures"
import { createWebOpener } from "./web-open"
import { createPageReader } from "./web-read"
import { researchTool, webResearch } from "./research"
import { createLibrary } from "./library"
import { createPreviews } from "./preview"
import { createPersonal, type Merger, type Trainer } from "./personal"
import { createPrivacy } from "./privacy"
import { createReference } from "./reference"
import { createBrowserRoutes } from "./browser"
import { createArena } from "./arena"
import { createComplete, createStream } from "./complete"
import { createInbox } from "./inbox"
import { createKnowledgeRoutes } from "./knowledge"
import { createNotifier } from "./notify"
import { createSessions, type SessionsServer } from "./sessions"
import { createSandbox } from "./sandbox"
import { createSwarms } from "./swarms"
import { createUsage } from "./usage"
import { version } from "./version"
import { createVoice } from "./voice"
import { modelTools, type Ask } from "./tools/models"
import { selfTools } from "./tools/self"
import { createToolServer } from "./tools/server"
import { resolveHome } from "./home"
import { checkSettings, createModels } from "./models"
import { createRouter, invalid, notFound } from "./router"

export const prefix = "/api/bunker"
export { version } from "./version"
const GiB = 1024 ** 3

export type HubOptions = {
  readonly home?: string
  /** Free disk that downloads and generated files never eat into. */
  readonly reserveBytes?: number
  /** Stand-ins for the training steps, for tests. */
  readonly personal?: { readonly train?: Trainer; readonly merge?: Merger }
  /** How often live system readings are published while someone is listening. */
  readonly sampleEveryMs?: number
  /** Add the scripted fake engine. Also switched on by BUNKER_FAKE_ENGINE=1. */
  readonly fake?: boolean
  /** A different Hugging Face address and fetch, for tests. */
  readonly huggingFace?: { readonly endpoint?: string; readonly fetch?: typeof fetch }
  /** Bunker's own source folder, when it is not the one this file is in. */
  readonly source?: string
  /** A different interpreter and worker for the image engine, for tests. */
  readonly images?: { readonly python?: string; readonly worker?: string }
  /** `headed` shows the browser's window, for debugging. */
  readonly browser?: { readonly headed?: boolean }
  /** Replaces notifications on the Mac, for tests. */
  readonly notify?: (title: string, body: string) => void
  /** Stands in for macOS's Reminders and Calendar, in tests. */
  readonly apple?: AppleHelper
  /** A different clock for scheduled things, for tests. */
  readonly now?: () => number
  /** The longest one scheduled task may take. */
  readonly taskTimeoutMs?: number
}

export type Hub = Awaited<ReturnType<typeof createHub>>

export async function createHub(options: HubOptions = {}) {
  const home = resolveHome(options.home)
  const db = createDb(home.db)
  const events = createEvents<HubEvent>()
  const router = createRouter(prefix)
  // A model server that outlived a server that died holds memory nothing else will free: stop it first.
  const left = await adopt(path.join(home.state, "engines.json"))
  if (left.length) console.log(`Stopped ${left.length} engine program(s) left running by an earlier server.`)
  const system = await facts()
  const target = machine(system.memoryBytes)
  const reserveBytes = options.reserveBytes ?? 20 * GiB

  const watch: { guard: GuardState; notice?: Notice } = { guard: initialGuard }
  const notify = (notice?: Notice) => {
    watch.notice = notice
    events.emit({ type: "system.notice", notice })
  }

  /** Acts on one reading: an idle model goes when memory is critically short, a busy one gets a warning. */
  async function guard(reading: SystemSample) {
    const loaded = holder.engines?.supervisor.state().loaded
    const next = guardStep(watch.guard, { pressure: reading.pressure, loaded })
    watch.guard = next.state
    if (next.action.type === "unload" && loaded) {
      await holder.engines?.supervisor.unload()
      const name = (await models.list()).find((model) => model.id === loaded.id)?.name ?? "The model"
      return notify({
        level: "info",
        message: `${name} was unloaded because the Mac ran short of memory. It loads again with your next message.`,
        at: Date.now(),
      })
    }
    if (next.action.type === "warn")
      return notify({
        level: "warn",
        message:
          "The Mac is short of memory, so replies are slow. Closing other apps helps, and so does a smaller model or a shorter context in Models.",
        at: Date.now(),
      })
    if (next.action.type === "clear") return notify(undefined)
    // A note about something that already happened goes away by itself.
    if (watch.notice?.level === "info" && Date.now() - watch.notice.at > 60_000) notify(undefined)
  }

  // Readings are worth taking while a browser is watching, or while a model sits in memory and needs guarding.
  const sampler = setInterval(async () => {
    if (events.size() === 0 && !holder.engines?.supervisor.state().loaded) return
    const [reading, usage] = await Promise.all([sample(), disk(home.root)])
    events.emit({ type: "system.sample", sample: reading, disk: usage })
    await guard(reading).catch(() => undefined)
  }, options.sampleEveryMs ?? 5_000)

  router.get("/status", async (): Promise<Status> => {
    const [reading, usage] = await Promise.all([sample(), disk(home.root)])
    return {
      version,
      home: home.root,
      userHome: os.homedir(),
      folders: { chat: home.chat, work: home.work, source },
      system,
      sample: reading,
      disk: usage,
      reserveBytes,
      modelBudgetBytes: budget(target),
      ...(watch.notice ? { notice: watch.notice } : {}),
    }
  })

  router.get("/events", () => events.stream())

  const fake = options.fake ?? process.env.BUNKER_FAKE_ENGINE === "1"
  const holder: {
    reference?: ReturnType<typeof createReference>
    engines?: ReturnType<typeof createEngines>
    changed?: () => Promise<void>
    forget?: (id: string) => void
    knowledge?: ReturnType<typeof createKnowledgeRoutes>
    sandbox?: ReturnType<typeof createSandbox>
    analysis?: ReturnType<typeof createAnalysis>
  } = {}
  // Where Bunker's own source is: the folder the Maintain agent works in.
  const source = options.source ?? path.resolve(import.meta.dir, "../../..")
  // Bunker's own features, offered to agents as tools. Each tool goes through the same routes the app uses.
  const tools = createToolServer({ version })
  const ask: Ask = async <T>(method: string, route: string, body?: unknown) => {
    const response = await router.fetch(
      new Request(`http://bunker.internal${prefix}${route}`, {
        method,
        headers: { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    )
    const parsed: unknown = await response.json().catch(() => undefined)
    if (response.ok) return parsed as T
    const message = (parsed as Partial<ErrorBody> | undefined)?.error?.message
    throw new Error(message ?? `The request failed (${response.status}).`)
  }
  const access = createAccess({ home, router, source })
  createBackups({ home, db, router, version, now: options.now })
  modelTools(ask).forEach(tools.add)
  selfTools({ root: source }).forEach(tools.add)
  const privacy = createPrivacy({
    db,
    router,
    changed: async () => {
      await holder.sandbox?.write()
      await holder.engines?.writeConfig()
    },
  })
  const sandbox = createSandbox({
    home,
    db,
    router,
    web: privacy.web,
    changed: () => holder.engines?.writeConfig() ?? Promise.resolve(),
  })
  holder.sandbox = sandbox
  await sandbox.write()
  const library = createLibrary({
    home,
    db,
    offline: privacy.offline,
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
      holder.forget?.(model.id)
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
  const usage = createUsage({
    db,
    router,
    name: async (id) => (await models.get(id))?.name,
    now: options.now,
  })
  const engines = createEngines({
    home,
    db,
    models,
    emit: events.emit,
    router,
    // The scripted test models say nothing about how this Mac is used.
    served: (served) => (served.model.startsWith("fake/") ? undefined : usage.record(served)),
    budgetBytes: budget(target),
    fake,
    web: privacy.web,
    search: privacy.search,
    tools,
    source,
    personal: () =>
      holder.knowledge && {
        knowledge: holder.knowledge.hasSources(),
        memories: holder.knowledge.memories(),
        reference: holder.reference?.ready() ?? false,
      },
    analysis: () => holder.analysis?.ready() ?? false,
    guard: () => ({
      confined: sandbox.available && sandbox.info().confine,
      hidden: sandbox.policy().hidden,
      user: os.homedir(),
    }),
  })
  holder.engines = engines
  const attached: { server?: SessionsServer } = {}
  const sessions = createSessions({ server: () => attached.server })
  const files = createFiles({ home, db, router })
  const knowledge = createKnowledgeRoutes({
    home,
    db,
    router,
    emit: events.emit,
    models: () => models.list(),
    side: (id) => engines.supervisor.side(id),
    inside: files.inside,
    changed: () => engines.writeConfig(),
    now: options.now,
  })
  holder.knowledge = knowledge
  knowledge.tools.forEach(tools.add)
  const reference = createReference({ home, router, emit: events.emit, changed: () => engines.writeConfig() })
  holder.reference = reference
  tools.add(reference.tool)
  void reference.scan()
  await knowledge.refresh()
  const voice = createVoice({
    home,
    db,
    router,
    models: () => models.list(),
    side: (id) => engines.supervisor.side(id),
    inside: files.inside,
  })
  tools.add(voice.tool)
  const analysis = createAnalysis({
    home,
    router,
    inside: files.inside,
    roots: async () => [...files.recent(), ...(await sessions.directories())],
    strict: sandbox.strict,
  })
  analysis.tools.forEach(tools.add)
  holder.analysis = analysis
  // One opener for every reader of the web, so each site's rules for programs are read once.
  const opener = createWebOpener({})
  const look = createLook({
    complete: createComplete({ gateway: engines.gateway }),
    // Only the model already in memory is asked, and only when it can see: no model is loaded for this.
    async model() {
      const loaded = engines.supervisor.state().loaded
      const model = loaded && (await models.list()).find((item) => item.id === loaded.id)
      return model && model.vision && model.role === "chat" && !model.purpose ? model.id : undefined
    },
  })
  const pictureSearch = createPictureSearch({
    folder: path.join(home.files, "found"),
    web: privacy.web,
    contact: process.env.BUNKER_CONTACT,
    pages: createWebPictures({ opener }),
    look,
  })
  const swarms = createSwarms({
    home,
    router,
    emit: events.emit,
    templates: [
      webResearch({
        access: privacy.web,
        search: opener.search,
        read: createPageReader(opener),
        picture: pictureSearch.keepPage,
        look,
        folder: path.join(home.files, "research"),
        now: options.now,
      }),
    ],
    gateway: engines.gateway,
    models: () => models.list(),
    defaultModel: engines.defaultModel,
    loaded() {
      const loaded = engines.supervisor.state().loaded
      return loaded && { id: loaded.id, slots: loaded.shape.slots, contextTokens: loaded.shape.contextTokens }
    },
    inside: files.inside,
    runSession: (request) => sessions.run({ ...request, asks: "wait" }),
  })
  const browser = createBrowserRoutes({
    home,
    db,
    router,
    emit: events.emit,
    offline: privacy.offline,
    complete: createComplete({ gateway: engines.gateway }),
    models: () => models.list(),
    defaultModel: engines.defaultModel,
    headed: options.browser?.headed,
  })
  tools.add(browser.tool)
  const pictures = createImagesRoutes({
    home,
    router,
    emit: events.emit,
    store: library.store,
    supervisor: engines.supervisor,
    ...options.images,
  })
  tools.add(pictures.tool)
  tools.add(pictureSearch.tool)
  tools.add(
    researchTool({
      access: privacy.web,
      async run(input) {
        // The model already in memory does the work: the conversation that asked is waiting on it anyway.
        const loaded = engines.supervisor.state().loaded
        const run = await swarms.start({
          template: "webResearch",
          input,
          model: loaded?.id,
          title: input.question.replace(/\s+/g, " ").slice(0, 80),
        })
        const done = await swarms.swarm.wait(run.id)
        return { status: done.status, text: done.result?.text, data: done.result?.data, error: done.error }
      },
    }),
  )
  createPreviews({ router, prefix, offline: privacy.offline })
  const arena = createArena({
    db,
    router,
    emit: events.emit,
    stream: createStream({ gateway: engines.gateway }),
    models: async () =>
      (await models.list()).filter((model) => model.role === "chat" && model.engine !== "none" && !model.purpose),
    loaded: () => engines.supervisor.state().loaded?.id,
  })
  const notifier = createNotifier({ db, router, send: options.notify })
  const inbox = createInbox({ db, router, emit: events.emit, notify: notifier.send })
  // Apple Reminders and Calendar are reached through Bunker.app, which sits beside the code folder.
  const linked: { apple?: ReturnType<typeof createApple> } = {}
  const automations = createAutomations({
    home,
    db,
    router,
    emit(event) {
      events.emit(event)
      // A reminder was set, moved or cancelled: its copy in Apple Reminders follows.
      if (event.type === "automations.updated") void linked.apple?.sync()
    },
    inbox,
    sessions,
    defaultModel: engines.defaultModel,
    templates: () => swarms.swarm.templates.map((template) => template.name),
    async swarm(request) {
      // Folders of documents are read now, so a repeating swarm sees what the folder holds today.
      const read = await Promise.all(
        Object.entries(request.folders ?? {}).map(
          async ([field, folder]) => [field, (await swarms.documents(folder)).documents] as const,
        ),
      )
      const filled = { ...(request.input as Record<string, unknown>), ...Object.fromEntries(read) }
      const run = await swarms.start({
        template: request.template,
        input: filled,
        model: request.model,
        title: request.title,
      })
      const done = await swarms.swarm.wait(run.id)
      return { id: run.id, status: done.status, text: done.result?.text, error: done.error }
    },
    now: options.now,
    taskTimeoutMs: options.taskTimeoutMs,
  })
  tools.add(automations.tool)
  const apple = createApple({
    db,
    router,
    // A hub made for tests has no Mac app to ask unless a test hands it one.
    helper:
      options.apple ??
      createAppleHelper({
        app: process.env.BUNKER_APP ?? path.join(path.dirname(source), "Bunker.app"),
        platform: options.fake ? "none" : undefined,
      }),
    reminders: () =>
      automations
        .info()
        .automations.flatMap((item) =>
          item.action.type === "remind" && item.status === "active" && item.nextDue !== undefined
            ? [{ id: item.id, title: item.action.text, due: item.nextDue }]
            : [],
        ),
    now: options.now,
  })
  linked.apple = apple
  tools.add(apple.tool)
  const benchmarks = createBenchmarks({ db, models, engines, emit: events.emit, router, sample })

  /** Call after anything about installed models or their settings changes. */
  async function modelsChanged() {
    models.invalidate()
    await knowledge.refresh()
    await engines.writeConfig()
    events.emit({ type: "models.updated" })
  }
  holder.changed = modelsChanged
  holder.forget = benchmarks.forget
  const personal = createPersonal({
    home,
    db,
    router,
    emit: events.emit,
    // Only models that run in memory on the MLX engine can be taught here.
    bases: async () =>
      (await models.list())
        .filter((model) => model.role === "chat" && model.engine === "omlx" && model.format === "mlx")
        .map((model) => ({ id: model.id, name: model.name, path: model.path, bytes: model.bytes })),
    complete: createComplete({ gateway: engines.gateway }),
    claim: (label, work) => engines.supervisor.claim(label, work),
    room: async () => (await disk(home.models)).freeBytes - reserveBytes,
    installed: modelsChanged,
    ...options.personal,
  })

  router.get("/models", () => models.list())
  // A model folder copied in or taken out by hand is noticed here; the Models pane asks when it opens.
  router.post("/models/rescan", async () => {
    const ids = async () => (await models.list()).map((model) => model.id).join("\n")
    const before = await ids()
    models.invalidate()
    if ((await ids()) !== before) await modelsChanged()
    return models.list()
  })
  router.put("/models/settings", async ({ body }) => {
    const { id, ...patch } = await body<{ id?: string } & Record<string, unknown>>()
    if (!id) invalid("Give the id of the model.")
    if (!(await models.get(id))) notFound("That model")
    const checked = checkSettings(patch)
    if (checked.problem) invalid(checked.problem)
    models.settings.set(id, checked.settings)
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
    benchmarks,
    modelsChanged,
    /** The harness config file Bunker generates; the server is pointed at it. */
    configPath: engines.configPath,
    fetch: router.fetch,
    /** Tells the hub where the server it lives in listens, once that is known. */
    attach(server: SessionsServer) {
      attached.server = server
      // Scheduled tasks start conversations through that server, so the clock starts with it.
      automations.start()
      void apple.sync()
    },
    sessions,
    tools,
    swarms,
    automations,
    inbox,
    async close() {
      clearInterval(sampler)
      await access.close()
      await swarms.swarm.shutdown()
      automations.close()
      apple.close()
      arena.close()
      knowledge.close()
      await personal.close()
      await reference.close()
      await tools.close()
      await browser.close()
      await pictures.close()
      benchmarks.close()
      await library.close()
      await engines.close()
      db.close()
    },
  }
}
