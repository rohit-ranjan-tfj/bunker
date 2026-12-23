import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { openZim, ZimError } from "../src/zim"
import { writeZim, type Item } from "./zim-writer"

const page = (title: string, body: string) =>
  `<html><head><title>${title}</title></head><body><h1>${title}</h1><p>${body}</p></body></html>`

const items: Item[] = [
  {
    namespace: "C",
    path: "Photosynthesis",
    mime: "text/html",
    content: page("Photosynthesis", "Plants turn light into sugar."),
  },
  { namespace: "C", path: "Chlorophyll", mime: "text/html", content: page("Chlorophyll", "The green pigment.") },
  {
    namespace: "C",
    path: "Zürich",
    title: "Zürich (city)",
    mime: "text/html",
    content: page("Zürich", "A city on a lake."),
  },
  { namespace: "C", path: "Zurich", redirect: "CZürich" },
  { namespace: "C", path: "Zuerich", redirect: "CZurich" },
  { namespace: "C", path: "style.css", mime: "text/css", content: "body { margin: 0 }" },
  { namespace: "C", path: "Lake", mime: "text/html", content: page("Lake", "x".repeat(70_000)) },
  { namespace: "M", path: "Title", mime: "text/plain", content: "Test Encyclopedia" },
  { namespace: "M", path: "Language", mime: "text/plain", content: "eng" },
]

describe("reading ZIM files", () => {
  const cleanup: (() => Promise<unknown>)[] = []
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((stop) => stop()))
  })

  async function made(options: Parameters<typeof writeZim>[1] = {}, content = items) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "bunker-zim-"))
    const file = path.join(dir, "test.zim")
    await writeFile(file, writeZim(content, options))
    const zim = await openZim(file)
    cleanup.push(async () => {
      await zim.close()
      await rm(dir, { recursive: true, force: true })
    })
    return zim
  }

  const variants: [string, Parameters<typeof writeZim>[1]][] = [
    ["zstd clusters", {}],
    ["plain clusters", { compress: false }],
    ["wide offsets", { wide: true }],
    ["one blob per cluster", { perCluster: 1 }],
  ]
  test.each(variants)("articles are found by path and read whole (%s)", async (_, options) => {
    const zim = await made(options)
    expect(zim).toMatchObject({ entries: 9, version: "6.1", modern: true })
    const found = await zim.find("C", "Photosynthesis")
    expect(found).toMatchObject({ title: "Photosynthesis", mime: "text/html" })
    expect(new TextDecoder().decode(await zim.read(found!))).toContain("Plants turn light into sugar.")
    const lake = await zim.find("C", "Lake")
    expect((await zim.read(lake!)).length).toBeGreaterThan(70_000)
    expect(new TextDecoder().decode(await zim.read((await zim.find("C", "style.css"))!))).toBe("body { margin: 0 }")
    expect(await zim.find("C", "Nothing here")).toBeUndefined()
    expect(await zim.find("A", "Photosynthesis")).toBeUndefined()
  })

  test("a redirect leads to the article, through more than one hop, and titles differ from paths", async () => {
    const zim = await made()
    const alias = await zim.find("C", "Zuerich")
    expect(alias?.redirect).toBeDefined()
    const target = await zim.resolve(alias!)
    expect(target).toMatchObject({ path: "Zürich", title: "Zürich (city)" })
    expect(new TextDecoder().decode(await zim.read(target!))).toContain("A city on a lake.")
    await expect(zim.read(alias!)).rejects.toThrow(ZimError)
  })

  test("metadata and a walk over every entry in order", async () => {
    const zim = await made()
    expect(await zim.metadata("Title")).toBe("Test Encyclopedia")
    expect(await zim.metadata("Language")).toBe("eng")
    expect(await zim.metadata("Creator")).toBeUndefined()
    const all = await Array.fromAsync(zim.walk())
    expect(all.map((entry) => entry.namespace + entry.path)).toEqual([
      "CChlorophyll",
      "CLake",
      "CPhotosynthesis",
      "CZuerich",
      "CZurich",
      "CZürich",
      "Cstyle.css",
      "MLanguage",
      "MTitle",
    ])
    expect((await Array.fromAsync(zim.walk(7))).map((entry) => entry.path)).toEqual(["Language", "Title"])
  })

  test("a walk over more entries than one read holds gives each once", async () => {
    const many: Item[] = Array.from({ length: 9000 }, (_, index) => ({
      namespace: "C",
      path: `Article ${String(index).padStart(5, "0")}`,
      mime: "text/html",
      content: `<p>${index}</p>`,
    }))
    const zim = await made({ perCluster: 500 }, many)
    const seen = await Array.fromAsync(zim.walk())
    expect(seen).toHaveLength(9000)
    expect(seen[8999].path).toBe("Article 08999")
    expect(new Set(seen.map((entry) => entry.path)).size).toBe(9000)
    const one = await zim.find("C", "Article 04321")
    expect(new TextDecoder().decode(await zim.read(one!))).toBe("<p>4321</p>")
  })

  test("files that are not ZIM, or use the old compression, are refused with a reason", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "bunker-zim-"))
    cleanup.push(() => rm(dir, { recursive: true, force: true }))
    const other = path.join(dir, "notes.zim")
    await writeFile(other, "x".repeat(200))
    await expect(openZim(other)).rejects.toThrow("not a ZIM file")

    const old = writeZim(items, { compress: false, perCluster: 100 })
    // Mark the first cluster as xz-compressed, as files from before 2021 are.
    const clusterPointers = Number(old.readBigUInt64LE(48))
    old[Number(old.readBigUInt64LE(clusterPointers))] = 4
    const file = path.join(dir, "old.zim")
    await writeFile(file, old)
    const zim = await openZim(file)
    cleanup.push(() => zim.close())
    await expect(zim.read((await zim.find("C", "Lake"))!)).rejects.toThrow("xz")
  })
})
