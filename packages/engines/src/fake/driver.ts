// A driver backed by the fake engine, for tests and for trying the app with no weights on disk.

import type { Driver, EngineState, ModelFormat } from "../types"
import { startFake } from "./server"

export function createFakeDriver(
  options: {
    readonly kind?: string
    readonly formats?: readonly ModelFormat[]
    /** Pretend loading takes this long. */
    readonly loadMs?: number
    readonly delay?: number
    /** Model ids whose load should fail. */
    readonly broken?: readonly string[]
  } = {},
) {
  const kind = options.kind ?? "fake"
  const log: string[] = []
  const current: { fake?: ReturnType<typeof startFake>; model?: string } = {}

  async function stop() {
    current.fake?.stop()
    current.fake = undefined
    current.model = undefined
  }

  const driver: Driver = {
    kind,
    formats: options.formats ?? ["fake"],
    async load(model, _shape, report) {
      log.push(`load ${model.id}`)
      report("Loading weights")
      if (options.loadMs) await Bun.sleep(options.loadMs)
      if (options.broken?.includes(model.id)) throw new Error("The fake engine cannot load this model.")
      await stop()
      current.fake = startFake({ delay: options.delay ?? 0, models: [model.id] })
      current.model = model.id
      return { url: current.fake.url, model: model.id }
    },
    async unload(model) {
      log.push(`unload ${model.id}`)
      await stop()
    },
    stop,
    state(): EngineState {
      return { kind, status: current.fake ? "running" : "stopped", url: current.fake?.url }
    },
  }
  return { driver, log, requests: () => current.fake?.requests ?? [] }
}
