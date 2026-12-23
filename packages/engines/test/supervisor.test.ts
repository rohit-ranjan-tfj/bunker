import { afterEach, describe, expect, test } from "bun:test"
import { createFakeDriver } from "../src/fake/driver"
import { startGateway, type Usage } from "../src/gateway"
import { createSupervisor, EngineError, type SupervisorState } from "../src/supervisor"
import type { ModelRef, RunShape } from "../src/types"

const models: Record<string, ModelRef> = {
  "a/one": { id: "a/one", format: "fake", path: "/models/one", bytes: 3e9 },
  "a/two": { id: "a/two", format: "fake", path: "/models/two", bytes: 6e9 },
  "g/three": { id: "g/three", format: "gguf", path: "/models/three.gguf", bytes: 3e9 },
  "a/broken": { id: "a/broken", format: "fake", path: "/models/broken", bytes: 1e9 },
}
const shape: RunShape = { contextTokens: 8192, slots: 2, cacheBits: 16 }
const cleanup: (() => unknown)[] = []
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((stop) => stop()))
})

function setup(input: { loadMs?: number; idleMs?: number; shape?: () => RunShape } = {}) {
  const mlx = createFakeDriver({ kind: "mlx-fake", loadMs: input.loadMs, broken: ["a/broken"] })
  const gguf = createFakeDriver({ kind: "gguf-fake", formats: ["gguf"], loadMs: input.loadMs })
  const states: SupervisorState[] = []
  const supervisor = createSupervisor({
    drivers: [mlx.driver, gguf.driver],
    resolve: (id) => models[id],
    shape: () => input.shape?.() ?? shape,
    idleUnloadMs: () => input.idleMs ?? 0,
    onChange: (state) => states.push(state),
  })
  cleanup.push(() => supervisor.close())
  return { supervisor, mlx, gguf, states }
}

describe("supervisor", () => {
  test("loads a model on first use and reuses it", async () => {
    const { supervisor, mlx } = setup()
    const first = await supervisor.acquire("a/one")
    const second = await supervisor.acquire("a/one")
    expect(mlx.log).toEqual(["load a/one"])
    expect(supervisor.state().loaded?.active).toBe(2)
    first.release()
    second.release()
    expect(supervisor.state().loaded?.active).toBe(0)
  })

  test("keeps one model loaded: switching unloads the other, across engines", async () => {
    const { supervisor, mlx, gguf } = setup()
    ;(await supervisor.acquire("a/one")).release()
    ;(await supervisor.acquire("g/three")).release()
    expect(mlx.log).toEqual(["load a/one", "unload a/one"])
    expect(gguf.log).toEqual(["load g/three"])
    expect(supervisor.state().loaded?.id).toBe("g/three")
    expect(supervisor.state().engines.find((engine) => engine.kind === "mlx-fake")?.status).toBe("stopped")
  })

  test("waits for requests in flight before switching", async () => {
    const { supervisor, mlx } = setup()
    const busy = await supervisor.acquire("a/one")
    const order: string[] = []
    const next = supervisor.acquire("a/two").then((lease) => {
      order.push("two ready")
      return lease
    })
    await Bun.sleep(20)
    expect(mlx.log).toEqual(["load a/one"])
    order.push("one released")
    busy.release()
    ;(await next).release()
    expect(order).toEqual(["one released", "two ready"])
    expect(mlx.log).toEqual(["load a/one", "unload a/one", "load a/two"])
  })

  test("requests for the old model queue behind a pending switch instead of starving it", async () => {
    const { supervisor, mlx } = setup({ loadMs: 10 })
    const busy = await supervisor.acquire("a/one")
    const switching = supervisor.acquire("a/two")
    const late = supervisor.acquire("a/one")
    busy.release()
    ;(await switching).release()
    ;(await late).release()
    expect(mlx.log).toEqual(["load a/one", "unload a/one", "load a/two", "unload a/two", "load a/one"])
  })

  test("concurrent first requests share one load", async () => {
    const { supervisor, mlx } = setup({ loadMs: 15, shape: () => ({ ...shape, slots: 4 }) })
    const leases = await Promise.all([1, 2, 3, 4].map(() => supervisor.acquire("a/one")))
    expect(mlx.log).toEqual(["load a/one"])
    expect(supervisor.state().loaded?.active).toBe(4)
    leases.forEach((lease) => lease.release())
  })

  test("serves at most `slots` requests at once and queues the rest in order", async () => {
    const { supervisor } = setup({ shape: () => ({ ...shape, slots: 2 }) })
    const first = await supervisor.acquire("a/one")
    const second = await supervisor.acquire("a/one")
    const order: string[] = []
    const third = supervisor.acquire("a/one").then((lease) => (order.push("third"), lease))
    const fourth = supervisor.acquire("a/one").then((lease) => (order.push("fourth"), lease))
    await Bun.sleep(10)
    expect(order).toEqual([])
    expect(supervisor.state().loaded?.active).toBe(2)
    first.release()
    ;(await third).release()
    second.release()
    ;(await fourth).release()
    expect(order).toEqual(["third", "fourth"])
    expect(supervisor.state().loaded?.active).toBe(0)
  })

  test("first requests beyond the slot count wait instead of all starting", async () => {
    const { supervisor, mlx } = setup({ loadMs: 10, shape: () => ({ ...shape, slots: 2 }) })
    const started: number[] = []
    const all = [1, 2, 3, 4, 5].map((index) =>
      supervisor.acquire("a/one").then(async (lease) => {
        started.push(index)
        expect(supervisor.state().loaded?.active).toBeLessThanOrEqual(2)
        await Bun.sleep(5)
        lease.release()
      }),
    )
    await Promise.all(all)
    expect(started.length).toBe(5)
    expect(mlx.log).toEqual(["load a/one"])
    expect(supervisor.state().loaded?.active).toBe(0)
  })

  test("reloads when the shape changes", async () => {
    const current = { shape }
    const { supervisor, mlx } = setup({ shape: () => current.shape })
    ;(await supervisor.acquire("a/one")).release()
    current.shape = { ...shape, contextTokens: 16384 }
    ;(await supervisor.acquire("a/one")).release()
    expect(mlx.log).toEqual(["load a/one", "unload a/one", "load a/one"])
    expect(supervisor.state().loaded?.shape.contextTokens).toBe(16384)
  })

  test("reports loading stages and failures", async () => {
    const { supervisor, states } = setup()
    const failure = await supervisor.acquire("a/broken").catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(EngineError)
    expect(states.some((state) => state.loading?.stage === "Loading weights")).toBe(true)
    expect(supervisor.state().error?.id).toBe("a/broken")
    expect(supervisor.state().loaded).toBeUndefined()
    // A later good request clears the error.
    ;(await supervisor.acquire("a/one")).release()
    expect(supervisor.state().error).toBeUndefined()
  })

  test("rejects models that are not installed", async () => {
    const { supervisor } = setup()
    const failure = await supervisor.acquire("a/missing").catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(EngineError)
    expect((failure as EngineError).code).toBe("unknown_model")
  })

  test("unloads after the idle time", async () => {
    const { supervisor, mlx } = setup({ idleMs: 20 })
    ;(await supervisor.acquire("a/one")).release()
    await Bun.sleep(60)
    expect(mlx.log).toEqual(["load a/one", "unload a/one"])
    expect(supervisor.state().loaded).toBeUndefined()
  })

  test("a claim hears when a model request starts waiting, and can end early", async () => {
    const { supervisor } = setup()
    const heard: string[] = []
    const held = Promise.withResolvers<void>()
    const job = supervisor.claim("image model", () => held.promise, {
      wanted: () => {
        heard.push("wanted")
        held.resolve()
      },
    })
    await Bun.sleep(5)
    expect(supervisor.state().claim?.label).toBe("image model")
    expect(heard).toEqual([])
    const lease = await supervisor.acquire("a/one")
    await job
    expect(heard).toEqual(["wanted"])
    expect(supervisor.state().claim).toBeUndefined()
    lease.release()
    // With the claim gone nobody is told any more.
    ;(await supervisor.acquire("a/one")).release()
    expect(heard).toEqual(["wanted"])
  })

  test("a claim runs with nothing loaded and holds model requests back", async () => {
    const { supervisor, mlx } = setup()
    ;(await supervisor.acquire("a/one")).release()
    const order: string[] = []
    const job = supervisor.claim("image", async () => {
      order.push(`job start, loaded=${supervisor.state().loaded?.id ?? "none"}`)
      await Bun.sleep(20)
      order.push("job end")
    })
    const after = supervisor.acquire("a/one").then((lease) => {
      order.push("model ready")
      lease.release()
    })
    await Promise.all([job, after])
    expect(order).toEqual(["job start, loaded=none", "job end", "model ready"])
    expect(mlx.log).toEqual(["load a/one", "unload a/one", "load a/one"])
  })
})

describe("helper models", () => {
  const helpers: Record<string, ModelRef> = {
    ...models,
    "a/embed": { id: "a/embed", format: "fake", path: "/models/embed", bytes: 1e9 },
  }
  function make(idleMs = 0) {
    const mlx = createFakeDriver({ kind: "mlx-fake", broken: ["a/broken"] })
    const gguf: ReturnType<typeof createFakeDriver> = createFakeDriver({ kind: "gguf-fake", formats: ["gguf"] })
    // The second engine holds one model only.
    const single = { ...gguf.driver, side: undefined, sideUnload: undefined }
    const supervisor = createSupervisor({
      drivers: [mlx.driver, single],
      resolve: (id) => helpers[id],
      shape: () => shape,
      idleUnloadMs: () => idleMs,
    })
    cleanup.push(() => supervisor.close())
    return { supervisor, mlx }
  }

  test("a helper runs beside the chat model and is asked of the engine once", async () => {
    const { supervisor, mlx } = make()
    const lease = await supervisor.acquire("a/one")
    const first = await supervisor.side("a/embed")
    const second = await supervisor.side("a/embed")
    expect(first).toEqual(second)
    expect(first.model).toBe("a/embed")
    expect(mlx.log).toEqual(["load a/one", "side a/embed"])
    expect(supervisor.state().loaded?.id).toBe("a/one")
    expect(supervisor.state().sides?.map((side) => side.id)).toEqual(["a/embed"])
    lease.release()
  })

  test("switching the chat model leaves helpers alone", async () => {
    const { supervisor, mlx } = make()
    await supervisor.side("a/embed")
    ;(await supervisor.acquire("a/one")).release()
    ;(await supervisor.acquire("a/two")).release()
    expect(mlx.log).toEqual(["side a/embed", "load a/one", "unload a/one", "load a/two"])
    expect(supervisor.state().sides).toHaveLength(1)
  })

  test("a heavy job frees helpers too, and a helper asked for meanwhile waits for it", async () => {
    const { supervisor, mlx } = make()
    await supervisor.side("a/embed")
    const order: string[] = []
    const job = supervisor.claim("image", async () => {
      order.push(`job start, helpers=${supervisor.state().sides?.length}`)
      await Bun.sleep(20)
      order.push("job end")
    })
    const after = supervisor.side("a/embed").then(() => order.push("helper ready"))
    await Promise.all([job, after])
    expect(order).toEqual(["job start, helpers=0", "job end", "helper ready"])
    expect(mlx.log).toEqual(["side a/embed", "side-unload a/embed", "side a/embed"])
  })

  test("a helper is freed after the idle time, and comes back when asked for", async () => {
    const { supervisor, mlx } = make(25)
    await supervisor.side("a/embed")
    await Bun.sleep(70)
    expect(supervisor.state().sides).toEqual([])
    await supervisor.side("a/embed")
    expect(mlx.log).toEqual(["side a/embed", "side-unload a/embed", "side a/embed"])
  })

  test("an unknown helper, one no engine can hold, and one that fails are refused in plain words", async () => {
    const { supervisor } = make()
    expect(supervisor.side("a/none")).rejects.toThrow("not installed")
    expect(supervisor.side("g/three")).rejects.toThrow("No engine can run gguf helper models")
    expect(supervisor.side("a/broken")).rejects.toThrow("cannot load this model")
  })
})

describe("gateway", () => {
  function gateway(input: { delay?: number } = {}) {
    const mlx = createFakeDriver({ kind: "mlx-fake", delay: input.delay })
    const supervisor = createSupervisor({ drivers: [mlx.driver], resolve: (id) => models[id], shape: () => shape })
    const usage: Usage[] = []
    const started = startGateway({
      supervisor,
      models: () => [{ id: "a/one", name: "One" }],
      onUsage: (item) => usage.push(item),
      prepare: (body) => ({ ...body, max_tokens: 64 }),
    })
    cleanup.push(async () => {
      started.stop()
      await supervisor.close()
    })
    const call = (path: string, body?: unknown, key = started.key) =>
      fetch(`${started.url}${path}`, {
        method: body ? "POST" : "GET",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      })
    return { started, supervisor, usage, mlx, call }
  }

  test("requires its key", async () => {
    const { call } = gateway()
    expect((await call("/models", undefined, "wrong")).status).toBe(401)
    expect((await call("/models")).status).toBe(200)
  })

  test("lists models", async () => {
    const { call } = gateway()
    const body = await (await call("/models")).json()
    expect(body.data.map((model: { id: string }) => model.id)).toEqual(["a/one"])
  })

  test("streams a reply through, loads the model, and measures it", async () => {
    const { call, usage, mlx, supervisor } = gateway({ delay: 2 })
    const response = await call("/chat/completions", {
      model: "a/one",
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: "user", content: "!say one two three four five" }],
    })
    const text = await response.text()
    expect(text).toContain('"content":"one"')
    expect(text).toContain("[DONE]")
    expect(mlx.log).toEqual(["load a/one"])
    expect(usage.length).toBe(1)
    expect(usage[0].ok).toBe(true)
    expect(usage[0].completionTokens).toBe(5)
    expect(usage[0].firstTokenMs).toBeGreaterThanOrEqual(0)
    expect(usage[0].tokensPerSecond).toBeGreaterThan(0)
    expect(supervisor.state().loaded?.active).toBe(0)
    // The engine saw the adjusted request under its own model name.
    expect(mlx.requests().at(-1)?.model).toBe("a/one")
  })

  test("answers without streaming and still reports usage", async () => {
    const { call, usage } = gateway()
    const body = await (
      await call("/chat/completions", { model: "a/one", messages: [{ role: "user", content: "!say hi" }] })
    ).json()
    expect(body.choices[0].message.content).toBe("hi")
    expect(usage[0].completionTokens).toBe(1)
  })

  test("says so when the model is not installed", async () => {
    const { call } = gateway()
    const response = await call("/chat/completions", { model: "a/missing", messages: [] })
    expect(response.status).toBe(404)
    expect((await response.json()).error.message).toContain("not installed")
  })

  test("passes engine errors back and releases the model", async () => {
    const { call, usage, supervisor } = gateway()
    const response = await call("/chat/completions", {
      model: "a/one",
      messages: [{ role: "user", content: "!error" }],
    })
    expect(response.status).toBe(500)
    expect(usage[0].ok).toBe(false)
    expect(supervisor.state().loaded?.active).toBe(0)
  })

  test("a request the host turns away never loads a model, and says why", async () => {
    const mlx = createFakeDriver({ kind: "mlx-fake" })
    const supervisor = createSupervisor({ drivers: [mlx.driver], resolve: (id) => models[id], shape: () => shape })
    const usage: Usage[] = []
    const started = startGateway({
      supervisor,
      models: () => [],
      onUsage: (item) => usage.push(item),
      refuse: (context) =>
        context.kind === "compaction"
          ? { message: "No room even after summarising.", code: "summary_loop" }
          : undefined,
    })
    cleanup.push(async () => {
      started.stop()
      await supervisor.close()
    })
    const ask = (kind: string) =>
      fetch(`${started.url}/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${started.key}`,
          "content-type": "application/json",
          "x-bunker-request-kind": kind,
          "x-opencode-session-id": "ses_1",
        },
        body: JSON.stringify({ model: "a/one", messages: [{ role: "user", content: "hello" }] }),
      })
    const refused = await ask("compaction")
    expect(refused.status).toBe(400)
    expect(await refused.json()).toMatchObject({ error: { message: "No room even after summarising." } })
    expect(supervisor.state().loaded).toBeUndefined()
    expect(usage).toHaveLength(1)
    expect(usage[0]).toMatchObject({ ok: false, status: 400, kind: "compaction", notes: { refused: "summary_loop" } })
    // Everything else goes through as before.
    expect((await ask("primary")).status).toBe(200)
    expect(supervisor.state().loaded?.id).toBe("a/one")
  })

  describe("with a plan for the reply", () => {
    function planned(plan: NonNullable<Parameters<typeof startGateway>[0]["plan"]>) {
      const mlx = createFakeDriver({ kind: "mlx-fake" })
      const supervisor = createSupervisor({ drivers: [mlx.driver], resolve: (id) => models[id], shape: () => shape })
      const usage: Usage[] = []
      const started = startGateway({ supervisor, models: () => [], onUsage: (item) => usage.push(item), plan })
      cleanup.push(async () => {
        started.stop()
        await supervisor.close()
      })
      const stream = async (content: string) => {
        const response = await fetch(`${started.url}/chat/completions`, {
          method: "POST",
          headers: { authorization: `Bearer ${started.key}`, "content-type": "application/json" },
          body: JSON.stringify({
            model: "a/one",
            stream: true,
            stream_options: { include_usage: true },
            messages: [{ role: "user", content }],
          }),
        })
        const text = await response.text()
        const events = text
          .split("\n")
          .filter((line) => line.startsWith("data: {"))
          .map((line) => JSON.parse(line.slice(6)))
        const deltas = events.flatMap((event) => (event.choices?.[0]?.delta ? [event.choices[0].delta] : []))
        return {
          text,
          content: deltas.map((delta) => delta.content ?? "").join(""),
          reasoning: deltas.map((delta) => delta.reasoning_content ?? "").join(""),
        }
      }
      return { stream, usage, mlx, supervisor }
    }

    test("the policy sees every event and what it returns is what the caller gets", async () => {
      const seen: unknown[] = []
      const { stream, usage, supervisor } = planned((body) => ({
        body: { ...body, max_tokens: 7 },
        notes: () => ({ events: seen.length }),
        policy: {
          event(payload) {
            seen.push(payload)
            const choice = (payload.choices as { delta?: { content?: string } }[] | undefined)?.[0]
            if (!choice?.delta?.content) return { emit: [payload] }
            return {
              emit: [{ ...payload, choices: [{ ...choice, delta: { content: choice.delta.content.toUpperCase() } }] }],
            }
          },
          end: () => [{ choices: [{ index: 0, delta: { content: "!" }, finish_reason: null }] }],
        },
      }))
      const reply = await stream("!say one two three")
      expect(reply.content).toBe("ONE TWO THREE!")
      expect(reply.text.trimEnd().endsWith("data: [DONE]")).toBe(true)
      expect(usage[0].completionTokens).toBe(3)
      expect(usage[0].notes).toEqual({ events: seen.length })
      expect(supervisor.state().loaded?.active).toBe(0)
    })

    test("a policy can hold events back until the end", async () => {
      const held: Record<string, unknown>[] = []
      const { stream } = planned((body) => ({
        body,
        policy: {
          event(payload) {
            held.push(payload)
            return { emit: [] }
          },
          end: () => held,
        },
      }))
      expect((await stream("!say kept for later")).content).toBe("kept for later")
    })

    test("a restart abandons the reply and continues with the new one on the same stream", async () => {
      const state = { restarted: false }
      const { stream, mlx, usage, supervisor } = planned((body) => ({
        body,
        policy: {
          event(payload) {
            const delta = (payload.choices as { delta?: { reasoning_content?: string } }[] | undefined)?.[0]?.delta
            if (!delta?.reasoning_content || state.restarted) return { emit: [payload] }
            state.restarted = true
            return { emit: [payload], restart: { ...body, chat_template_kwargs: { enable_thinking: false } } }
          },
          end: () => [],
        },
      }))
      const reply = await stream("!think the answer")
      // One piece of thinking got out before the restart; the second reply has none.
      expect(reply.reasoning.split(" ").filter(Boolean).length).toBeLessThanOrEqual(2)
      expect(reply.content).toBe("the answer")
      expect(mlx.requests().length).toBe(2)
      expect(mlx.requests().at(-1)?.chat_template_kwargs).toEqual({ enable_thinking: false })
      expect(usage.length).toBe(1)
      expect(supervisor.state().loaded?.active).toBe(0)
    })

    test("an engine error is passed back without the policy", async () => {
      const { stream, usage } = planned((body) => ({ body, policy: { event: () => ({ emit: [] }), end: () => [] } }))
      await stream("!error")
      expect(usage[0].ok).toBe(false)
    })
  })

  test("releases the model when the caller goes away mid-stream", async () => {
    const { started, supervisor } = gateway()
    const controller = new AbortController()
    const response = await fetch(`${started.url}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${started.key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "a/one", stream: true, messages: [{ role: "user", content: "!stall" }] }),
      signal: controller.signal,
    })
    expect(response.status).toBe(200)
    expect(supervisor.state().loaded?.active).toBe(1)
    controller.abort()
    await Bun.sleep(80)
    expect(supervisor.state().loaded?.active).toBe(0)
  })
})
