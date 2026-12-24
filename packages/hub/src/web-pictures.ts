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

import { lookup } from "node:dns/promises"
import { browserName, challenged, endpoint, parse, text } from "@opencode/core/plugin/websearch/duckduckgo"

type Fetcher = (address: string, init?: RequestInit) => Promise<Response>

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
/** How much of a robots file is read. */
const ROBOTS_BYTES = 500_000
/** How many pages one search opens at most. */
const PAGES = 8
/** How long one search spends opening pages. A site that keeps a program waiting is left behind. */
const PATIENCE = 6000
/** How many redirects are followed, each one checked like the first address. */
const HOPS = 4
/** The largest picture kept. A page's own picture is usually a tenth of this. */
const LARGEST = 5 * 1024 * 1024
const TYPES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
}
/** Endings that are shared by many owners, so the name before them is what tells sites apart. */
const SHARED = /^(co|com|org|net|ac|gov|edu)\.[a-z]{2}$/
/** Sites the picture library already covers. */
const LIBRARY = /(^|\.)(wikipedia|wikimedia)\.org$/
/** Names sites give the picture they use when a page has none of its own. */
const STAND_IN =
  /(logo|sprite|favicon|placeholder|blank|spacer|default[-_]?(share|og|social|image|thumb)|(share|og|social)[-_]?default|social[-_]?(share|card))/i
const CLOSED = /\.(local|localhost|internal|intranet|lan|home|corp|arpa|test|invalid|example)$/

/** The name a site goes by: `www.shop.example.co.uk` and `example.co.uk` are one site. */
export function siteOf(host: string) {
  const labels = host.toLowerCase().split(".")
  return labels.slice(SHARED.test(labels.slice(-2).join(".")) ? -3 : -2).join(".")
}

/** The owner's name alone, so one shop's sites in six countries count as one: `amazon.in` and `amazon.com`. */
const ownerOf = (host: string) => siteOf(host).split(".")[0]

type Rule = { readonly allow: boolean; readonly path: string }

/**
 * What a site's robots file says about opening a path. The rules written for Bunker by name apply if there are
 * any, otherwise the rules for every program. The longest rule that fits decides, and nothing fitting means yes.
 */
export function robotsAllow(robots: string, path: string) {
  const fields = robots.split(/\r?\n/).flatMap((line) => {
    const match = /^\s*(user-agent|allow|disallow)\s*:\s*([^#]*)/i.exec(line)
    return match ? [{ key: match[1].toLowerCase(), value: match[2].trim() }] : []
  })
  const groups = fields.reduce<{ agents: string[]; rules: Rule[] }[]>((list, field, index) => {
    const last = list.at(-1)
    if (field.key !== "user-agent") {
      last?.rules.push({ allow: field.key === "allow", path: field.value })
      return list
    }
    // Several names in a row share the rules that follow them.
    if (!last || fields[index - 1]?.key !== "user-agent")
      return [...list, { agents: [field.value.toLowerCase()], rules: [] }]
    last.agents.push(field.value.toLowerCase())
    return list
  }, [])
  const named = groups.filter((group) => group.agents.includes("bunker"))
  const fitting = (named.length > 0 ? named : groups.filter((group) => group.agents.includes("*")))
    .flatMap((group) => group.rules)
    .filter((rule) => {
      if (!rule.path) return false
      const ends = rule.path.endsWith("$")
      const parts = (ends ? rule.path.slice(0, -1) : rule.path)
        .split("*")
        .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      return new RegExp(`^${parts.join(".*")}${ends ? "$" : ""}`).test(path)
    })
    .toSorted((a, b) => b.path.length - a.path.length || Number(b.allow) - Number(a.allow))
  return fitting[0]?.allow ?? true
}

/** What Bunker calls itself to the pages it opens. */
export const previewName = "Bunker/1.0 (personal assistant; opens one page to show its picture)"

/** The address as a URL when it is a plain public HTTPS one: a name, no port, no sign-in, nothing local. */
export function publicAddress(address: string) {
  if (!URL.canParse(address)) return undefined
  const url = new URL(address)
  const host = url.hostname.toLowerCase()
  if (url.protocol !== "https:" || url.username || url.password || url.port) return undefined
  if (!host.includes(".") || host.startsWith("[") || /^[\d.]+$/.test(host) || CLOSED.test(host)) return undefined
  return url
}

/** True for an address on this machine, a home or office network, or one that is not a single machine at all. */
export function privateIp(ip: string): boolean {
  const low = ip.toLowerCase()
  if (low.includes(":")) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(low)
    if (mapped) return privateIp(mapped[1])
    return low === "::" || low === "::1" || /^f[cd]/.test(low) || /^fe[89ab]/.test(low) || low.startsWith("::ffff:")
  }
  const parts = low.split(".").map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true
  const [a, b] = parts
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  )
}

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
}): WebPictures {
  const fetcher: Fetcher = options.fetch ?? ((address, init) => fetch(address, init))
  const resolve =
    options.resolve ??
    ((host: string) => lookup(host, { all: true }).then((found) => found.map((item) => item.address)))

  /**
   * True when the name leads only to machines on the public internet. The request looks the name up again
   * itself; a name that changed in between would still have to show a certificate for that name, which a
   * machine on a home network cannot, and only HTTPS is spoken.
   */
  const reachable = (host: string) =>
    resolve(host).then(
      (found) => found.length > 0 && !found.some(privateIp),
      () => false,
    )

  /**
   * Opens a public address and follows its redirects by hand, checking each one like the first: a page may
   * not send Bunker on to this Mac or the home network, nor to a page its site forbids to programs (`may`).
   */
  async function answerOf(
    address: string,
    accept: string,
    until: number,
    may?: (url: URL) => Promise<boolean>,
    hops = HOPS,
  ): Promise<Response | undefined> {
    const url = publicAddress(address)
    const left = until - Date.now()
    if (!url || left <= 0 || !(await reachable(url.hostname))) return undefined
    if (may && !(await may(url))) return undefined
    const response = await fetcher(url.toString(), {
      headers: { "user-agent": previewName, accept },
      redirect: "manual",
      signal: AbortSignal.timeout(left),
    }).catch(() => undefined)
    if (!response) return undefined
    const onward = response.status >= 300 && response.status < 400 ? response.headers.get("location") : undefined
    if (!onward) return response
    await response.body?.cancel().catch(() => undefined)
    if (hops === 0 || !URL.canParse(onward, url)) return undefined
    return answerOf(new URL(onward, url).toString(), accept, until, may, hops - 1)
  }

  /** The same, and nothing when the site answers with a refusal or an error. */
  async function open(address: string, accept: string, until: number, may?: (url: URL) => Promise<boolean>) {
    const response = await answerOf(address, accept, until, may)
    if (response?.ok) return response
    await response?.body?.cancel().catch(() => undefined)
    return undefined
  }

  /** The body of an answer, or nothing when it is longer than `most` bytes. */
  async function bytesOf(response: Response, most: number) {
    const reader = response.body?.getReader()
    if (!reader) return undefined
    const state = { parts: [] as Uint8Array[], size: 0, done: false }
    while (!state.done && state.size <= most) {
      const part = await reader.read().catch(() => undefined)
      if (!part || part.done) state.done = true
      if (part?.value) {
        state.parts.push(part.value)
        state.size += part.value.byteLength
      }
    }
    await reader.cancel().catch(() => undefined)
    return state.size > most ? undefined : Buffer.concat(state.parts)
  }

  /** Each site's robots file, read once a day. */
  const robots = new Map<string, { at: number; rules: Promise<string | undefined> }>()

  /**
   * A site's rules for programs: its robots file, empty when it has none. Nothing comes back when the site
   * cannot say, and then none of its pages are opened.
   */
  function rulesOf(host: string, until: number) {
    const known = robots.get(host)
    if (known && Date.now() - known.at < 24 * 60 * 60 * 1000) return known.rules
    const rules = answerOf(`https://${host}/robots.txt`, "text/plain", until).then(async (response) => {
      // A site that did not answer in time is asked again at the next search.
      if (!response) robots.delete(host)
      if (!response || response.status >= 500) return undefined
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined)
        return ""
      }
      const bytes = await bytesOf(response, ROBOTS_BYTES)
      return bytes ? new TextDecoder().decode(bytes) : ""
    })
    if (robots.size > 500) robots.clear()
    robots.set(host, { at: Date.now(), rules })
    return rules
  }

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
    const allowed = async (url: URL) => {
      const rules = await rulesOf(url.hostname, until)
      return rules !== undefined && robotsAllow(rules, url.pathname + url.search)
    }
    const response = await open(page, "text/html", until, allowed)
    if (!response) return undefined
    if (!(response.headers.get("content-type") ?? "").toLowerCase().includes("html")) {
      await response.body?.cancel().catch(() => undefined)
      return undefined
    }
    return leadPicture(await headOf(response), page, found.title)
  }

  /** The pages an ordinary web search finds, best first. Nothing when it fails or asks for a human instead. */
  async function search(query: string) {
    // `kp=1` asks for the strict family filter: these pictures appear without anyone choosing them one by one.
    const html = await fetcher(`${endpoint}?${new URLSearchParams({ q: query, kp: "1" })}`, {
      headers: { "user-agent": browserName, accept: "text/html", "accept-language": "en" },
      signal: AbortSignal.timeout(12_000),
    })
      .then((response) => (response.ok ? response.text() : undefined))
      .catch(() => undefined)
    return html === undefined || challenged(html) ? undefined : parse(html)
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
