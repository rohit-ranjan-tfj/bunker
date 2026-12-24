// Pictures from the wider web, for "show me what it looks like". No search service gives a program pictures
// without an account, so this does what a chat app does when it previews a link: it runs an ordinary web search,
// opens the pages it finds, and takes the picture each page names as its own (its Open Graph image). Shops,
// makers, news sites and blogs all name one.
//
// The model never chooses an address here: every page comes from the search results, and every address is
// checked to be a public HTTPS one before it is opened, so a result cannot point Bunker at this Mac or the home
// network. Bunker says who it is to the pages it opens, and sends them nothing else: no cookies, no search words,
// no word of where the link was found. It keeps to each site's robots file, and a site that turns programs away
// is skipped, never worked around, which is why the largest shops often give nothing and the search engines'
// own picture pages never do.

import { text } from "@opencode/core/plugin/websearch/duckduckgo"
import { createWebOpener, ownerOf, publicAddress, type Fetcher, type WebOpener } from "./web-open"

export { previewName, privateIp, publicAddress, robotsAllow, siteOf } from "./web-open"

/** A picture a page names as its own, before it is fetched. */
export type PagePicture = {
  readonly title: string
  readonly about?: string
  /** The site it is on, as a reader would name it. */
  readonly site: string
  /** The page. */
  readonly source: string
  /** The picture. */
  readonly address: string
}

/** A fetched picture, ready to be written to a file. */
export type FetchedPicture = {
  readonly bytes: Uint8Array
  /** The file ending for its kind: jpg, png, webp or gif. */
  readonly extension: string
  readonly width: number
  readonly height: number
}

export type WebPictures = {
  /** Up to `count` pictures for the query: one a site, in the order the search ranked their pages. */
  find(query: string, count: number): Promise<PagePicture[]>
  /** Fetches a picture a page named, or nothing when it is not one worth showing. */
  fetchPicture(address: string): Promise<FetchedPicture | undefined>
}

/** How much of a page is read to find its picture: the head of the document is enough. */
const PAGE_BYTES = 300_000
/** How many pages one search opens at most. */
const PAGES = 8
/** How long one search spends opening pages. A site that keeps a program waiting is left behind. */
const PATIENCE = 6000
/** The largest picture kept. A page's own picture is usually a tenth of this. */
const LARGEST = 5 * 1024 * 1024
const TYPES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
}
/** Sites the picture library already covers. */
const LIBRARY = /(^|\.)(wikipedia|wikimedia)\.org$/
/** Names sites give the picture they use when a page has none of its own. */
const STAND_IN =
  /(logo|sprite|favicon|placeholder|blank|spacer|default[-_]?(share|og|social|image|thumb)|(share|og|social)[-_]?default|social[-_]?(share|card))/i

const attribute = (tag: string, name: string) => {
  const found = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(tag)
  return found ? (found[1] ?? found[2] ?? "") : undefined
}

const cut = (value: string, most: number) => (value.length > most ? `${value.slice(0, most - 1).trimEnd()}…` : value)

/**
 * The picture a page names as its own, with the page's title, or nothing when it names none worth showing.
 * `named` is what the search called the page, used when the page gives no title or only its site's name.
 */
export function leadPicture(html: string, page: string, named?: string): PagePicture | undefined {
  const metas = Array.from(html.matchAll(/<meta\b[^>]*>/gi), (match) => match[0])
  const meta = (...names: string[]) =>
    names
      .flatMap((name) =>
        metas.flatMap((tag) => {
          const key = attribute(tag, "property") ?? attribute(tag, "name") ?? attribute(tag, "itemprop")
          const value = key?.toLowerCase() === name ? text(attribute(tag, "content") ?? "") : ""
          return value ? [value] : []
        }),
      )
      .at(0)
  const shown = meta("og:image:secure_url", "og:image:url", "og:image", "twitter:image", "twitter:image:src")
  if (!shown || !URL.canParse(shown, page)) return undefined
  const picture = publicAddress(new URL(shown, page).toString())
  if (!picture || /\.svg$/i.test(picture.pathname) || STAND_IN.test(picture.pathname)) return undefined
  const site = new URL(page).hostname.replace(/^www\./, "")
  const own = meta("og:title", "twitter:title") ?? text(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "")
  const title = own && own.toLowerCase().replace(/^www\./, "") !== site ? own : named || own
  const about = meta("og:description", "description", "twitter:description")
  return {
    title: cut(title || site, 90),
    about: about ? cut(about, 160) : undefined,
    site,
    source: page,
    address: picture.toString(),
  }
}

/** Width and height of a JPEG, PNG, GIF or WebP, read from its first bytes. Nothing when it is none of those. */
export function pictureSize(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const ascii = (at: number, length: number) => String.fromCharCode(...bytes.subarray(at, at + length))
  if (bytes.length >= 24 && view.getUint32(0) === 0x89504e47)
    return { width: view.getUint32(16), height: view.getUint32(20) }
  if (bytes.length >= 10 && ascii(0, 3) === "GIF")
    return { width: view.getUint16(6, true), height: view.getUint16(8, true) }
  if (bytes.length >= 30 && ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") {
    const kind = ascii(12, 4)
    if (kind === "VP8X")
      return {
        width: 1 + (view.getUint16(24, true) | (bytes[26] << 16)),
        height: 1 + (view.getUint16(27, true) | (bytes[29] << 16)),
      }
    if (kind === "VP8 ") return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff }
    if (kind === "VP8L")
      return {
        width: 1 + (((bytes[22] & 0x3f) << 8) | bytes[21]),
        height: 1 + (((bytes[24] & 0x0f) << 10) | (bytes[23] << 2) | ((bytes[22] & 0xc0) >> 6)),
      }
    return undefined
  }
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined
  // A JPEG is a run of segments; the one that starts a frame holds the size.
  const state = { at: 2 }
  while (state.at + 9 < bytes.length) {
    if (bytes[state.at] !== 0xff) return undefined
    const marker = bytes[state.at + 1]
    if (marker === 0xff) {
      state.at += 1
      continue
    }
    const frame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (frame) return { width: view.getUint16(state.at + 7), height: view.getUint16(state.at + 5) }
    state.at += 2 + view.getUint16(state.at + 2)
  }
  return undefined
}

/** A picture worth showing in a conversation: not an icon, and not a strip of a banner. */
export function worthShowing(size: { width: number; height: number } | undefined) {
  if (!size) return true
  return size.width >= 300 && size.height >= 200 && size.width <= size.height * 4 && size.height <= size.width * 3
}

export function createWebPictures(options: {
  fetch?: Fetcher
  /** The addresses a name leads to. Replaced in tests. */
  resolve?: (host: string) => Promise<readonly string[]>
  /** The opener to share with other readers of the web, so each site's rules are read once. */
  opener?: WebOpener
}): WebPictures {
  const { open, bytesOf, allowed, search } = options.opener ?? createWebOpener(options)

  /** The start of a page, up to the end of its head. */
  async function headOf(response: Response) {
    const reader = response.body?.getReader()
    if (!reader) return ""
    const decoder = new TextDecoder()
    const state = { html: "", done: false }
    while (!state.done && state.html.length < PAGE_BYTES && !/<\/head>/i.test(state.html)) {
      const part = await reader.read().catch(() => undefined)
      if (!part || part.done) state.done = true
      if (part?.value) state.html += decoder.decode(part.value, { stream: true })
    }
    await reader.cancel().catch(() => undefined)
    return state.html
  }

  async function pictureOf(found: { url: string; title?: string }, until: number) {
    const page = found.url
    const response = await open(page, "text/html", until, allowed(until))
    if (!response) return undefined
    if (!(response.headers.get("content-type") ?? "").toLowerCase().includes("html")) {
      await response.body?.cancel().catch(() => undefined)
      return undefined
    }
    return leadPicture(await headOf(response), page, found.title)
  }

  /** One search and the pictures of the pages it finds, leaving out sites already asked (`opened`). */
  async function round(query: string, opened: Set<string>) {
    const results = await search(query)
    if (!results) return undefined
    const until = Date.now() + PATIENCE
    const pages = results
      .filter((result) => {
        const url = publicAddress(result.url)
        return url && !LIBRARY.test(url.hostname) && !opened.has(ownerOf(url.hostname))
      })
      .filter((result, index, list) => {
        const owner = ownerOf(new URL(result.url).hostname)
        return list.findIndex((other) => ownerOf(new URL(other.url).hostname) === owner) === index
      })
      .slice(0, PAGES)
    pages.forEach((page) => opened.add(ownerOf(new URL(page.url).hostname)))
    // All at once: they are different sites, and one that keeps a program waiting must not hold up the rest.
    return (await Promise.all(pages.map((page) => pictureOf(page, until)))).flatMap((picture) => picture ?? [])
  }

  async function find(query: string, count: number): Promise<PagePicture[]> {
    const opened = new Set<string>()
    const first = await round(query, opened)
    // Shops turn programs away much of the time. Pages that review a thing rarely do, and they show it.
    const short = first !== undefined && first.length < Math.min(count, 2)
    const second = short ? await round(`${query} review`, opened) : undefined
    const found = [...(first ?? []), ...(second ?? [])]
    return found
      .filter((item, index) => found.findIndex((other) => other.address === item.address) === index)
      .slice(0, count)
  }

  /**
   * Fetches a picture a page named. Nothing comes back when it is not a picture the app can show, is too large,
   * or is an icon or a strip of a banner.
   */
  async function fetchPicture(address: string): Promise<FetchedPicture | undefined> {
    const response = await open(address, "image/webp,image/png,image/jpeg,image/gif", Date.now() + PATIENCE)
    if (!response) return undefined
    const extension = TYPES[(response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase()]
    if (!extension || Number(response.headers.get("content-length") ?? 0) > LARGEST) {
      await response.body?.cancel().catch(() => undefined)
      return undefined
    }
    const bytes = await bytesOf(response, LARGEST)
    if (!bytes || bytes.byteLength === 0) return undefined
    const size = pictureSize(bytes)
    if (!worthShowing(size)) return undefined
    return { bytes, extension, width: size?.width ?? 0, height: size?.height ?? 0 }
  }

  return { find, fetchPicture }
}
