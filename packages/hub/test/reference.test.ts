import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { writeZim, type Item } from "../../knowledge/test/zim-writer"
import type { HubEvent, ReferenceArticle, ReferenceHit, ReferenceInfo } from "../src/api"
import { resolveHome } from "../src/home"
import { articleText, createReference, PART, titleQuery } from "../src/reference"
import { createRouter } from "../src/router"

const page = (title: string, body: string) =>
  `<html><head><title>${title}</title><style>p { color: red }</style></head><body><h1>${title}</h1>${body}</body></html>`

const encyclopedia: Item[] = [
  {
    namespace: "C",
    path: "Photosynthesis",
    mime: "text/html",
    content: page(
      "Photosynthesis",
      `<p>Photosynthesis turns light into chemical energy.<sup>[1]</sup></p><table class="infobox"><tr><td>Box text</td></tr></table>
       <h2>Overview</h2><p>${"Plants, algae and some bacteria do it. ".repeat(400)}</p><div class="reflist"><p>Smith 1999</p></div>`,
    ),
  },
  {
    namespace: "C",
    path: "Photosynthetic_efficiency",
    mime: "text/html",
    content: page("Photosynthetic efficiency", "<p>A ratio.</p>"),
  },
  {
    namespace: "C",
    path: "United_States",
    title: "United States",
    mime: "text/html",
    content: page("United States", "<p>A country in North America.</p>"),
  },
  { namespace: "C", path: "USA", redirect: "CUnited_States" },
  { namespace: "C", path: "-/style.css", mime: "text/css", content: "body{}" },
  { namespace: "C", path: "I/leaf.png", mime: "image/png", content: new Uint8Array([1, 2, 3]) },
  { namespace: "M", path: "Title", mime: "text/plain", content: "Pocket Encyclopedia" },
  { namespace: "M", path: "Language", mime: "text/plain", content: "eng" },
  { namespace: "M", path: "Date", mime: "text/plain", content: "2026-11-01" },
]

describe("the offline reference library", () => {
  const cleanup: (() => Promise<unknown>)[] = []
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((stop) => stop()))
  })

  async function start() {
    const dir = await mkdtemp(path.join(os.tmpdir(), "bunker-reference-"))
    const home = resolveHome(dir)
    const router = createRouter("/api/bunker")
    const events: HubEvent[] = []
    const changes = { count: 0 }
    const reference = createReference({
      home,
      router,
      emit: (event) => events.push(event),
      changed: () => {
        changes.count += 1
      },
      batch: 2,
    })
    cleanup.push(async () => {
      await reference.close()
      await rm(dir, { recursive: true, force: true })
    })
    const call = async <T>(method: string, route: string) => {
      const response = await router.fetch(new Request(`http://bunker.test/api/bunker${route}`, { method }))
      return { status: response.status, body: (await response.json()) as T }
    }
    const scanned = async () => {
      await reference.scan()
      await reference.settled()
    }
    return { home, reference, events, changes, call, scanned }
  }

  test("a file put in the folder is indexed, described and searchable by title", async () => {
    const { home, reference, call, scanned, changes, events } = await start()
    expect((await call<ReferenceInfo>("GET", "/reference")).body).toEqual({ folder: home.reference, files: [] })
    expect(reference.ready()).toBe(false)
    await writeFile(path.join(home.reference, "pocket.zim"), writeZim(encyclopedia))
    await writeFile(path.join(home.reference, "notes.txt"), "not a collection")
    await scanned()
    const listed = (await call<ReferenceInfo>("GET", "/reference")).body.files
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({
      name: "pocket.zim",
      title: "Pocket Encyclopedia",
      language: "eng",
      date: "2026-11-01",
      // Three pages and one other name for a page; the stylesheet and the picture are not titles.
      articles: 4,
      status: "ready",
    })
    expect(reference.ready()).toBe(true)
    // Agents were told once that there is now something to look up.
    expect(changes.count).toBe(1)
    expect(events.some((event) => event.type === "reference.updated")).toBe(true)

    const search = async (q: string) =>
      (await call<{ hits: ReferenceHit[] }>("GET", `/reference/search?q=${encodeURIComponent(q)}`)).body.hits
    // The exact title comes before a longer one that starts the same way.
    expect((await search("photosynthesis")).map((hit) => hit.title)).toEqual(["Photosynthesis"])
    expect((await search("photosynth")).map((hit) => hit.title)).toEqual([
      "Photosynthesis",
      "Photosynthetic efficiency",
    ])
    expect((await search("united sta")).map((hit) => hit.path)).toEqual(["United_States"])
    expect((await search("usa")).map((hit) => hit.path)).toEqual(["USA"])
    expect(await search('"); drop table titles; --')).toEqual([])
    expect(await search("")).toEqual([])

    // Scanning again changes nothing and indexes nothing twice.
    await scanned()
    expect((await search("photosynth")).length).toBe(2)
    expect(changes.count).toBe(1)
  })

  test("an article is read as plain words, and another name for it leads to it", async () => {
    const { home, call, scanned } = await start()
    await writeFile(path.join(home.reference, "pocket.zim"), writeZim(encyclopedia))
    await scanned()
    const read = (target: string) =>
      call<ReferenceArticle>("GET", `/reference/article?file=pocket.zim&path=${encodeURIComponent(target)}`)
    const usa = await read("USA")
    expect(usa.body).toMatchObject({ path: "United_States", title: "United States" })
    expect(usa.body.text).toContain("A country in North America.")
    const article = (await read("Photosynthesis")).body.text
    expect(article).toStartWith("# Photosynthesis")
    expect(article).toContain("Photosynthesis turns light into chemical energy.")
    expect(article).toContain("## Overview")
    // Footnote marks, the fact box, the reference list and the stylesheet are left out.
    expect(article).not.toContain("[1]")
    expect(article).not.toContain("Box text")
    expect(article).not.toContain("Smith 1999")
    expect(article).not.toContain("color: red")
    expect((await read("Nothing")).status).toBe(404)
    expect((await call<unknown>("GET", "/reference/article?file=other.zim&path=USA")).status).toBe(404)
    expect((await call<unknown>("GET", "/reference/article?file=pocket.zim")).status).toBe(400)
  })

  test("an agent looks a topic up and reads on in parts", async () => {
    const { home, reference, scanned } = await start()
    const look = async (args: Record<string, unknown>) => {
      const result = await reference.tool.run(args)
      return typeof result === "string" ? { text: result, failed: undefined } : result
    }
    expect((await look({ topic: "Photosynthesis" })).failed).toBe(true)
    await writeFile(path.join(home.reference, "pocket.zim"), writeZim(encyclopedia))
    await scanned()
    const first = await look({ topic: "photosynth" })
    expect(first.failed).toBeUndefined()
    expect(first.text).toStartWith("[Photosynthesis, part 1 of 4]\n\n# Photosynthesis")
    expect(first.text).toContain("[More: call again with part 2.]")
    expect(first.text).toContain("Other titles: Photosynthetic efficiency")
    expect(first.text.length).toBeLessThan(PART + 300)
    const last = await look({ topic: "photosynthesis", part: 4 })
    expect(last.text).toStartWith("[Photosynthesis, part 4 of 4]")
    expect(last.text).not.toContain("[More")
    expect((await look({ topic: "photosynthesis", part: 9 })).failed).toBe(true)
    expect((await look({ topic: "zebra crossing" })).text).toContain("Nothing in the reference library")
    expect((await look({})).failed).toBe(true)
  })

  test("a file that goes away is forgotten, and a broken one is reported, not fatal", async () => {
    const { home, reference, call, scanned, changes } = await start()
    await writeFile(path.join(home.reference, "pocket.zim"), writeZim(encyclopedia))
    await writeFile(
      path.join(home.reference, "broken.zim"),
      "this is not a zim file at all, just text to fill the header",
    )
    await scanned()
    const files = (await call<ReferenceInfo>("GET", "/reference")).body.files
    expect(files.map((file) => [file.name, file.status])).toEqual([
      ["broken.zim", "failed"],
      ["pocket.zim", "ready"],
    ])
    expect(files[0].error).toContain("not a ZIM file")
    await rm(path.join(home.reference, "pocket.zim"))
    await scanned()
    expect((await call<ReferenceInfo>("GET", "/reference")).body.files.map((file) => file.name)).toEqual(["broken.zim"])
    expect(reference.search("photosynthesis")).toEqual([])
    expect(reference.ready()).toBe(false)
    // Agents were told when the library became usable and again when it stopped being so.
    expect(changes.count).toBe(2)
  })

  test("title searches and article clean-up on their own", () => {
    expect(titleQuery("Battle of Hastings")).toBe('"battle" "of" "hastings"*')
    expect(titleQuery("  ")).toBe("")
    expect(articleText("<p>One</p>\n\n\n\n<p>Two &amp; three</p>")).toBe("One\n\nTwo & three")
  })
})
