import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { formatFound, parseFound } from "../src/found"
import { agentName, createPictureSearch, fits, pictureAddress, plain, readCommons } from "../src/picture-search"

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const commonsPage = (index: number, name: string, extra: Record<string, unknown> = {}) => ({
  title: `File:${name}`,
  index,
  imageinfo: [
    {
      thumburl: `https://thumb.wikimedia.org/commons/thumb/${encodeURI(name)}/960px-${encodeURI(name)}?utm_source=x`,
      thumbwidth: 960,
      thumbheight: 640,
      mime: "image/jpeg",
      descriptionurl: `https://commons.wikimedia.org/wiki/File:${encodeURI(name.replace(/ /g, "_"))}`,
      extmetadata: {
        Artist: { value: '<a href="//commons.wikimedia.org/wiki/User:Ann">Ann &amp; Bo</a>' },
        LicenseShortName: { value: "CC BY-SA 4.0" },
        ImageDescription: { value: "<p>A plug &#8212; seen from the side</p>" },
      },
      ...extra,
    },
  ],
})

const pages = (...list: ReturnType<typeof commonsPage>[]) => ({
  query: { pages: Object.fromEntries(list.map((page, index) => [String(index + 1), page])) },
})

describe("picture search", () => {
  const cleanup: string[] = []
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  /** A search whose network is the given answers: one function per kind of request. */
  async function start(answers: {
    commons?: (search: string) => unknown
    articles?: (search: string) => unknown
    picture?: (address: string) => Response
    web?: "off" | "ask" | "search" | "allow"
    contact?: string
  }) {
    const folder = path.join(await mkdtemp(path.join(os.tmpdir(), "bunker-found-")), "found")
    cleanup.push(path.dirname(folder))
    const asked: string[] = []
    const agents: string[] = []
    const waits: number[] = []
    const answer = (value: unknown) => (value instanceof Response ? value : Response.json(value ?? {}))
    const search = createPictureSearch({
      folder,
      web: () => answers.web ?? "search",
      contact: answers.contact,
      sleep: async (ms) => {
        waits.push(ms)
      },
      fetch: async (address, init) => {
        asked.push(address)
        agents.push(new Headers(init?.headers).get("user-agent") ?? "")
        const url = new URL(address)
        if (url.pathname !== "/w/api.php")
          return answers.picture?.(address) ?? new Response(PNG, { headers: { "content-type": "image/png" } })
        const words = url.searchParams.get("gsrsearch") ?? ""
        return answer(url.hostname === "en.wikipedia.org" ? answers.articles?.(words) : answers.commons?.(words))
      },
    })
    const run = async (args: Record<string, unknown>) => {
      const result = await search.tool.run(args)
      return typeof result === "string" ? { text: result, failed: false } : { failed: false, ...result }
    }
    return { folder, asked, agents, waits, run }
  }

  test("fetches what Commons finds and tells the conversation where each picture is", async () => {
    const { folder, asked, run } = await start({
      commons: () => pages(commonsPage(2, "Second plug.jpg"), commonsPage(1, "MagSafe 3 plug.jpg")),
    })
    const result = await run({ query: "  MagSafe   3 ", count: 2 })
    expect(result.failed).toBe(false)
    const found = parseFound(result.text)
    expect(found.map((picture) => picture.title)).toEqual(["MagSafe 3 plug", "Second plug"])
    expect(found[0]).toMatchObject({
      about: "A plug — seen from the side",
      credit: "Ann & Bo, CC BY-SA 4.0",
      width: 960,
      height: 640,
      source: "https://commons.wikimedia.org/wiki/File:MagSafe_3_plug.jpg",
    })
    expect(path.dirname(found[0].file)).toBe(folder)
    expect((await readdir(folder)).toSorted()).toEqual(found.map((picture) => path.basename(picture.file)).toSorted())
    expect(new Uint8Array(await Bun.file(found[0].file).arrayBuffer())).toEqual(PNG)
    // One search, then one request to a picture; the tracking query is not sent on.
    expect(new URL(asked[0]).searchParams.get("gsrsearch")).toBe("MagSafe 3")
    expect(asked.slice(1).every((address) => !address.includes("?"))).toBe(true)
    expect(result.text).toContain('Found 2 pictures for "MagSafe 3"')
  })

  test("a picture fetched before is not fetched again", async () => {
    const { asked, run } = await start({ commons: () => pages(commonsPage(1, "Red panda.jpg")) })
    const first = parseFound((await run({ query: "red panda", count: 1 })).text)
    const before = asked.length
    const second = parseFound((await run({ query: "red panda", count: 1 })).text)
    expect(second[0].file).toBe(first[0].file)
    expect(asked.length - before).toBe(1)
  })

  test("a question in plain words falls back to Wikipedia's articles, in three requests at most", async () => {
    const lead = (name: string) => ({
      pageimage: name,
      thumbnail: {
        source: `https://upload.wikimedia.org/thumb/${encodeURI(name)}/960px-${encodeURI(name)}`,
        width: 960,
        height: 720,
      },
    })
    const { asked, run } = await start({
      commons: (search) => (search === "MagSafe" ? pages(commonsPage(1, "Old MagSafe.jpg")) : {}),
      articles: () => ({
        query: {
          pages: {
            "9": { title: "MacBook Air", index: 2, ...lead("Air lead.jpg") },
            "4": { title: "MagSafe", index: 1, ...lead("MagSafe lead.jpg") },
            "7": { title: "No picture", index: 3 },
          },
        },
      }),
    })
    const result = await run({ query: "MacBook Air MagSafe charging port" })
    const found = parseFound(result.text)
    // The best article's own picture, then what Commons has under its title, then the next article's picture.
    expect(found.map((picture) => picture.title)).toEqual(["MagSafe lead", "Old MagSafe", "Air lead"])
    expect(found[0].about).toBe('The picture at the top of the Wikipedia article "MagSafe".')
    expect(found[0].source).toBe("https://en.wikipedia.org/wiki/File:MagSafe_lead.jpg")
    expect(asked.filter((address) => address.includes("/w/api.php"))).toHaveLength(3)
  })

  test("words that only say a picture is wanted are not searched for", async () => {
    const { asked, run } = await start({ commons: () => pages(commonsPage(1, "Red panda.jpg")) })
    await run({ query: "show me a picture of the red panda", count: 1 })
    expect(new URL(asked[0]).searchParams.get("gsrsearch")).toBe("red panda")
    await run({ query: "photo", count: 1 })
    expect(new URL(asked.findLast((address) => address.includes("api.php")) ?? "").searchParams.get("gsrsearch")).toBe(
      "photo",
    )
  })

  test("a search that already found enough asks nothing more", async () => {
    const { asked, run } = await start({
      commons: () =>
        pages(commonsPage(1, "A.jpg"), commonsPage(2, "B.jpg"), commonsPage(3, "C.jpg"), commonsPage(4, "D.jpg")),
    })
    expect(parseFound((await run({ query: "plug" })).text)).toHaveLength(3)
    expect(asked.filter((address) => address.includes("/w/api.php"))).toHaveLength(1)
  })

  test("told to slow down, it waits as long as asked and tries once more", async () => {
    const state = { calls: 0 }
    const { waits, run } = await start({
      commons: () => {
        state.calls += 1
        return state.calls === 1
          ? new Response("slow down", { status: 429, headers: { "retry-after": "2" } })
          : pages(commonsPage(1, "Taj Mahal.jpg"))
      },
    })
    expect(parseFound((await run({ query: "Taj Mahal", count: 1 })).text)).toHaveLength(1)
    expect(waits).toEqual([2000])
  })

  test("an article about something else is not used, nor what Commons has under its title", async () => {
    const { asked, run } = await start({
      commons: (search) => (search === "DSEE" ? pages(commonsPage(1, "Dseed pinus.jpg")) : {}),
      articles: () => ({
        query: {
          pages: {
            "1": {
              title: "DSEE",
              index: 1,
              pageimage: "DSEE logo.png",
              thumbnail: { source: "https://upload.wikimedia.org/thumb/DSEE_logo.png", width: 960, height: 400 },
            },
          },
        },
      }),
    })
    const result = await run({ query: "Sony WH-1000XM5 headphones" })
    expect(result.failed).toBe(true)
    expect(result.text).toContain("No pictures were found")
    expect(asked).toHaveLength(2)
    expect(fits("MagSafe", "MacBook Air MagSafe charging port")).toBe(true)
    expect(fits("Red panda", "red pandas in snow")).toBe(true)
    expect(fits("Mercury (planet)", "planet mercury")).toBe(true)
    expect(fits("DSEE", "Sony WH-1000XM5 headphones")).toBe(false)
    expect(fits("MacBook Air", "charging port mac air")).toBe(false)
    expect(fits("", "anything")).toBe(false)
  })

  test("told to wait a long time, it says so and does not sit through it", async () => {
    const { asked, waits, run } = await start({
      commons: () => new Response("slow down", { status: 429, headers: { "retry-after": "60" } }),
      articles: () => new Response("slow down", { status: 429, headers: { "retry-after": "60" } }),
    })
    const result = await run({ query: "Taj Mahal" })
    expect(result.failed).toBe(true)
    expect(result.text).toContain("slow down")
    expect(result.text).toContain("in a minute")
    expect(waits).toEqual([])
    expect(asked).toHaveLength(2)
  })

  test("names itself to Wikimedia, with a contact only when the user gave one", async () => {
    const plainly = await start({ commons: () => pages(commonsPage(1, "A.jpg")) })
    await plainly.run({ query: "plug", count: 1 })
    expect(new Set(plainly.agents)).toEqual(
      new Set(["Bunker/1.0 (personal assistant on one computer; picture search)"]),
    )
    const named = await start({ contact: " me@example.org ", commons: () => pages(commonsPage(1, "A.jpg")) })
    await named.run({ query: "plug", count: 1 })
    expect(new Set(named.agents)).toEqual(new Set(["Bunker/1.0 (me@example.org)"]))
    expect(agentName("a(b)\nc")).toBe("Bunker/1.0 (abc)")
  })

  test("a refused search is tried once more", async () => {
    const state = { calls: 0 }
    const { run } = await start({
      commons: () => {
        state.calls += 1
        return state.calls === 1 ? { error: { code: "busy" } } : pages(commonsPage(1, "Taj Mahal.jpg"))
      },
    })
    const result = await run({ query: "Taj Mahal", count: 1 })
    expect(parseFound(result.text)).toHaveLength(1)
    expect(state.calls).toBe(2)
  })

  test("with the web switched off nothing is asked", async () => {
    const { asked, run } = await start({ web: "off", commons: () => pages(commonsPage(1, "Red panda.jpg")) })
    const result = await run({ query: "red panda" })
    expect(result.failed).toBe(true)
    expect(result.text).toContain("switched off")
    expect(asked).toEqual([])
  })

  test("says so when nothing is found, and when nothing can be fetched", async () => {
    const none = await start({})
    expect(await none.run({ query: "zzzz qqqq" })).toMatchObject({ failed: true })
    expect((await none.run({ query: "" })).failed).toBe(true)
    const page = await start({
      commons: () => pages(commonsPage(1, "Not a picture.jpg")),
      picture: () => new Response("<html>", { headers: { "content-type": "text/html" } }),
    })
    const result = await page.run({ query: "page" })
    expect(result.failed).toBe(true)
    expect(result.text).toContain("none could be fetched")
    expect(await readdir(page.folder)).toEqual([])
  })

  test("only plain Wikimedia addresses are fetched", async () => {
    expect(pictureAddress("https://upload.wikimedia.org/a/b.jpg?utm_source=x#top")).toBe(
      "https://upload.wikimedia.org/a/b.jpg",
    )
    ;[
      "http://upload.wikimedia.org/a.jpg",
      "https://wikimedia.org.example.com/a.jpg",
      "https://example.com/a.jpg",
      "https://user@upload.wikimedia.org/a.jpg",
      "https://upload.wikimedia.org:8443/a.jpg",
      "file:///etc/passwd",
      "not an address",
    ].forEach((address) => expect(pictureAddress(address)).toBeUndefined())
    const { asked, run } = await start({
      commons: () => pages(commonsPage(1, "Elsewhere.jpg", { thumburl: "https://127.0.0.1:4096/api/bunker/status" })),
    })
    expect((await run({ query: "elsewhere", count: 1 })).failed).toBe(true)
    expect(asked).toHaveLength(1)
    expect(asked.some((address) => address.includes("127.0.0.1"))).toBe(false)
  })

  test("reads Commons' answer: order, icons left out, markup made plain", () => {
    const found = readCommons(
      pages(
        commonsPage(2, "B.png"),
        commonsPage(1, "Tiny icon.png", { thumbwidth: 64, thumbheight: 64 }),
        commonsPage(3, "A_b.svg", { extmetadata: {}, mime: "image/svg+xml" }),
        commonsPage(4, "A film.ogv", { mime: "application/ogg" }),
        commonsPage(5, "A scan.pdf", { mime: "application/pdf" }),
      ),
    )
    expect(found.map((picture) => picture.title)).toEqual(["B", "A b"])
    expect(found[1].credit).toBeUndefined()
    expect(readCommons({ error: {} })).toEqual([])
    expect(plain("<b>Tom &amp; Jerry</b>&nbsp;&#x41;&#66; &unknown;", 40)).toBe("Tom & Jerry AB &unknown;")
    expect(plain("a".repeat(50), 10)).toBe(`${"a".repeat(9)}…`)
  })

  test("the answer reads back as it was written", () => {
    const pictures = [
      {
        title: "One",
        about: "First",
        credit: "Ann, CC0",
        file: "/data/found/a b.jpg",
        width: 960,
        height: 640,
        source: "https://commons.wikimedia.org/wiki/File:One.jpg",
      },
      {
        title: "Two",
        file: "/data/found/c.png",
        width: 800,
        height: 600,
        source: "https://commons.wikimedia.org/wiki/File:Two.png",
      },
    ]
    expect(parseFound(formatFound("two things", pictures))).toEqual(
      pictures.map((picture) => ({ about: undefined, credit: undefined, ...picture })),
    )
    expect(formatFound("one", pictures.slice(0, 1))).toContain("Found 1 picture for")
    expect(parseFound("Made the picture: 768 by 768.")).toEqual([])
  })
})
