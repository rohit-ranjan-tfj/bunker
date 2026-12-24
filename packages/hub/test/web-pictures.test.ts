import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { parseFound } from "../src/found"
import { createPictureSearch, mixed } from "../src/picture-search"
import {
  createWebPictures,
  leadPicture,
  pictureSize,
  previewName,
  privateIp,
  publicAddress,
  robotsAllow,
  siteOf,
  worthShowing,
} from "../src/web-pictures"

/** The first bytes of a PNG that says it is this large. */
const png = (width: number, height: number) => {
  const bytes = new Uint8Array(32)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  new DataView(bytes.buffer).setUint32(16, width)
  new DataView(bytes.buffer).setUint32(20, height)
  return bytes
}

/** A JPEG with a note before the frame that holds its size. */
const jpeg = (width: number, height: number) => {
  const bytes = new Uint8Array(40)
  bytes.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc2, 0x00, 0x11, 0x08])
  new DataView(bytes.buffer).setUint16(13, height)
  new DataView(bytes.buffer).setUint16(15, width)
  return bytes
}

const result = (address: string) =>
  `<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(address)}">A page</a>`

const page = (picture: string, title = "A plug") =>
  `<html><head><title>ignored</title><meta property="og:title" content="${title}"><meta content="${picture}" property="og:image"><meta name="description" content="Seen from the side &amp; above."></head><body>`

// The sites here are made up and never asked for anything: every request goes to the stand-in below.
describe("pictures from web pages", () => {
  /** A web whose search finds the given pages. Every address is public unless `inside` names its host. */
  function start(answers: {
    /** The pages the search finds, for every search or by what was searched for. */
    results: string[] | ((query: string) => string[])
    /** Each site's robots file, by host. A site not named here has none. */
    robots?: Record<string, string | Response>
    pages?: Record<string, string | Response>
    pictures?: Record<string, Response>
    inside?: string[]
  }) {
    const asked: string[] = []
    const agents: string[] = []
    const rules: string[] = []
    const searches: string[] = []
    const web = createWebPictures({
      resolve: async (host) => (answers.inside?.includes(host) ? ["192.168.0.20"] : ["93.184.216.34"]),
      fetch: async (address, init) => {
        const url = new URL(address)
        if (url.pathname === "/robots.txt") {
          rules.push(url.hostname)
          const file = answers.robots?.[url.hostname]
          return file instanceof Response
            ? file
            : new Response(file ?? "none", { status: file === undefined ? 404 : 200 })
        }
        if (url.hostname === "html.duckduckgo.com") {
          const query = url.searchParams.get("q") ?? ""
          searches.push(query)
          const found = typeof answers.results === "function" ? answers.results(query) : answers.results
          return new Response(found.map(result).join("\n"))
        }
        asked.push(address)
        agents.push(new Headers(init?.headers).get("user-agent") ?? "")
        const body = answers.pages?.[address]
        if (body instanceof Response) return body
        if (body !== undefined) return new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } })
        return answers.pictures?.[address] ?? new Response("gone", { status: 404 })
      },
    })
    return { web, asked, agents, rules, searches }
  }

  test("takes the picture each page names as its own, one a site, in the order of the search", async () => {
    const { web, asked, agents, searches } = start({
      results: [
        "https://www.maker-site.com/plug",
        "https://shop.maker-site.com/plug/buy",
        "https://en.wikipedia.org/wiki/Plug",
        "https://news-site.org/story",
      ],
      pages: {
        "https://www.maker-site.com/plug": page("/media/plug.jpg"),
        "https://news-site.org/story": page("https://cdn-site.org/story.jpg?w=1200&amp;h=630", "The story"),
      },
    })
    const found = await web.find("plug", 4)
    expect(found).toEqual([
      {
        title: "A plug",
        about: "Seen from the side & above.",
        site: "maker-site.com",
        source: "https://www.maker-site.com/plug",
        address: "https://www.maker-site.com/media/plug.jpg",
      },
      {
        title: "The story",
        about: "Seen from the side & above.",
        site: "news-site.org",
        source: "https://news-site.org/story",
        address: "https://cdn-site.org/story.jpg?w=1200&h=630",
      },
    ])
    // The second page of the same site and the Wikipedia page are never opened.
    expect(asked).toEqual(["https://www.maker-site.com/plug", "https://news-site.org/story"])
    expect(searches).toEqual(["plug"])
    // The pages are told it is Bunker, and nothing else.
    expect(agents).toEqual([previewName, previewName])
  })

  test("keeps to each site's robots file, and asks for it once", async () => {
    const { web, asked, rules } = start({
      results: [
        "https://shop-site.com/item/42?ref=search",
        "https://closed-site.net/photos/1",
        "https://named-site.org/photos/1",
        "https://broken-site.io/photos/1",
        "https://open-site.dev/photos/1",
      ],
      robots: {
        "shop-site.com": "User-agent: *\nDisallow: /cart\nDisallow: /*?ref=\n",
        "closed-site.net": "User-agent: *\nDisallow: /\n",
        "named-site.org": "User-agent: *\nAllow: /\n\nUser-agent: Bunker\nDisallow: /photos/\n",
        "broken-site.io": new Response("down", { status: 503 }),
        "open-site.dev": "User-agent: *\nDisallow: /private/\n",
      },
      pages: { "https://open-site.dev/photos/1": page("https://open-site.dev/p.jpg") },
    })
    expect((await web.find("item", 3)).map((item) => item.source)).toEqual(["https://open-site.dev/photos/1"])
    expect(asked).toEqual(["https://open-site.dev/photos/1"])
    await web.find("item", 3)
    expect(rules.toSorted()).toEqual([
      "broken-site.io",
      "closed-site.net",
      "named-site.org",
      "open-site.dev",
      "shop-site.com",
    ])
  })

  test("reads a robots file", () => {
    const file = [
      "# a note",
      "User-agent: googlebot",
      "User-agent: bingbot",
      "Disallow:",
      "",
      "User-agent: *",
      "Disallow: /search",
      "Allow: /search/about",
      "Disallow: /*.pdf$",
      "Disallow: /tmp/ # scratch",
    ].join("\n")
    expect(robotsAllow(file, "/")).toBe(true)
    expect(robotsAllow(file, "/search?q=plug")).toBe(false)
    expect(robotsAllow(file, "/search/about")).toBe(true)
    expect(robotsAllow(file, "/files/a.pdf")).toBe(false)
    expect(robotsAllow(file, "/files/a.pdf.html")).toBe(true)
    expect(robotsAllow(file, "/tmp/x")).toBe(false)
    expect(robotsAllow("", "/anything")).toBe(true)
    expect(robotsAllow("User-agent: googlebot\nDisallow: /", "/anything")).toBe(true)
  })

  test("one shop's sites in several countries count as one", async () => {
    const { web, asked } = start({
      results: ["https://www.shop-site.in/item", "https://www.shop-site.co.uk/item", "https://shop-site.com/item"],
    })
    await web.find("item", 3)
    expect(asked).toEqual(["https://www.shop-site.in/item"])
  })

  test("a page that turns programs away, has no picture, or names a logo is skipped", async () => {
    const { web } = start({
      results: ["https://shop-site.com/item", "https://blog-site.net/post", "https://brand-site.org/"],
      pages: {
        "https://shop-site.com/item": new Response("Are you a robot?", { status: 503 }),
        "https://blog-site.net/post": "<html><head><title>No picture here</title></head>",
        "https://brand-site.org/": page("https://brand-site.org/assets/logo-share.png"),
      },
    })
    expect(await web.find("item", 3)).toEqual([])
  })

  test("never opens an address on this Mac or the home network, directly or through a redirect", async () => {
    const { web, asked } = start({
      results: [
        "http://plain-site.com/page",
        "https://192.168.0.20/admin",
        "https://router.local/",
        "https://printer-site.net/status",
        "https://bounce-site.org/go",
        "https://odd-site.com:8443/page",
      ],
      inside: ["printer-site.net"],
      pages: {
        "https://bounce-site.org/go": new Response(null, {
          status: 302,
          headers: { location: "https://127.0.0.1/secret" },
        }),
      },
    })
    expect(await web.find("anything", 4)).toEqual([])
    expect(asked).toEqual(["https://bounce-site.org/go"])
  })

  test("follows a redirect to another public page", async () => {
    const { web, asked } = start({
      results: ["https://short-site.com/x"],
      pages: {
        "https://short-site.com/x": new Response(null, { status: 301, headers: { location: "/long/page" } }),
        "https://short-site.com/long/page": page("https://cdn-site.com/a.webp"),
      },
    })
    expect((await web.find("x", 1)).map((item) => item.address)).toEqual(["https://cdn-site.com/a.webp"])
    expect(asked).toEqual(["https://short-site.com/x", "https://short-site.com/long/page"])
  })

  test("a redirect to a page its site forbids to programs is not followed", async () => {
    const { web, asked } = start({
      results: ["https://short-site.com/x"],
      robots: { "long-site.org": "User-agent: *\nDisallow: /members/\n" },
      pages: {
        "https://short-site.com/x": new Response(null, {
          status: 302,
          headers: { location: "https://long-site.org/members/page" },
        }),
        "https://long-site.org/members/page": page("https://cdn-site.org/a.jpg"),
      },
    })
    expect(await web.find("x", 1)).toEqual([])
    expect(asked).toEqual(["https://short-site.com/x"])
  })

  test("when shops turn it away, it looks once more among pages that review the thing", async () => {
    const { web, asked, searches } = start({
      results: (query) =>
        query.endsWith(" review")
          ? ["https://shop-site.com/vacuum", "https://magazine-site.org/vacuum-tested"]
          : ["https://shop-site.com/vacuum", "https://market-site.net/vacuum"],
      pages: {
        "https://shop-site.com/vacuum": new Response("Are you a robot?", { status: 503 }),
        "https://market-site.net/vacuum": "<html><head><title>Robot check</title></head>",
        "https://magazine-site.org/vacuum-tested": page("https://magazine-site.org/vacuum.jpg", "Tested"),
      },
    })
    expect((await web.find("vacuum", 4)).map((item) => item.title)).toEqual(["Tested"])
    expect(searches).toEqual(["vacuum", "vacuum review"])
    // The shop that refused is not asked a second time.
    expect(asked).toEqual([
      "https://shop-site.com/vacuum",
      "https://market-site.net/vacuum",
      "https://magazine-site.org/vacuum-tested",
    ])
  })

  test("a search that asks for a human gives nothing and opens nothing", async () => {
    const asked: string[] = []
    const web = createWebPictures({
      resolve: async () => ["93.184.216.34"],
      fetch: async (address) => {
        asked.push(address)
        return new Response('<div class="anomaly-modal__title">Unfortunately, bots use DuckDuckGo too.</div>')
      },
    })
    expect(await web.find("plug", 3)).toEqual([])
    expect(asked).toHaveLength(1)
  })

  test("fetches a picture, and refuses what is not one, an icon, or too large", async () => {
    const picture = (bytes: Uint8Array<ArrayBuffer>, type = "image/png", extra: Record<string, string> = {}) =>
      new Response(bytes, { headers: { "content-type": type, ...extra } })
    const { web } = start({
      results: [],
      pictures: {
        "https://cdn-site.com/good.png": picture(png(1200, 630)),
        "https://cdn-site.com/photo.jpg": picture(jpeg(800, 600), "image/jpeg"),
        "https://cdn-site.com/icon.png": picture(png(64, 64)),
        "https://cdn-site.com/banner.png": picture(png(2000, 120)),
        "https://cdn-site.com/page.png": picture(png(1200, 630), "text/html"),
        "https://cdn-site.com/drawing.svg": picture(png(1200, 630), "image/svg+xml"),
        "https://cdn-site.com/huge.png": picture(png(1200, 630), "image/png", { "content-length": "90000000" }),
      },
    })
    expect(await web.fetchPicture("https://cdn-site.com/good.png")).toMatchObject({
      extension: "png",
      width: 1200,
      height: 630,
    })
    expect(await web.fetchPicture("https://cdn-site.com/photo.jpg")).toMatchObject({
      extension: "jpg",
      width: 800,
      height: 600,
    })
    for (const name of ["icon.png", "banner.png", "page.png", "drawing.svg", "huge.png", "missing.png"])
      expect(await web.fetchPicture(`https://cdn-site.com/${name}`)).toBeUndefined()
    expect(await web.fetchPicture("https://10.0.0.5/cat.png")).toBeUndefined()
  })

  test("the address rule", () => {
    expect(publicAddress("https://www.example.com/a?b=1")?.toString()).toBe("https://www.example.com/a?b=1")
    for (const address of [
      "http://www.example.com/",
      "https://user:secret@www.example.com/",
      "https://www.example.com:8443/",
      "https://localhost/",
      "https://127.0.0.1/",
      "https://[::1]/",
      "https://2130706433/",
      "https://my-mac.local/",
      "https://nas.home/",
      "file:///etc/hosts",
      "not an address",
    ])
      expect(publicAddress(address)).toBeUndefined()
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0"])
      expect(privateIp(ip)).toBe(true)
    for (const ip of ["::1", "fe80::1", "fd00::1", "::ffff:192.168.1.1", "::"]) expect(privateIp(ip)).toBe(true)
    for (const ip of ["93.184.216.34", "8.8.8.8", "172.32.0.1", "2606:4700::1111", "::ffff:8.8.8.8"])
      expect(privateIp(ip)).toBe(false)
  })

  test("reads a page's picture, and a picture's size", () => {
    expect(
      leadPicture(`<meta name='twitter:image' content='https://i-site.com/p.jpg'>`, "https://a-site.com/x"),
    ).toEqual({
      title: "a-site.com",
      about: undefined,
      site: "a-site.com",
      source: "https://a-site.com/x",
      address: "https://i-site.com/p.jpg",
    })
    // A page that gives only its site's name is called what the search called it.
    const bare = `<title>A-Site.com</title><meta property="og:image" content="https://i-site.com/p.jpg">`
    expect(leadPicture(bare, "https://www.a-site.com/x", "A plug, 2 m")?.title).toBe("A plug, 2 m")
    expect(leadPicture(page("https://i-site.com/p.jpg"), "https://a-site.com/x", "From the search")?.title).toBe(
      "A plug",
    )
    expect(leadPicture(page("http://i-site.com/p.jpg"), "https://a-site.com/x")).toBeUndefined()
    expect(leadPicture(page("https://i-site.com/p.svg"), "https://a-site.com/x")).toBeUndefined()
    expect(leadPicture(page("https://192.168.0.20/p.jpg"), "https://a-site.com/x")).toBeUndefined()
    expect(pictureSize(png(640, 480))).toEqual({ width: 640, height: 480 })
    expect(pictureSize(jpeg(1024, 768))).toEqual({ width: 1024, height: 768 })
    expect(pictureSize(Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x40, 0x01, 0xf0, 0x00, 0, 0]))).toEqual({
      width: 320,
      height: 240,
    })
    expect(pictureSize(new TextEncoder().encode("<html>not a picture</html>"))).toBeUndefined()
    expect(worthShowing({ width: 1200, height: 630 })).toBe(true)
    expect(worthShowing({ width: 120, height: 120 })).toBe(false)
    expect(worthShowing(undefined)).toBe(true)
    expect(siteOf("www.shop.example.co.uk")).toBe("example.co.uk")
    expect(siteOf("kids.example.com")).toBe("example.com")
  })
})

describe("picture search with web pages", () => {
  const cleanup: string[] = []
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  test("mixes pictures from pages and from Wikimedia, and fetches on when a site refuses its picture", async () => {
    const folder = path.join(await mkdtemp(path.join(os.tmpdir(), "bunker-found-")), "found")
    cleanup.push(path.dirname(folder))
    const wikimedia = (name: string, index: number) => ({
      title: `File:${name}.jpg`,
      index,
      imageinfo: [
        {
          thumburl: `https://upload.wikimedia.org/thumb/${name}.jpg`,
          thumbwidth: 960,
          thumbheight: 640,
          mime: "image/jpeg",
          descriptionurl: `https://commons.wikimedia.org/wiki/File:${name}.jpg`,
          extmetadata: { Artist: { value: "Ann" }, LicenseShortName: { value: "CC0" } },
        },
      ],
    })
    const fromPage = (site: string) => ({
      title: `Plug at ${site}`,
      site,
      source: `https://${site}/plug`,
      address: `https://${site}/plug.png`,
    })
    const search = createPictureSearch({
      folder,
      web: () => "search",
      fetch: async (address) =>
        new URL(address).pathname === "/w/api.php"
          ? Response.json({ query: { pages: { 1: wikimedia("One", 1), 2: wikimedia("Two", 2) } } })
          : new Response(jpeg(960, 640), { headers: { "content-type": "image/jpeg" } }),
      pages: {
        find: async () => [fromPage("maker-site.com"), fromPage("closed-site.com"), fromPage("news-site.org")],
        fetchPicture: async (address) =>
          address.includes("closed")
            ? undefined
            : { bytes: png(1200, 630), extension: "png", width: 1200, height: 630 },
      },
    })
    const answer = await search.tool.run({ query: "plug" })
    const pictures = parseFound(typeof answer === "string" ? answer : answer.text)
    expect(pictures.map((picture) => [picture.title, picture.credit])).toEqual([
      ["Plug at maker-site.com", "From maker-site.com"],
      ["One", "Ann, CC0"],
      ["Two", "Ann, CC0"],
      ["Plug at news-site.org", "From news-site.org"],
    ])
    expect(pictures[0]).toMatchObject({ width: 1200, height: 630, source: "https://maker-site.com/plug" })
    expect(await readdir(folder)).toHaveLength(4)
    // A second search reuses what is kept and still knows the size.
    const again = await search.tool.run({ query: "plug", count: 1 })
    expect(parseFound(typeof again === "string" ? again : again.text)).toMatchObject([{ width: 1200, height: 630 }])
  })

  test("turn and turn about", () => {
    expect(mixed(["a", "b", "c"], [1])).toEqual(["a", 1, "b", "c"])
    expect(mixed([], [1, 2])).toEqual([1, 2])
  })
})
