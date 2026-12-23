// The supervisor decides which model is in memory.
//
// A 16 GB Mac holds one heavy model at a time, so every request for a model goes through `acquire`. If that
// model is loaded the request proceeds at once. If another is loaded, the supervisor waits for its requests to
// finish, unloads it, loads the new one, and only then lets the request through. Heavy jobs that are not a
// language model (image generation) take the same lock through `claim`, so they never share memory with one.

import type { Driver, Endpoint, EngineState, ModelRef, RunShape } from "./types"

export type LoadedState = {
  readonly id: string
  readonly engine: string
  readonly shape: RunShape
  readonly bytes: number
  readonly since: number
  readonly lastUsed: number
  /** Requests in flight. */
  readonly active: number
}

export type SupervisorState = {
  readonly engines: readonly EngineState[]
  readonly loaded?: LoadedState
  readonly loading?: { readonly id: string; readonly engine: string; readonly stage: string; readonly since: number }
  /** A heavy non-model job (for example an image) that holds memory right now. */
  readonly claim?: { readonly label: string; readonly since: number }
  readonly error?: { readonly id: string; readonly message: string; readonly at: number }
  /** Small helper models (search, speech) held beside the chat model. */
  readonly sides?: readonly {
    readonly id: string
    readonly engine: string
    readonly bytes: number
    readonly lastUsed: number
  }[]
}

export type Lease = { readonly endpoint: Endpoint; readonly release: () => void }

export type SupervisorOptions = {
  readonly drivers: readonly Driver[]
  /** Finds an installed model by id. */
  readonly resolve: (id: string) => Promise<ModelRef | undefined> | ModelRef | undefined
  /** The shape this model should be loaded with right now. Read on every acquire, so setting changes apply. */
  readonly shape: (model: ModelRef) => Promise<RunShape> | RunShape
  /** Unload a model after this long without requests. 0 keeps it loaded. */
  readonly idleUnloadMs?: () => number
  /** How long to wait for a model's requests to finish before unloading it anyway. */
  readonly drainTimeoutMs?: number
  readonly onChange?: (state: SupervisorState) => void
  readonly now?: () => number
}

type Loaded = {
  model: ModelRef
  shape: RunShape
  driver: Driver
  endpoint: Endpoint
  since: number
  lastUsed: number
  active: number
  /** Requests waiting for a free slot, oldest first. Called with true when handed a slot. */
  waiting: ((granted: boolean) => void)[]
}

/** A helper model that runs beside the chat model. */
type Side = { model: ModelRef; driver: Driver; endpoint: Endpoint; lastUsed: number; pid?: number }

export class EngineError extends Error {
  constructor(
    message: string,
    readonly code: "unknown_model" | "no_engine" | "load_failed",
  ) {
    super(message)
  }
}

const sameShape = (a: RunShape, b: RunShape) =>
  a.contextTokens === b.contextTokens &&
  a.slots === b.slots &&
  a.cacheBits === b.cacheBits &&
  !!a.pinWeights === !!b.pinWeights &&
  !!a.fromDisk === !!b.fromDisk

export function createSupervisor(options: SupervisorOptions) {
  const now = options.now ?? Date.now
  const state: {
    loaded?: Loaded
    loading?: SupervisorState["loading"]
    claim?: SupervisorState["claim"]
    error?: SupervisorState["error"]
    /** Transitions waiting or running. While this is above zero no request takes the fast path. */
    pending: number
    queue: Promise<unknown>
    drained: (() => void)[]
    idle?: ReturnType<typeof setTimeout>
    /** Tells the holder of the claim that a model request is waiting for the memory. */
    wanted?: () => void
    closed: boolean
    sides: Map<string, Side>
    sideIdle?: ReturnType<typeof setTimeout>
  } = { pending: 0, queue: Promise.resolve(), drained: [], closed: false, sides: new Map() }

  function snapshot(): SupervisorState {
    const loaded = state.loaded
    return {
      engines: options.drivers.map((driver) => driver.state()),
      loaded: loaded && {
        id: loaded.model.id,
        engine: loaded.driver.kind,
        shape: loaded.shape,
        bytes: loaded.model.bytes,
        since: loaded.since,
        lastUsed: loaded.lastUsed,
        active: loaded.active,
      },
      loading: state.loading,
      claim: state.claim,
      error: state.error,
      sides: Array.from(state.sides.values(), (side) => ({
        id: side.model.id,
        engine: side.driver.kind,
        bytes: side.model.bytes,
        lastUsed: side.lastUsed,
      })),
    }
  }

  const changed = () => options.onChange?.(snapshot())

  /**
   * Hands out one slot of the loaded model. `granted` means a finishing request passed its slot straight to
   * this one, so the count of requests in flight does not change.
   */
  function lease(loaded: Loaded, granted = false): Lease {
    if (!granted) loaded.active += 1
    loaded.lastUsed = now()
    clearTimeout(state.idle)
    changed()
    const released = { done: false }
    return {
      endpoint: loaded.endpoint,
      release() {
        if (released.done) return
        released.done = true
        loaded.lastUsed = now()
        const next = state.loaded === loaded ? loaded.waiting.shift() : undefined
        if (next) return next(true)
        loaded.active -= 1
        if (loaded.active === 0) state.drained.splice(0).forEach((resolve) => resolve())
        scheduleIdle()
        changed()
      },
    }
  }

  /** Takes a slot now if one is free and nobody is ahead in line; otherwise waits in line for one. */
  async function slot(loaded: Loaded, id: string): Promise<Lease> {
    if (state.loaded !== loaded) return acquire(id)
    if (loaded.active < loaded.shape.slots && loaded.waiting.length === 0) return lease(loaded)
    const granted = await new Promise<boolean>((resolve) => loaded.waiting.push(resolve))
    // Woken without a slot means the model was unloaded while this request waited.
    if (!granted) return acquire(id)
    return lease(loaded, true)
  }

  function scheduleIdle() {
    clearTimeout(state.idle)
    const after = options.idleUnloadMs?.() ?? 0
    const loaded = state.loaded
    if (!loaded || loaded.active > 0 || after <= 0 || state.closed) return
    state.idle = setTimeout(() => {
      if (state.loaded !== loaded || loaded.active > 0 || state.pending > 0) return
      void unload().catch(() => undefined)
    }, after)
  }

  /** Runs one transition at a time. */
  function serial<Result>(work: () => Promise<Result>) {
    state.pending += 1
    const run = state.queue.then(work, work)
    state.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run.finally(() => {
      state.pending -= 1
    })
  }

  async function drain() {
    const loaded = state.loaded
    if (!loaded || loaded.active === 0) return
    const timeout = options.drainTimeoutMs ?? 600_000
    await Promise.race([new Promise<void>((resolve) => state.drained.push(resolve)), Bun.sleep(timeout)])
  }

  async function release() {
    const loaded = state.loaded
    if (!loaded) return
    await drain()
    state.loaded = undefined
    loaded.waiting.splice(0).forEach((resolve) => resolve(false))
    changed()
    await loaded.driver.unload(loaded.model).catch(() => undefined)
    changed()
  }

  async function switchTo(id: string): Promise<Loaded> {
    const model = await options.resolve(id)
    if (!model) throw new EngineError(`The model "${id}" is not installed.`, "unknown_model")
    const driver = options.drivers.find((candidate) => candidate.formats.includes(model.format))
    if (!driver) throw new EngineError(`No engine can run ${model.format} models.`, "no_engine")
    const shape = await options.shape(model)
    const current = state.loaded
    if (current && current.model.id === id && sameShape(current.shape, shape)) return current
    await release()
    state.error = undefined
    state.loading = { id, engine: driver.kind, stage: "Starting", since: now() }
    changed()
    const endpoint = await driver
      .load(model, shape, (stage) => {
        state.loading = { id, engine: driver.kind, stage, since: state.loading?.since ?? now() }
        changed()
      })
      .catch((cause: unknown) => {
        const message = cause instanceof Error ? cause.message : String(cause)
        state.loading = undefined
        state.error = { id, message, at: now() }
        changed()
        throw new EngineError(message, "load_failed")
      })
    const loaded: Loaded = { model, shape, driver, endpoint, since: now(), lastUsed: now(), active: 0, waiting: [] }
    state.loaded = loaded
    state.loading = undefined
    changed()
    return loaded
  }

  /**
   * Waits until `id` is loaded and a slot is free, then returns where to send the request. Call `release` when
   * the request ends. A model serves at most `shape.slots` requests at once; the rest wait their turn here, so
   * a swarm cannot push the engine past the memory planned for it.
   */
  async function acquire(id: string): Promise<Lease> {
    const current = state.loaded
    if (current && current.model.id === id && state.pending === 0) {
      const shape = await options.shape(current.model)
      // Re-check after the await: a transition may have started meanwhile.
      if (state.loaded === current && state.pending === 0 && sameShape(current.shape, shape)) return slot(current, id)
    }
    // A job that holds the memory only to stay warm can give it back now instead of when it would have anyway.
    state.wanted?.()
    // Take the slot inside the transition when one is free, so the next transition cannot unload the model
    // between its load and this request's first use.
    const result = await serial(async (): Promise<{ lease: Lease } | { loaded: Loaded }> => {
      const loaded = await switchTo(id)
      if (loaded.active < loaded.shape.slots && loaded.waiting.length === 0) return { lease: lease(loaded) }
      return { loaded }
    })
    return "lease" in result ? result.lease : slot(result.loaded, id)
  }

  /** Unloads whatever is loaded, after its requests finish. */
  function unload() {
    return serial(release)
  }

  async function dropSides(only?: (side: Side) => boolean) {
    const dropped = Array.from(state.sides.values()).filter((side) => !only || only(side))
    dropped.forEach((side) => state.sides.delete(side.model.id))
    for (const side of dropped) await side.driver.sideUnload?.(side.model).catch(() => undefined)
    if (dropped.length > 0) changed()
  }

  function scheduleSideIdle() {
    clearTimeout(state.sideIdle)
    const after = options.idleUnloadMs?.() ?? 0
    if (after <= 0 || state.closed || state.sides.size === 0) return
    state.sideIdle = setTimeout(() => {
      const cutoff = now() - after
      void serial(() => dropSides((side) => side.lastUsed <= cutoff))
        .catch(() => undefined)
        .then(scheduleSideIdle)
    }, after)
  }

  /**
   * Where to send requests for a small helper model: search vectors, reranking, speech. It runs beside the chat
   * model, in the same engine, and is freed after the same idle time. Call this before every request, so the
   * model counts as in use; it waits while an image job holds the memory.
   */
  async function side(id: string): Promise<Endpoint> {
    /** The helper as handed out before, unless the engine program stopped or restarted (which moves it). */
    const held = () => {
      const known = state.sides.get(id)
      const engine = known?.driver.state()
      if (!known || engine?.status !== "running" || engine.pid !== known.pid) return undefined
      known.lastUsed = now()
      return known.endpoint
    }
    // With a transition waiting or running (a heavy job, a model switch) the request takes its turn behind it.
    const ready = state.pending === 0 ? held() : undefined
    if (ready) return ready
    // An image model kept only to be quick next time can give the memory back now.
    state.wanted?.()
    return serial(async () => {
      const again = held()
      if (again) return again
      state.sides.delete(id)
      const model = await options.resolve(id)
      if (!model) throw new EngineError(`The model "${id}" is not installed.`, "unknown_model")
      const driver = options.drivers.find((candidate) => candidate.formats.includes(model.format) && candidate.side)
      if (!driver?.side) throw new EngineError(`No engine can run ${model.format} helper models.`, "no_engine")
      const endpoint = await driver
        .side(model, () => undefined)
        .catch((cause: unknown) => {
          throw new EngineError(cause instanceof Error ? cause.message : String(cause), "load_failed")
        })
      state.sides.set(id, { model, driver, endpoint, lastUsed: now(), pid: driver.state().pid })
      scheduleSideIdle()
      changed()
      return endpoint
    })
  }

  /**
   * Runs a heavy job with no model in memory. Model requests wait until it ends. `wanted` is called each time
   * one starts waiting, so a job that keeps memory only to be quick next time can end early.
   */
  function claim<Result>(label: string, work: () => Promise<Result>, hooks: { wanted?: () => void } = {}) {
    return serial(async () => {
      await release()
      await dropSides()
      state.claim = { label, since: now() }
      state.wanted = hooks.wanted
      changed()
      return work().finally(() => {
        state.claim = undefined
        state.wanted = undefined
        changed()
      })
    })
  }

  async function close() {
    state.closed = true
    clearTimeout(state.idle)
    clearTimeout(state.sideIdle)
    state.sides.clear()
    state.drained.splice(0).forEach((resolve) => resolve())
    const loaded = state.loaded
    state.loaded = undefined
    loaded?.waiting.splice(0).forEach((resolve) => resolve(false))
    if (loaded) await loaded.driver.unload(loaded.model).catch(() => undefined)
    await Promise.all(options.drivers.map((driver) => driver.stop().catch(() => undefined)))
  }

  return { acquire, unload, claim, side, state: snapshot, close }
}

export type Supervisor = ReturnType<typeof createSupervisor>
