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
  const current: { fake?: ReturnType<typeof startFake>; model?: string; sides: Set<string> } = { sides: new Set() }

  async function unloadModel() {
    current.fake?.stop()
    current.fake = undefined
    current.model = undefined
  }

  async function stop() {
    current.sides.clear()
    await unloadModel()
  }

  const driver: Driver = {
    kind,
    formats: options.formats ?? ["fake"],
    async load(model, _shape, report) {
      log.push(`load ${model.id}`)
      report("Loading weights")
      if (options.loadMs) await Bun.sleep(options.loadMs)
      if (options.broken?.includes(model.id)) throw new Error("The fake engine cannot load this model.")
      await unloadModel()
      current.fake = startFake({ delay: options.delay ?? 0, models: [model.id] })
      current.model = model.id
      return { url: current.fake.url, model: model.id }
    },
    async unload(model) {
      log.push(`unload ${model.id}`)
      await unloadModel()
    },
    async side(model) {
      log.push(`side ${model.id}`)
      if (options.broken?.includes(model.id)) throw new Error("The fake engine cannot load this model.")
      current.sides.add(model.id)
      return { url: "http://127.0.0.1:9/v1", model: model.id }
    },
    async sideUnload(model) {
      log.push(`side-unload ${model.id}`)
      current.sides.delete(model.id)
    },
    stop,
    state(): EngineState {
      return {
        kind,
        status: current.fake || current.sides.size > 0 ? "running" : "stopped",
        url: current.fake?.url,
      }
    },
  }
  return { driver, log, requests: () => current.fake?.requests ?? [] }
}
