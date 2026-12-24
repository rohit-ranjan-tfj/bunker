// Real pictures for a conversation: "show me what it looks like". They come from two places. Wikimedia needs no
// account and says who made each picture and under which licence. The wider web (`web-pictures.ts`) gives the
// picture each page of an ordinary web search names as its own: shops, makers, news sites. Only the search
// words leave this Mac, and the pages found are opened without them. The hub fetches the pictures and keeps
// them in the data folder, so the app itself never talks to another machine and an old conversation still shows
// its pictures with the network off. When the model in memory can see, it looks at the pictures first
// (`picture-look.ts`) and the ones that do not show the thing asked for are left out.

import { createHash } from "node:crypto"
import { mkdir, readdir, rm, stat } from "node:fs/promises"
import path from "node:path"
import type { WebAccess } from "./api"
import { formatFound, type FoundPicture } from "./found"
import { choose, type Look } from "./picture-look"
import type { HubTool } from "./tools/server"
import { pictureSize, type PagePicture, type WebPictures } from "./web-pictures"

type Fetcher = (address: string, init?: RequestInit) => Promise<Response>

/** A picture the search named, before it is fetched. */
export type Candidate = Omit<FoundPicture, "file"> & { readonly address: string }

/**
 * Wikimedia asks every program to name itself, and allows more requests a minute to one that also says how to
 * reach its owner. Nothing about the user or this Mac is sent unless they put an address in `BUNKER_CONTACT`.
 */
export const agentName = (contact?: string) => {
  const reach = (contact ?? "")
    .replace(/[^\x20-\x7e]|[()]/g, "")
    .trim()
    .slice(0, 120)
  return `Bunker/1.0 (${reach || "personal assistant on one computer; picture search"})`
}
const COMMONS = "https://commons.wikimedia.org/w/api.php"
const WIKIPEDIA = "https://en.wikipedia.org/w/api.php"
/** Pictures are fetched at this width: sharp in a conversation, about 150 KB each. */
const WIDTH = 960
const MOST = 6
const LARGEST = 8 * 1024 * 1024
/** How many more pictures than asked for are fetched when they will be looked at, since some are then left out. */
const SPARE = 2
/** How many fetched pictures are kept; the oldest go first. */
const KEPT = 1000
/** A refusal that asks for a longer wait than this is passed on to the user, not sat through. */
const LONGEST_WAIT = 8000
/** Wikimedia asks for no more than three requests at once. */
const AT_ONCE = 3
/** What Commons holds that is a picture. A drawing (SVG) is fetched as the PNG Commons makes of it. */
const SHOWN = ["image/jpeg", "image/png", "image/gif", "image/webp", "image/svg+xml"]
/** Words people add when asking for a picture that no picture's page is filed under. */
const FILLER = /\b(?:a|an|the|of|show|me|picture|pictures|photo|photos|photograph|image|images|pic|pics)\b/gi
const TYPES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const text = (value: unknown) => (typeof value === "string" ? value : "")
const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0)

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " }

/** Markup from a picture's page as one line of plain text, cut to `most` characters. */
export function plain(html: string, most: number) {
  const line = html
    .replace(/<[^>]*>/g, " ")
    .replace(/&(#\d+|#x[\da-f]+|[a-z]+);/gi, (whole, name: string) => {
      if (name[0] !== "#") return ENTITIES[name.toLowerCase()] ?? whole
      const code =
        name[1].toLowerCase() === "x" ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10)
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    })
    .replace(/\s+/g, " ")
    .trim()
  return line.length > most ? `${line.slice(0, most - 1).trimEnd()}…` : line
}

/** The address to fetch a picture from, or nothing when it is not a plain Wikimedia address. */
export function pictureAddress(address: string) {
  if (!URL.canParse(address)) return undefined
  const url = new URL(address)
  const host = url.hostname.toLowerCase()
  if (url.protocol !== "https:" || !(host === "wikimedia.org" || host.endsWith(".wikimedia.org"))) return undefined
  if (url.username || url.password || url.port) return undefined
  // The query only says where the link was found.
  url.search = ""
  url.hash = ""
  return url.toString()
}

/** The pictures in an answer from Wikimedia Commons, in the order it ranked them. */
export function readCommons(body: unknown): Candidate[] {
  const pages = isRecord(body) && isRecord(body.query) ? body.query.pages : undefined
  if (!isRecord(pages)) return []
  return Object.values(pages)
    .filter(isRecord)
    .toSorted((a, b) => number(a.index) - number(b.index))
    .flatMap((page) => {
      const info = Array.isArray(page.imageinfo) ? page.imageinfo[0] : undefined
      if (!isRecord(info)) return []
      const address = text(info.thumburl)
      const source = text(info.descriptionurl)
      const width = number(info.thumbwidth)
      const height = number(info.thumbheight)
      // Icons and slivers are not what anyone asks to see, and a recording or a document is not a picture.
      if (!address || !source || width < 200 || height < 120) return []
      if (!SHOWN.includes(text(info.mime))) return []
      const details = isRecord(info.extmetadata) ? info.extmetadata : {}
      const detail = (key: string) => {
        const item = details[key]
        return isRecord(item) ? text(item.value) : ""
      }
      const name = text(page.title)
        .replace(/^File:/, "")
        .replace(/\.[a-z0-9]{2,5}$/i, "")
        .replace(/_/g, " ")
      const credit = [plain(detail("Artist"), 60), plain(detail("LicenseShortName"), 30)].filter(Boolean).join(", ")
      return [
        {
          title: plain(name, 90),
          about: plain(detail("ImageDescription"), 160) || undefined,
          credit: credit || undefined,
          width,
          height,
          source,
          address,
        },
      ]
    })
}

type Article = { readonly title: string; readonly lead?: Candidate }

/**
 * The articles in an answer from Wikipedia, best first, each with its lead picture if it has a free one. That
 * answer does not name the author, so the caption links to the picture's page, which does.
 */
export function readArticles(body: unknown): Article[] {
  const pages = isRecord(body) && isRecord(body.query) ? body.query.pages : undefined
  if (!isRecord(pages)) return []
  return Object.values(pages)
    .filter(isRecord)
    .toSorted((a, b) => number(a.index) - number(b.index))
    .flatMap((page) => {
      const title = text(page.title)
      if (!title) return []
      const name = text(page.pageimage)
      const thumb = isRecord(page.thumbnail) ? page.thumbnail : {}
      const address = text(thumb.source)
      const width = number(thumb.width)
      const height = number(thumb.height)
      if (!name || !address || width < 200 || height < 120) return [{ title }]
      const lead: Candidate = {
        title: plain(name.replace(/\.[a-z0-9]{2,5}$/i, "").replace(/_/g, " "), 90),
        about: `The picture at the top of the Wikipedia article "${plain(title, 80)}".`,
        width,
        height,
        source: `https://en.wikipedia.org/wiki/File:${encodeURIComponent(name.replace(/ /g, "_"))}`,
        address,
      }
      return [{ title, lead }]
    })
}

/** A picture to fetch: one from Wikimedia, or one a web page names as its own. */
type Pick = { readonly library: Candidate } | { readonly page: PagePicture }

/** The two lists as one, turn and turn about, so a short answer still has pictures from both. */
export function mixed<A, B>(first: readonly A[], second: readonly B[]): (A | B)[] {
  return Array.from({ length: Math.max(first.length, second.length) }).flatMap((_, index) => [
    ...first.slice(index, index + 1),
    ...second.slice(index, index + 1),
  ])
}

const words = (line: string) =>
  line
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map((word) => (word.length > 3 ? word.replace(/s$/, "") : word))

/**
 * True when an article is about the thing asked for: every word of its title is among the words asked.
 * Wikipedia's search always finds something, and for "Sony WH-1000XM5 headphones" its best article was one
 * about a sound technology, whose title then matched pictures of a pine seed.
 */
export function fits(title: string, query: string) {
  const asked = new Set(words(query))
  const named = words(title.replace(/\s*\([^)]*\)\s*$/, ""))
  return named.length > 0 && named.every((word) => asked.has(word))
}

/** One picture can be reached by two pages; the address it is fetched from tells them apart. */
const unique = (list: readonly Candidate[]) => {
  const key = (item: Candidate) => pictureAddress(item.address) ?? item.address
  return list.filter((item, index) => list.findIndex((other) => key(other) === key(item)) === index)
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** How long a refusal asks to wait, in milliseconds. Wikimedia says five seconds when it names no time. */
function waitOf(response: Response) {
  const seconds = Number.parseInt(response.headers.get("retry-after") ?? "", 10)
  return (Number.isFinite(seconds) && seconds > 0 ? seconds : 5) * 1000
}

export function createPictureSearch(options: {
  /** Where fetched pictures are kept. */
  folder: string
  /** What agents may do on the web right now. */
  web: () => WebAccess
  fetch?: Fetcher
  /** An email or web address the user chose to give Wikimedia. */
  contact?: string
  /** Pictures from pages across the web. Without it the pictures come from Wikimedia alone. */
  pages?: WebPictures
  /** Shows the pictures to the model in memory, when it can see, before they are shown to the user. */
  look?: Look
  sleep?: (ms: number) => Promise<unknown>
}) {
  const fetcher: Fetcher = options.fetch ?? ((address, init) => fetch(address, init))
  const pause = options.sleep ?? sleep
  const agent = agentName(options.contact)
  /** Set when Wikimedia said "too many requests" and would not be satisfied by one short wait. */
  const state = { limited: false }

  async function once(address: string): Promise<{ body?: Record<string, unknown>; wait?: number }> {
    const response = await fetcher(address, {
      headers: { "user-agent": agent, accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    }).catch(() => undefined)
    if (!response) return {}
    if (response.status === 429 || response.status === 503) return { wait: waitOf(response) }
    const body: unknown = response.ok ? await response.json().catch(() => undefined) : undefined
    return isRecord(body) && !("error" in body) ? { body } : {}
  }

  /**
   * One question to Wikimedia, asked a second time when the first is refused: its search now and then answers
   * "too busy", and a program that asks too often is told how long to wait.
   */
  async function ask(base: string, params: Record<string, string>) {
    const address = `${base}?${new URLSearchParams({ action: "query", format: "json", ...params })}`
    const first = await once(address)
    if (first.body) return first.body
    if ((first.wait ?? 0) > LONGEST_WAIT) {
      state.limited = true
      return undefined
    }
    await pause(first.wait ?? 600)
    const second = await once(address)
    if (second.wait !== undefined) state.limited = true
    return second.body
  }

  /**
   * Files on Commons whose page has every word of the query. The search is asked in plain words: with its own
   * file-type filter it answers "too busy" much of the time, so recordings and documents are left out here.
   */
  const searchCommons = async (query: string) =>
    readCommons(
      await ask(COMMONS, {
        prop: "imageinfo",
        iiprop: "url|size|mime|extmetadata",
        iiurlwidth: String(WIDTH),
        iiextmetadatafilter: "LicenseShortName|Artist|ImageDescription",
        generator: "search",
        gsrnamespace: "6",
        gsrlimit: "20",
        gsrsearch: query,
      }),
    )

  const searchArticles = async (query: string) =>
    readArticles(
      await ask(WIKIPEDIA, {
        generator: "search",
        gsrlimit: "3",
        gsrsearch: query,
        prop: "pageimages",
        piprop: "thumbnail|name",
        pithumbsize: String(WIDTH),
      }),
    )

  /**
   * Commons finds a picture only when its page has every word asked for, so a question in plain words often
   * finds nothing. Wikipedia's search is forgiving: the picture at the top of the best article it finds comes
   * next, then what Commons has under that article's title, then the other articles' pictures. Only articles
   * about the thing asked for count. Most searches are one request and none is more than three, because
   * Wikimedia allows only a few a minute.
   */
  async function find(query: string, count: number): Promise<Candidate[]> {
    const direct = await searchCommons(query)
    if (direct.length >= count) return direct.slice(0, count)
    const articles = (await searchArticles(query)).filter((article) => fits(article.title, query))
    const best = articles[0]
    const lead = best?.lead ? [best.lead] : []
    const others = articles.slice(1).flatMap((article) => article.lead ?? [])
    const enough = direct.length + lead.length >= count
    const same = best?.title.toLowerCase() === query.toLowerCase()
    const wider = !best || enough || same ? [] : await searchCommons(best.title)
    return unique([...direct, ...lead, ...wider, ...others]).slice(0, count)
  }

  async function saved(name: string) {
    const files = Object.values(TYPES).map((extension) => path.join(options.folder, `${name}.${extension}`))
    const there = await Promise.all(files.map((file) => Bun.file(file).exists()))
    return files.find((_, index) => there[index])
  }

  /** Fetches one picture into the folder. Nothing comes back when it is not a picture or not from Wikimedia. */
  async function keep(candidate: Candidate): Promise<FoundPicture | undefined> {
    const address = pictureAddress(candidate.address)
    if (!address) return undefined
    const { address: _, ...picture } = candidate
    const name = createHash("sha256").update(address).digest("hex").slice(0, 24)
    const before = await saved(name)
    if (before) return { ...picture, file: before }
    const response = await fetcher(address, {
      headers: { "user-agent": agent },
      signal: AbortSignal.timeout(20_000),
    }).catch(() => undefined)
    if (response?.status === 429) state.limited = true
    if (!response?.ok) return undefined
    // A redirect that leaves Wikimedia is not followed any further.
    if (response.url && !pictureAddress(response.url)) return undefined
    const extension = TYPES[(response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase()]
    if (!extension) return undefined
    const bytes = await response.arrayBuffer().catch(() => undefined)
    if (!bytes || bytes.byteLength === 0 || bytes.byteLength > LARGEST) return undefined
    const file = path.join(options.folder, `${name}.${extension}`)
    await Bun.write(file, bytes)
    return { ...picture, file }
  }

  /** Fetches the picture a web page names into the folder. */
  async function keepPage(page: PagePicture): Promise<FoundPicture | undefined> {
    const name = createHash("sha256").update(page.address).digest("hex").slice(0, 24)
    const picture = { title: page.title, about: page.about, credit: `From ${page.site}`, source: page.source }
    const before = await saved(name)
    if (before) {
      const size = pictureSize(new Uint8Array(await Bun.file(before).arrayBuffer()))
      return { ...picture, width: size?.width ?? 0, height: size?.height ?? 0, file: before }
    }
    const fetched = await options.pages?.fetchPicture(page.address)
    if (!fetched) return undefined
    const file = path.join(options.folder, `${name}.${fetched.extension}`)
    await Bun.write(file, fetched.bytes)
    return { ...picture, width: fetched.width, height: fetched.height, file }
  }

  const fetchPick = (pick: Pick) => ("page" in pick ? keepPage(pick.page) : keep(pick.library))

  /** Fetches down the list, three at a time, until `count` pictures are kept: a site may refuse its picture. */
  async function gather(picks: readonly Pick[], count: number, kept: readonly FoundPicture[] = []) {
    if (kept.length >= count || picks.length === 0) return kept.slice(0, count)
    const batch = await Promise.all(picks.slice(0, AT_ONCE).map(fetchPick))
    return gather(picks.slice(AT_ONCE), count, [...kept, ...batch.flatMap((picture) => picture ?? [])])
  }

  /** Keeps the folder from growing without end: beyond `KEPT` pictures the oldest are removed. */
  async function tidy() {
    const names = await readdir(options.folder).catch(() => [])
    if (names.length <= KEPT) return
    const files = await Promise.all(
      names.map(async (name) => {
        const file = path.join(options.folder, name)
        return {
          file,
          time: await stat(file).then(
            (info) => info.mtimeMs,
            () => 0,
          ),
        }
      }),
    )
    await Promise.all(
      files
        .toSorted((a, b) => a.time - b.time)
        .slice(0, files.length - KEPT)
        .map((item) => rm(item.file, { force: true })),
    )
  }

  const tool: HubTool = {
    name: "image_search",
    description:
      "Find real pictures on the web and show them to the user: a product, a place, a person, an animal, an object. They come from shops, makers, news sites and Wikimedia. Use it whenever the user wants to see what a real thing looks like. Give two or three key words, not a sentence.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: 'Two or three key words naming the thing, for example "MagSafe 3 connector" or "red panda".',
        },
        count: { type: "integer", minimum: 1, maximum: MOST, description: "How many pictures. Default 4." },
      },
      required: ["query"],
    },
    async run(args) {
      const asked = typeof args.query === "string" ? args.query.replace(/\s+/g, " ").trim().slice(0, 120) : ""
      if (!asked) return { text: "Give two or three key words in query.", failed: true }
      const query = asked.replace(FILLER, " ").replace(/\s+/g, " ").trim() || asked
      if (options.web() === "off")
        return {
          text: "Looking things up on the web is switched off in Bunker's settings, so no pictures can be fetched. Tell the user that.",
          failed: true,
        }
      const wanted = typeof args.count === "number" ? Math.round(args.count) : Number.parseInt(String(args.count), 10)
      const count = Number.isFinite(wanted) ? Math.min(Math.max(wanted, 1), MOST) : options.pages ? 4 : 3
      state.limited = false
      const slowDown = {
        text: "Wikimedia, where the pictures come from, asked Bunker to slow down. Tell the user to ask again in a minute.",
        failed: true,
      }
      // A few more than asked for when they will be looked at, since some are then left out.
      const enough = options.look ? Math.min(count + SPARE, MOST + SPARE) : count
      const [library, pages] = await Promise.all([
        find(query, enough),
        options.pages?.find(query, enough).catch(() => []) ?? [],
      ])
      const picks: Pick[] = mixed(
        pages.map((page) => ({ page })),
        library.map((candidate) => ({ library: candidate })),
      )
      if (picks.length === 0 && state.limited) return slowDown
      if (picks.length === 0)
        return {
          text: `No pictures were found for "${query}". Try once more with fewer or other key words.`,
          failed: true,
        }
      await mkdir(options.folder, { recursive: true })
      const fetched = await gather(picks, enough)
      if (fetched.length === 0 && state.limited) return slowDown
      if (fetched.length === 0)
        return {
          text: "Pictures were found, but none could be fetched. Tell the user to try again later.",
          failed: true,
        }
      await tidy()
      const seen = await options.look?.(
        query,
        fetched.map((picture) => picture.file),
      )
      if (!seen) return formatFound(query, fetched.slice(0, count))
      const chosen = choose(fetched, seen, count)
      return formatFound(
        query,
        chosen.shown.map((item) => ({ ...item.picture, seen: item.seen?.shows })),
        chosen.doubt,
      )
    },
  }

  return { tool, find, keepPage }
}
