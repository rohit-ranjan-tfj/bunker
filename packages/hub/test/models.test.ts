import { afterEach, describe, expect, test } from "bun:test"
import { machine, type ModelFacts } from "@bunker/governor/fit"
import { recommend } from "@bunker/governor/recommend"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { Benchmark, BenchmarksInfo, LocalModel } from "../src/api"
import { createHub } from "../src/hub"
import { bitsOf, checkSettings, displayName, presetsFor } from "../src/models"

const GB = 1024 ** 3
const mac = machine(16 * GB)
const small: ModelFacts = { id: "m/4b", kind: "chat", weightsBytes: 3 * GB, params: 4e9 }
const medium: ModelFacts = { id: "m/9b", kind: "chat", weightsBytes: 6 * GB, params: 9e9 }
const recommended = recommend(small, mac, { contextMax: 131072 }).shape

describe("presets", () => {
  const byID = (facts: ModelFacts, chosen = {}) =>
    Object.fromEntries(presetsFor(facts, mac, recommended, chosen, 131072).map((preset) => [preset.id, preset]))

  test("there are four, and every one fits this Mac", () => {
    const presets = presetsFor(small, mac, recommended, {}, 131072)
    expect(presets.map((preset) => preset.id)).toEqual(["balanced", "quick", "documents", "team"])
    presets.forEach((preset) => expect(preset.plan.fit).toBe("fits"))
  })

  test("quick is one short request with thinking off", () => {
    expect(byID(small).quick.settings).toEqual({ contextTokens: 8192, slots: 1, thinking: "off" })
  })

  test("long documents gives one request more context than the balanced choice", () => {
    const documents = byID(small).documents
    expect(documents.shape.slots).toBe(1)
    expect(documents.shape.contextTokens).toBeGreaterThan(recommended.contextTokens)
  })

  test("a larger model gets a narrower team and no longer context", () => {
    expect(byID(medium).team.shape.slots).toBeLessThanOrEqual(byID(small).team.shape.slots)
    expect(byID(medium).documents.shape.contextTokens).toBeLessThanOrEqual(byID(small).documents.shape.contextTokens)
    expect(byID(small).team.shape.slots).toBeGreaterThanOrEqual(2)
  })

  test("a model larger than memory is offered its own choice and a short one, nothing that claims to fit", () => {
    const huge: ModelFacts = { id: "35b", kind: "chat", weightsBytes: 22 * 1024 ** 3, params: 35e9, activeParams: 3e9 }
    const presets = presetsFor(huge, mac, { contextTokens: 16384, slots: 1, cacheBits: 16 }, {}, 131072)
    expect(presets.map((preset) => preset.id)).toEqual(["balanced", "quick"])
    expect(presets.every((preset) => preset.plan.fit === "ssd")).toBe(true)
  })

  test("a preset never asks for more context than the model has", () => {
    const presets = presetsFor(small, mac, { ...recommended, contextTokens: 4096 }, {}, 4096)
    presets.forEach((preset) => expect(preset.shape.contextTokens).toBeLessThanOrEqual(4096))
  })

  test("the preset matching the current settings is marked, and only that one", () => {
    expect(
      presetsFor(small, mac, recommended, {}, 131072)
        .filter((preset) => preset.active)
        .map((preset) => preset.id),
    ).toEqual(["balanced"])
    const quick = byID(small).quick.settings
    expect(
      presetsFor(small, mac, recommended, quick, 131072)
        .filter((preset) => preset.active)
        .map((preset) => preset.id),
    ).toEqual(["quick"])
    expect(presetsFor(small, mac, recommended, { contextTokens: 12345 }, 131072).some((preset) => preset.active)).toBe(
      false,
    )
  })

  test("settings that presets do not cover do not unmark one", () => {
    expect(presetsFor(small, mac, recommended, { temperature: 0.2, smallModel: "on" }, 131072)[0].active).toBe(true)
  })
})

describe("settings check", () => {
  test("accepts valid settings and null to clear one", () => {
    const patch = {
      contextTokens: 16384,
      slots: 4,
      cacheBits: 8,
      thinking: "off",
      temperature: 0.7,
      smallModel: "on",
      thinkingBudget: 0,
      maxOutputTokens: null,
    }
    expect(checkSettings(patch)).toEqual({ settings: patch })
  })

  test("names the setting that is wrong", () => {
    expect(checkSettings({ slots: 0 }).problem).toBe("slots cannot be 0.")
    expect(checkSettings({ contextTokens: 100.5 }).problem).toContain("contextTokens")
    expect(checkSettings({ cacheBits: 12 }).problem).toContain("cacheBits")
    expect(checkSettings({ smallModel: "maybe" }).problem).toContain("smallModel")
    expect(checkSettings({ temperature: "hot" }).problem).toContain("temperature")
  })

  test("refuses a setting that does not exist", () => {
    expect(checkSettings({ turbo: true }).problem).toBe("There is no setting called turbo.")
  })
})

describe("names and sizes", () => {
  test("bits per weight from a quantization label", () => {
    expect(bitsOf("4bit")).toBe(4.5)
    expect(bitsOf("Q8_0")).toBe(8.5)
    expect(bitsOf("Q4_K_M")).toBe(4.5)
    expect(bitsOf(undefined)).toBe(4.5)
  })

  test("display names drop the packaging", () => {
    expect(displayName("mlx-community/Qwen3.5-4B-MLX-4bit")).toBe("Qwen3.5 4B")
    expect(displayName("bartowski/allenai_molmoweb2_4B-GGUF")).toBe("MolmoWeb 2 4B")
  })
})

describe("a hub with the scripted engine", () => {
  const cleanup: (() => Promise<unknown>)[] = []
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((stop) => stop()))
  })

  async function start() {
    const dir = await mkdtemp(path.join(os.tmpdir(), "bunker-hub-"))
    const hub = await createHub({ home: dir, fake: true, sampleEveryMs: 60_000 })
    cleanup.push(async () => {
      await hub.close()
      await rm(dir, { recursive: true, force: true })
    })
    const call = async <T>(method: string, route: string, body?: unknown) => {
      const response = await hub.fetch(
        new Request(`http://bunker.test/api/bunker${route}`, {
          method,
          headers: { "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      )
      return { status: response.status, body: (await response.json()) as T }
    }
    return { hub, call, dir }
  }

  test("small-model mode follows the model's size unless the user says otherwise", async () => {
    const { call } = await start()
    const models = (await call<LocalModel[]>("GET", "/models")).body
    expect(models.find((model) => model.id === "fake/fake-small")?.small).toBe(true)
    expect(models.find((model) => model.id === "fake/fake-large")?.small).toBe(false)
  })

  test("a model folder copied in by hand is found when the list is read again", async () => {
    const { hub, call, dir } = await start()
    const before = (await call<LocalModel[]>("GET", "/models")).body.length
    const folder = path.join(dir, "models", "mlx", "mlx-community", "Hand-Copied-4B-MLX-4bit")
    await mkdir(folder, { recursive: true })
    await writeFile(path.join(folder, "config.json"), JSON.stringify({ model_type: "qwen3", num_hidden_layers: 2 }))
    await writeFile(path.join(folder, "model.safetensors"), "weights")
    expect((await call<LocalModel[]>("GET", "/models")).body.length).toBe(before)
    const seen: string[] = []
    const stop = hub.events.subscribe((event) => seen.push(event.type))
    const found = (await call<LocalModel[]>("POST", "/models/rescan")).body
    expect(found.map((model) => model.id)).toContain("mlx/mlx-community/Hand-Copied-4B-MLX-4bit")
    expect(seen).toContain("models.updated")
    // Nothing new: nothing is announced.
    seen.length = 0
    await call<LocalModel[]>("POST", "/models/rescan")
    stop()
    expect(seen).toEqual([])
  })

  test("a bad setting is refused with the reason", async () => {
    const { call } = await start()
    const answer = await call<{ error: { message: string } }>("PUT", "/models/settings", {
      id: "fake/fake-small",
      slots: 99,
    })
    expect(answer.status).toBe(400)
    expect(answer.body.error.message).toBe("slots cannot be 99.")
  })

  test("a measurement runs, reports progress and keeps its result", async () => {
    const { hub, call } = await start()
    const seen: string[] = []
    const stop = hub.events.subscribe((event) => {
      if (event.type === "benchmarks.updated" && event.info.running) seen.push(event.info.running.label)
    })
    const started = await call<BenchmarksInfo>("POST", "/benchmarks", { id: "fake/fake-small" })
    expect(started.status).toBe(200)
    expect(started.body.running?.id).toBe("fake/fake-small")
    expect((await call("POST", "/benchmarks", { id: "fake/fake-small" })).status).toBe(409)
    const deadline = Date.now() + 20_000
    const state = { info: started.body }
    while (state.info.running && Date.now() < deadline) {
      await Bun.sleep(100)
      state.info = (await call<BenchmarksInfo>("GET", "/benchmarks")).body
    }
    stop()
    const result = state.info.results[0] as Benchmark
    expect(state.info.running).toBeUndefined()
    expect(result.id).toBe("fake/fake-small")
    expect(result.levels.map((level) => level.concurrency)).toEqual([1, 2, 4])
    result.levels.forEach((level) => {
      expect(level.failures).toBe(0)
      expect(level.tokensPerSecond).toBeGreaterThan(0)
    })
    expect(result.problem).toBeUndefined()
    expect(seen).toContain("One request")
    expect(seen).toContain("Reading a long document")
  }, 30_000)

  test("a measurement of something that is not a chat model is refused", async () => {
    const { call } = await start()
    expect((await call("POST", "/benchmarks", { id: "nope" })).status).toBe(404)
  })
})
