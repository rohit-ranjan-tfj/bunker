import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { personalNote } from "../src/agents"
import type { HubEvent, KnowledgeInfo, KnowledgeSearch, LocalModel } from "../src/api"
import { createDb } from "../src/db"
import { resolveHome } from "../src/home"
import { createKnowledgeRoutes, describeHits } from "../src/knowledge"
import { createRouter, HttpError } from "../src/router"

const prefix = "/api/bunker"
const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const stop of cleanup.splice(0).toReversed()) await stop()
})

const model = (role: LocalModel["role"], repo: string) =>
  ({ id: `mlx/${repo}`, repo, name: repo.split("/")[1], role, engine: "omlx" }) as LocalModel

/** An engine that answers the two requests search makes: vectors by shared words, scores by a marker word. */
function engine() {
  const seen: { route: string; body: Record<string, unknown>; key: string | null }[] = []
  const place = (word: string) => Array.from(word).reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 64, 7)
  const embed = (text: string) => {
    const vector = new Float32Array(64)
    ;(text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []).forEach((word) => (vector[place(word)] += 1))
    return Buffer.from(vector.buffer).toString("base64")
  }
  const fetcher = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const route = new URL(String(input)).pathname
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    seen.push({ route, body, key: new Headers(init?.headers).get("authorization") })
    if (route.endsWith("/embeddings")) {
      const input = body.input as string[]
      // Out of order on purpose: the hub must put them back by index.
      return Response.json({ data: input.map((text, index) => ({ index, embedding: embed(text) })).toReversed() })
    }
    const documents = body.documents as string[]
    return Response.json({
      results: documents.map((text, index) => ({ index, relevance_score: text.includes("compost") ? 0.9 : 0.1 })),
    })
  }) as typeof fetch
  return { fetcher, seen }
}

async function start(input: { models?: LocalModel[] } = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "bunker-hub-knowledge-")))
  const home = resolveHome(path.join(root, "Bunker"))
  const db = createDb(home.db)
  const router = createRouter(prefix)
  const events: HubEvent[] = []
  const fake = engine()
  const state = { models: input.models ?? [model("embedding", "mlx-community/embeddinggemma-2-8bit")], changed: 0 }
  const routes = createKnowledgeRoutes({
    home,
    db,
    router,
    emit: (event) => events.push(event),
    models: async () => state.models,
    side: async (id) => ({
      url: "http://engine.test/v1",
      model: id.split("/").at(-1)!,
      headers: { authorization: "Bearer k" },
    }),
    inside: async (target) => {
      if (!path.resolve(target).startsWith(root)) throw new HttpError(403, "outside", "outside_home")
      return path.resolve(target)
    },
    changed: () => void (state.changed += 1),
    fetch: fake.fetcher,
  })
  await routes.refresh()
  cleanup.push(
    () => routes.close(),
    () => db.close(),
    () => rm(root, { recursive: true, force: true }),
  )
  const call = async <T>(method: string, route: string, body?: unknown) => {
    const response = await router.fetch(
      new Request(`http://localhost${prefix}${route}`, {
        method,
        body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      }),
    )
    return { status: response.status, body: (await response.json()) as T }
  }
  const notes = path.join(root, "notes")
  await mkdir(notes, { recursive: true })
  await writeFile(
    path.join(notes, "garden.md"),
    "# Garden\n\nTomatoes need watering every second day. The compost heap is behind the shed.",
  )
  await writeFile(
    path.join(notes, "lisbon.md"),
    "# Lisbon\n\nTram 28 climbs through Alfama. Try the custard tarts in Belem.",
  )
  return { root, notes, routes, call, events, fake, state, home }
}

describe("knowledge in the hub", () => {
  test("a folder is added, read with the installed model, and found again with its file and lines", async () => {
    const hub = await start()
    const added = await hub.call<KnowledgeInfo>("POST", "/knowledge/sources", { path: hub.notes })
    expect(added.status).toBe(200)
    expect(added.body.models.embedder?.name).toBe("embeddinggemma-2-8bit")
    await hub.routes.knowledge.idle()
    const info = (await hub.call<KnowledgeInfo>("GET", "/knowledge")).body
    expect(info.sources[0]).toMatchObject({ name: "notes", status: "ready", documents: 2 })
    // Documents and questions are worded the way this family of model expects.
    const sent = hub.fake.seen.filter((item) => item.route.endsWith("/embeddings"))
    expect(sent[0].body.model).toBe("embeddinggemma-2-8bit")
    expect(sent[0].key).toBe("Bearer k")
    expect((sent[0].body.input as string[])[0]).toStartWith("title: Garden | text: ")
    const found = await hub.call<KnowledgeSearch>("POST", "/knowledge/search", {
      query: "which tram goes through Alfama",
    })
    expect(found.body.hits[0].document.path).toBe(path.join(hub.notes, "lisbon.md"))
    expect(found.body.reranked).toBe(false)
    expect((hub.fake.seen.at(-1)?.body.input as string[])[0]).toBe(
      "task: search result | query: which tram goes through Alfama",
    )
    expect(hub.events.some((event) => event.type === "knowledge.updated")).toBe(true)
  })

  test("with a reranking model installed it decides the order", async () => {
    const hub = await start({
      models: [
        model("embedding", "mlx-community/embeddinggemma-2-8bit"),
        model("reranker", "mlx-community/Qwen3-Reranker-0.6B-4bit"),
      ],
    })
    await hub.call("POST", "/knowledge/sources", { path: hub.notes })
    await hub.routes.knowledge.idle()
    const found = await hub.call<KnowledgeSearch>("POST", "/knowledge/search", { query: "tram Alfama" })
    expect(found.body.reranked).toBe(true)
    expect(found.body.hits[0].text).toContain("compost")
    expect(hub.fake.seen.at(-1)?.route).toEndWith("/rerank")
  })

  test("without a search model, folders can be listed but not read, and the reason is plain", async () => {
    const hub = await start({ models: [] })
    const added = await hub.call<KnowledgeInfo>("POST", "/knowledge/sources", { path: hub.notes })
    expect(added.body.sources[0].status).toBe("new")
    expect(added.body.models.embedder).toBeUndefined()
    const sync = await hub.call<{ error: { message: string } }>(
      "POST",
      `/knowledge/sources/${added.body.sources[0].id}/sync`,
    )
    expect(sync.status).toBe(409)
    expect(sync.body.error.message).toBe("Install the search model in Models first.")
    const found = await hub.call<{ error: { message: string } }>("POST", "/knowledge/search", { query: "tram" })
    expect(found.status).toBe(409)
    // Installing the model later is picked up.
    hub.state.models = [model("embedding", "mlx-community/embeddinggemma-2-8bit")]
    await hub.routes.refresh()
    await hub.call("POST", `/knowledge/sources/${added.body.sources[0].id}/sync`)
    await hub.routes.knowledge.idle()
    expect(
      (await hub.call<KnowledgeSearch>("POST", "/knowledge/search", { query: "tram" })).body.hits,
    ).not.toHaveLength(0)
  })

  test("folders outside the home folder, and things that are not folders, are refused", async () => {
    const hub = await start()
    expect((await hub.call("POST", "/knowledge/sources", { path: "/etc" })).status).toBe(403)
    expect((await hub.call("POST", "/knowledge/sources", { path: path.join(hub.notes, "garden.md") })).status).toBe(400)
    expect((await hub.call("POST", "/knowledge/sources", {})).status).toBe(400)
  })

  test("an export is imported from a file path and from an upload, and can be searched", async () => {
    const hub = await start()
    const claude = [
      {
        uuid: "aaaa1111",
        name: "Bread",
        created_at: "2026-01-02T00:00:00Z",
        chat_messages: [
          { sender: "human", text: "How long should sourdough proof?" },
          { sender: "assistant", text: "About four hours at room temperature." },
        ],
      },
    ]
    const file = path.join(hub.root, "conversations.json")
    await writeFile(file, JSON.stringify(claude))
    const imported = await hub.call<{ from: string; conversations: number; folder: string }>(
      "POST",
      "/knowledge/import",
      { path: file },
    )
    expect(imported.body).toMatchObject({ from: "claude", conversations: 1 })
    expect(imported.body.folder).toBe(path.join(hub.home.files, "imports", "claude"))
    await hub.routes.knowledge.idle()
    const found = await hub.call<KnowledgeSearch>("POST", "/knowledge/search", { query: "sourdough proof" })
    expect(found.body.hits[0].source).toMatchObject({ name: "Claude conversations", kind: "conversations" })
    const chatgpt = [
      {
        title: "Bikes",
        create_time: 1750000000,
        conversation_id: "bbbb2222",
        current_node: "b",
        mapping: {
          a: {
            id: "a",
            parent: null,
            message: { author: { role: "user" }, content: { parts: ["Which tyre pressure for gravel?"] } },
          },
          b: {
            id: "b",
            parent: "a",
            message: { author: { role: "assistant" }, content: { parts: ["Around 40 psi."] } },
          },
        },
      },
    ]
    const uploaded = await hub.call<{ from: string; conversations: number }>(
      "POST",
      "/knowledge/import/upload?name=conversations.json",
      JSON.stringify(chatgpt),
    )
    expect(uploaded.body).toMatchObject({ from: "chatgpt", conversations: 1 })
    await hub.routes.knowledge.idle()
    expect(hub.routes.knowledge.sources().map((source) => source.name)).toEqual([
      "Claude conversations",
      "ChatGPT conversations",
    ])
    const bad = await hub.call<{ error: { message: string } }>("POST", "/knowledge/import/upload?name=x.json", "[{}]")
    expect(bad.status).toBe(400)
    expect(bad.body.error.message).toContain("ChatGPT or Claude")
  })

  test("agents suggest memories, only the user keeps them, and kept ones reach every agent", async () => {
    const hub = await start()
    const remember = hub.routes.tools.find((tool) => tool.name === "remember")!
    expect(await remember.run({ text: "The user is  vegetarian." })).toContain("Suggested")
    expect(hub.routes.memories()).toEqual([])
    const info = (await hub.call<KnowledgeInfo>("GET", "/knowledge")).body
    expect(info.memories[0]).toMatchObject({ text: "The user is vegetarian.", status: "suggested" })
    await hub.call("PUT", `/knowledge/memories/${info.memories[0].id}`, { status: "kept" })
    await hub.call("POST", "/knowledge/memories", { text: "Prefers metric units." })
    expect(hub.routes.memories().toSorted()).toEqual(["Prefers metric units.", "The user is vegetarian."])
    expect(hub.state.changed).toBeGreaterThanOrEqual(2)
    expect(await remember.run({ text: "the user is vegetarian." })).toBe("That is already remembered.")
    const note = personalNote({ knowledge: true, memories: hub.routes.memories() })
    expect(note).toContain("bunker_knowledge")
    expect(note).toContain("- Prefers metric units.")
    await hub.call("DELETE", `/knowledge/memories/${info.memories[0].id}`)
    expect(hub.routes.memories()).toEqual(["Prefers metric units."])
    expect(personalNote({ knowledge: false, memories: [] })).not.toContain("bunker_knowledge")
  })

  test("the search tool answers in numbered passages with files, and says when there is nothing", async () => {
    const hub = await start()
    const tool = hub.routes.tools.find((item) => item.name === "knowledge")!
    expect(await tool.run({ query: "tram" })).toContain("has not added any folders")
    await hub.call("POST", "/knowledge/sources", { path: hub.notes })
    await hub.routes.knowledge.idle()
    const answer = String(await tool.run({ query: "tram through Alfama", limit: 1 }))
    expect(answer).toContain('[1] "Lisbon" (')
    expect(answer).toContain("lisbon.md, lines 1-3; from notes)")
    expect(answer).toContain("Tram 28 climbs")
    expect(answer).not.toContain("[2]")
    expect(describeHits("x", [])).toContain("Nothing in the user's folders")
  })
})
