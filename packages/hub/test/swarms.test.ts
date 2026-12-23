import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { HubEvent, LocalModel, SwarmRun, SwarmsInfo } from "../src/api"
import { resolveHome } from "../src/home"
import { createRouter } from "../src/router"
import { createSwarms } from "../src/swarms"

type Sent = { headers: Headers; body: Record<string, unknown> }

describe("swarms in a hub", () => {
  const cleanup: (() => Promise<unknown>)[] = []
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((stop) => stop()))
  })

  async function start(answer: (sent: Sent, count: number) => Response | Promise<Response>) {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "bunker-swarms-")))
    cleanup.push(() => rm(dir, { recursive: true, force: true }))
    const router = createRouter("/api/bunker")
    const events: HubEvent[] = []
    const sent: Sent[] = []
    const model = {
      id: "fake/small",
      role: "chat",
      engine: "fake",
      shape: { slots: 3, contextTokens: 8192 },
    } as LocalModel
    const swarms = createSwarms({
      home: resolveHome(dir),
      router,
      emit: (event) => events.push(event),
      gateway: { url: "http://gateway.test/v1", key: "k" },
      models: async () => [model],
      defaultModel: () => undefined,
      loaded: () => undefined,
      inside: async (folder) => {
        if (!folder.startsWith(dir)) throw new Error("outside")
        return folder
      },
      fetch: (async (_url, init) => {
        const record = {
          headers: new Headers(init?.headers),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        }
        sent.push(record)
        return answer(record, sent.length)
      }) as typeof fetch,
    })
    const call = async <T>(method: string, route: string, body?: unknown) => {
      const response = await router.fetch(
        new Request(`http://bunker.test/api/bunker${route}`, {
          method,
          headers: { "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      )
      return { status: response.status, body: (await response.json()) as T }
    }
    return { dir, swarms, call, events, sent }
  }

  const reply = (content: string) =>
    Response.json({ choices: [{ message: { content } }], usage: { prompt_tokens: 40, completion_tokens: 12 } })
  const ballot = JSON.stringify({ answer: "Tabs", reason: "They are one key.", confidence: 0.8 })

  test("offers the templates with their forms", async () => {
    const { call } = await start(() => reply(ballot))
    const info = (await call<SwarmsInfo>("GET", "/swarms")).body
    expect(info.templates.map((template) => template.name)).toContain("vote")
    expect(info.templates.find((template) => template.name === "vote")?.fields.map((field) => field.name)).toContain(
      "question",
    )
    expect(info.runs).toEqual([])
  })

  test("a vote runs its voters through the gateway and reports a result", async () => {
    const { call, swarms, sent, events } = await start(() => reply(ballot))
    const started = await call<SwarmRun>("POST", "/swarms", {
      template: "vote",
      input: { question: "Tabs or spaces?", options: ["Tabs", "Spaces"], voters: 3 },
    })
    expect(started.status).toBe(200)
    const run = await swarms.swarm.wait(started.body.id)
    expect(run.status).toBe("done")
    expect(run.result?.text).toContain("Tabs")

    expect(sent.length).toBeGreaterThanOrEqual(3)
    expect(sent[0].headers.get("authorization")).toBe("Bearer k")
    expect(sent[0].headers.get("x-bunker-agent")).toBe("swarm")
    expect(sent[0].headers.get("x-bunker-request-kind")).toStartWith("swarm:")
    expect(sent[0].body).toMatchObject({
      model: "fake/small",
      stream: false,
      chat_template_kwargs: { enable_thinking: false },
    })
    expect(events.some((event) => event.type === "swarms.updated" && event.event.type === "run.updated")).toBe(true)

    const listed = (await call<SwarmsInfo>("GET", "/swarms")).body.runs
    expect(listed[0]).toMatchObject({ id: run.id, status: "done", template: "vote" })
    expect(listed[0].finished).toBe(listed[0].agents)
    expect((await call<SwarmRun>("GET", `/swarms/run?id=${run.id}`)).body.stages.length).toBeGreaterThan(0)
    expect((await call("DELETE", "/swarms", { id: run.id })).status).toBe(200)
    expect((await call("GET", `/swarms/run?id=${run.id}`)).status).toBe(404)
  })

  test("an engine that refuses a reply format is asked again without one, and not asked that way twice", async () => {
    const { call, swarms, sent } = await start((record) =>
      "response_format" in record.body
        ? Response.json({ error: { message: "unsupported" } }, { status: 400 })
        : reply(ballot),
    )
    const started = await call<SwarmRun>("POST", "/swarms", {
      template: "vote",
      input: { question: "Tabs or spaces?", options: ["Tabs", "Spaces"], voters: 2 },
    })
    expect((await swarms.swarm.wait(started.body.id)).status).toBe("done")
    // Voters start together, so each may be refused once before the engine is known to refuse.
    const refusedAsks = sent.filter((record) => "response_format" in record.body).length
    expect(refusedAsks).toBeGreaterThanOrEqual(1)
    expect(refusedAsks).toBeLessThanOrEqual(2)
    expect(sent.at(-1)?.body).not.toHaveProperty("response_format")
  })

  test("says what is wrong with a request instead of starting a run", async () => {
    const { call } = await start(() => reply(ballot))
    expect((await call("POST", "/swarms", { template: "nonsense", input: {} })).status).toBe(404)
    expect((await call("POST", "/swarms", { template: "vote", input: {} })).status).toBe(400)
    expect((await call("POST", "/swarms", { input: {} })).status).toBe(400)
    expect(
      (await call("POST", "/swarms", { template: "vote", input: { question: "x" }, model: "missing" })).status,
    ).toBe(409)
    expect((await call("POST", "/swarms/cancel", { id: "nope" })).status).toBe(404)
  })

  test("an estimate uses the chosen model's parallel slots", async () => {
    const { call } = await start(() => reply(ballot))
    const estimate = await call<{ agents: number; waves: number; slots: number }>("POST", "/swarms/estimate", {
      template: "vote",
      input: { question: "Tabs or spaces?", voters: 6 },
    })
    expect(estimate.body.slots).toBe(3)
    expect(estimate.body.agents).toBeGreaterThanOrEqual(6)
    expect(estimate.body.waves).toBeGreaterThanOrEqual(2)
  })

  test("a folder becomes documents: text files only, nested a little, nothing hidden", async () => {
    const { call, dir } = await start(() => reply(ballot))
    const folder = path.join(dir, "notes")
    await mkdir(path.join(folder, "sub", ".git"), { recursive: true })
    await mkdir(path.join(folder, "node_modules"), { recursive: true })
    await writeFile(path.join(folder, "b.md"), "second")
    await writeFile(path.join(folder, "a.txt"), "first")
    await writeFile(path.join(folder, "sub", "c.md"), "third")
    await writeFile(path.join(folder, "sub", ".git", "config"), "hidden")
    await writeFile(path.join(folder, "node_modules", "x.js"), "skipped")
    await writeFile(path.join(folder, ".secret"), "hidden")
    await writeFile(path.join(folder, "picture.bin"), new Uint8Array([1, 0, 2, 0]))
    const read = await call<{ documents: { id: string; text: string }[]; skipped: number }>(
      "POST",
      "/swarms/documents",
      {
        path: folder,
      },
    )
    expect(read.body.documents.map((document) => document.id)).toEqual(["a.txt", "b.md", "sub/c.md"])
    expect(read.body.documents[0].text).toBe("first")
    expect(read.body.skipped).toBe(1)
  })
})
