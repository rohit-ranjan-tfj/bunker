// Opening pages on the wider web, for the parts of the hub that read them: the picture search and web research.
//
// The model never chooses an address here: every page comes from search results, and every address is checked to
// be a public HTTPS one before it is opened, so a result cannot point Bunker at this Mac or the home network.
// Bunker says who it is to the pages it opens, and sends them nothing else: no cookies, no search words, no word
// of where the link was found. It keeps to each site's robots file, and a site that turns programs away is
// skipped, never worked around.

import { lookup } from "node:dns/promises"
import { browserName, challenged, endpoint, parse } from "@opencode/core/plugin/websearch/duckduckgo"

export type Fetcher = (address: string, init?: RequestInit) => Promise<Response>

/** How much of a robots file is read. */
const ROBOTS_BYTES = 500_000
/** How many redirects are followed, each one checked like the first address. */
const HOPS = 4
/** Endings that are shared by many owners, so the name before them is what tells sites apart. */
const SHARED = /^(co|com|org|net|ac|gov|edu)\.[a-z]{2}$/
const CLOSED = /\.(local|localhost|internal|intranet|lan|home|corp|arpa|test|invalid|example)$/

/** The name a site goes by: `www.shop.example.co.uk` and `example.co.uk` are one site. */
export function siteOf(host: string) {
  const labels = host.toLowerCase().split(".")
  return labels.slice(SHARED.test(labels.slice(-2).join(".")) ? -3 : -2).join(".")
}

/** The owner's name alone, so one shop's sites in six countries count as one: `amazon.in` and `amazon.com`. */
export const ownerOf = (host: string) => siteOf(host).split(".")[0]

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
export const previewName = "Bunker/1.0 (personal assistant on one computer; opens a page its owner asked about)"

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

export type WebOpener = ReturnType<typeof createWebOpener>

export function createWebOpener(options: {
  fetch?: Fetcher
  /** The addresses a name leads to. Replaced in tests. */
  resolve?: (host: string) => Promise<readonly string[]>
}) {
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

  /** Whether a site's rules for programs let this page be opened. No when the site cannot say. */
  const allowed = (until: number) => async (url: URL) => {
    const rules = await rulesOf(url.hostname, until)
    return rules !== undefined && robotsAllow(rules, url.pathname + url.search)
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

  return { open, bytesOf, allowed, search }
}
