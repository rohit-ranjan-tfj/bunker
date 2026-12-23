import { afterEach, expect, test } from "bun:test"
import { rm, utimes, writeFile } from "node:fs/promises"
import path from "node:path"
import { htmlText } from "../src/extract"
import { parseExport } from "../src/imports"
import { createKnowledge, type Knowledge } from "../src/knowledge"
import type { Progress } from "../src/types"
import { folder, wordEmbedder } from "./fixture"

const open: Knowledge[] = []
afterEach(() => open.splice(0).forEach((knowledge) => knowledge.close()))

function make(options: Partial<Parameters<typeof createKnowledge>[0]> = {}) {
  const embedder = wordEmbedder()
  const knowledge = createKnowledge({ file: ":memory:", embedder: () => embedder, ...options })
  open.push(knowledge)
  return { knowledge, embedder }
}

const notes = {
  "garden.md": "# Garden\n\nTomatoes need watering every second day in July. The compost heap sits behind the shed.",
  "trips/lisbon.md":
    "# Lisbon\n\nThe tram number 28 climbs through Alfama. Pastel de nata is best at the bakery in Belem.",
  "code/app.py": "def total(prices):\n    return sum(prices)\n",
  "skip.bin": "\u0000\u0001\u0002",
  "node_modules/pkg/readme.md": "This should never be read.",
  ".secret.md": "Hidden files are passed over.",
}

test("a folder is read, and a question finds the passage with where it came from", async () => {
  const { knowledge } = make()
  const root = await folder(notes)
  const source = knowledge.add({ path: root })
  await knowledge.sync(source.id)
  const after = knowledge.source(source.id)
  expect(after).toMatchObject({ status: "ready", documents: 3, skipped: 0 })
  expect(after?.chunks).toBe(3)
  const hits = await knowledge.search("which tram climbs through Alfama?")
  expect(hits[0].document.path).toBe(path.join(root, "trips/lisbon.md"))
  expect(hits[0].document.title).toBe("Lisbon")
  expect(hits[0]).toMatchObject({ start: 1, heading: "Lisbon", source: { name: path.basename(root), kind: "folder" } })
  await rm(root, { recursive: true })
})

test("reading again only embeds what changed, and forgets what was deleted", async () => {
  const { knowledge, embedder } = make()
  const root = await folder(notes)
  const source = knowledge.add({ path: root })
  await knowledge.sync(source.id)
  const first = embedder.texts
  await knowledge.sync(source.id)
  expect(embedder.texts).toBe(first)
  await writeFile(path.join(root, "garden.md"), "# Garden\n\nThe beans went in on the first of May.")
  await utimes(path.join(root, "garden.md"), new Date(), new Date(Date.now() + 5000))
  await rm(path.join(root, "trips/lisbon.md"))
  await knowledge.sync(source.id)
  expect(embedder.texts).toBe(first + 1)
  expect(knowledge.source(source.id)?.documents).toBe(2)
  const hits = await knowledge.search("tram Alfama")
  expect(hits.some((hit) => hit.document.path.endsWith("lisbon.md"))).toBe(false)
  expect((await knowledge.search("when did the beans go in"))[0].text).toContain("first of May")
  await rm(root, { recursive: true })
})

test("the reranker has the last word on order", async () => {
  const { knowledge } = make({
    reranker: () => async (_query, texts) => texts.map((text) => (text.includes("compost") ? 1 : 0)),
  })
  const root = await folder(notes)
  await knowledge.sync(knowledge.add({ path: root }).id)
  const hits = await knowledge.search("tram Alfama bakery")
  expect(hits[0].text).toContain("compost")
  expect(hits[0].score).toBe(1)
  await rm(root, { recursive: true })
})

test("passages the reranker scores under the floor are left out", async () => {
  const { knowledge } = make({
    reranker: () => async (_query, texts) => texts.map((text) => (text.includes("tram") ? 0.6 : 0.001)),
  })
  const root = await folder(notes)
  await knowledge.sync(knowledge.add({ path: root }).id)
  expect(await knowledge.search("tram Alfama bakery")).toHaveLength(3)
  const kept = await knowledge.search("tram Alfama bakery", { floor: 0.02 })
  expect(kept).toHaveLength(1)
  expect(kept[0].text).toContain("tram")
  await rm(root, { recursive: true })
})

test("a reranker that fails leaves the order alone", async () => {
  const { knowledge } = make({ reranker: () => () => Promise.reject(new Error("gone")) })
  const root = await folder(notes)
  await knowledge.sync(knowledge.add({ path: root }).id)
  expect((await knowledge.search("tram Alfama"))[0].text).toContain("tram")
  await rm(root, { recursive: true })
})

test("files that cannot be read are counted with the reason, and converters are used", async () => {
  const { knowledge } = make({ convert: async (file) => (file.endsWith("good.pdf") ? "Invoice total 42 euros." : "") })
  const root = await folder({ "good.pdf": "%PDF", "scan.pdf": "%PDF", "a.md": "Plain note." })
  const source = knowledge.add({ path: root })
  await knowledge.sync(source.id)
  expect(knowledge.source(source.id)).toMatchObject({ documents: 2, skipped: 1 })
  expect(knowledge.skipped(source.id)[0]).toMatchObject({ reason: "No text was found in it. It may be a scan." })
  expect((await knowledge.search("invoice total"))[0].document.path).toEndWith("good.pdf")
  await rm(root, { recursive: true })
})

test("with no model installed it says so, and a source indexed by another model is started again", async () => {
  const holder: { embedder?: ReturnType<typeof wordEmbedder> } = {}
  const knowledge = createKnowledge({ file: ":memory:", embedder: () => holder.embedder })
  open.push(knowledge)
  const root = await folder({ "a.md": "Alpha note about rivers." })
  const source = knowledge.add({ path: root })
  expect(() => knowledge.sync(source.id)).toThrow("Install the search model")
  holder.embedder = wordEmbedder("words/64")
  await knowledge.sync(source.id)
  expect(holder.embedder.texts).toBe(1)
  const other = wordEmbedder("other/64")
  holder.embedder = other
  // Vectors from the first model are not offered to the second.
  expect(await knowledge.search("rivers")).toEqual([])
  await knowledge.sync(source.id)
  expect(other.texts).toBe(1)
  expect((await knowledge.search("rivers"))[0].text).toContain("rivers")
  await rm(root, { recursive: true })
})

test("progress is reported while reading and cleared at the end", async () => {
  const seen: (Progress | undefined)[] = []
  const { knowledge } = make({ onChange: (progress) => seen.push(progress) })
  const root = await folder(notes)
  await knowledge.sync(knowledge.add({ path: root }).id)
  expect(seen.some((progress) => progress?.total === 3 && progress.current?.endsWith("garden.md"))).toBe(true)
  expect(seen.at(-1)).toBeUndefined()
  expect(knowledge.progress()).toBeUndefined()
  await rm(root, { recursive: true })
})

test("an export becomes Markdown files and a searchable source", async () => {
  const { knowledge } = make()
  const root = await folder({})
  const parsed = parseExport([
    {
      uuid: "aaaabbbb",
      name: "Bread",
      created_at: "2026-01-02T00:00:00Z",
      chat_messages: [
        { sender: "human", text: "How long should sourdough proof?" },
        { sender: "assistant", text: "About four hours at room temperature." },
      ],
    },
  ])
  const source = await knowledge.importConversations(parsed, path.join(root, "claude"))
  expect(source).toMatchObject({ kind: "conversations", name: "Claude conversations" })
  await knowledge.sync(source.id)
  const hits = await knowledge.search("sourdough proof")
  expect(hits[0].document.title).toBe("Bread")
  expect(hits[0].document.path).toEndWith("2026-01-02-bread-aaaabbbb.md")
  await rm(root, { recursive: true })
})

test("removing a source removes its passages", async () => {
  const { knowledge } = make()
  const root = await folder(notes)
  const source = knowledge.add({ path: root })
  await knowledge.sync(source.id)
  knowledge.remove(source.id)
  expect(knowledge.sources()).toEqual([])
  expect(await knowledge.search("tram")).toEqual([])
  await rm(root, { recursive: true })
})

test("a web page is read as its words", () => {
  const text = htmlText(
    "<html><head><style>p{}</style><script>x()</script></head><body><h2>Fees</h2><p>Late fee is &pound;5 &amp; rising.</p></body></html>",
  )
  expect(text).toContain("## Fees")
  expect(text).toContain("Late fee is &pound;5 & rising.")
  expect(text).not.toContain("x()")
})
