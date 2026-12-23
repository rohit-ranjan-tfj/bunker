// Where the browser may go.
//
// Every request the browser makes is checked here before it leaves the machine. The rules that never depend on
// the mode come first: nothing while offline, no local files or browser-internal pages, and no localhost, loopback
// or private network address (so an agent cannot reach the Bunker server or devices at home) unless the allow list
// names it. Only then does the mode decide about public sites.

import type { Policy } from "./types"

/** `page`: the address a tab is going to. `frame`: a document inside a page. `resource`: anything a page loads. */
export type RequestKind = "page" | "frame" | "resource"

export type Verdict =
  | { readonly action: "allow" }
  /** A new site in `ask` mode: the user decides, once per site per session. */
  | { readonly action: "ask"; readonly site: string }
  | { readonly action: "refuse"; readonly reason: string }

const WEB = ["http:", "https:", "ws:", "wss:"]
/** Schemes a page may load from without touching the network. */
const INLINE = ["data:", "blob:"]
const PRIVATE_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home", ".home.arpa"]

export function check(input: { url: string; kind: RequestKind; policy: Policy; offline: boolean }): Verdict {
  if (input.url === "about:blank" || input.url === "about:srcdoc") return { action: "allow" }
  if (input.offline) return { action: "refuse", reason: "Bunker is offline, so the browser may not load anything" }
  if (!URL.canParse(input.url)) return { action: "refuse", reason: "this is not a valid address" }
  const url = new URL(input.url)
  if (input.kind === "resource" && INLINE.includes(url.protocol)) return { action: "allow" }
  const listed = input.policy.allow.some((pattern) => matches(url, pattern))
  if (!WEB.includes(url.protocol)) {
    if (input.policy.allow.includes(url.protocol)) return { action: "allow" }
    return { action: "refuse", reason: `${url.protocol} addresses are not allowed` }
  }
  if (input.policy.block.some((pattern) => matches(url, pattern)))
    return { action: "refuse", reason: `${url.host} is on the block list` }
  if (isPrivateHost(url.hostname) && !listed)
    return { action: "refuse", reason: `${url.host} is a local or private network address` }
  // What a page loads follows the page: holding every image and script to the list would break most sites.
  if (listed || input.kind === "resource" || input.policy.mode === "open") return { action: "allow" }
  if (input.policy.mode === "allow-listed") return { action: "refuse", reason: `${url.host} is not on the allow list` }
  if (input.kind === "frame") return { action: "allow" }
  return { action: "ask", site: siteOf(url) }
}

/** The unit the user approves in `ask` mode: the host without "www.", with its port when it is not the default. */
export function siteOf(url: URL) {
  return url.host.replace(/^www\./, "")
}

/** True when `pattern` covers the address: a host pattern, with an optional port, or a bare scheme such as "file:". */
export function matches(url: URL, pattern: string) {
  const cleaned = pattern
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    .replace(/\/.*$/, "")
  if (!cleaned) return false
  // An IPv6 host needs brackets to carry a port, so "::1" on its own is all host.
  const port = cleaned.match(/^(?:\[[^\]]*\]|[^:]*):(\d+)$/)?.[1]
  if (port && port !== (url.port || (url.protocol === "https:" || url.protocol === "wss:" ? "443" : "80"))) return false
  const host = bare(port ? cleaned.slice(0, -port.length - 1) : cleaned)
  const hostname = bare(url.hostname)
  // "*.example.org" covers example.org too: people who list it mean the whole site.
  if (host.startsWith("*.") && hostname === host.slice(2)) return true
  return new RegExp(`^${host.split("*").map(escape).join(".*")}$`).test(hostname)
}

/** Localhost, loopback, link-local, private ranges, and names that only resolve inside a home or office network. */
export function isPrivateHost(hostname: string) {
  const host = bare(hostname.toLowerCase()).replace(/\.$/, "")
  if (host.includes(":")) return isPrivateV6(host)
  const parts = host.split(".")
  if (parts.length === 4 && parts.every((part) => /^\d+$/.test(part))) return isPrivateV4(parts.map(Number))
  // A name without a dot ("localhost", "nas", "router") never names a public site.
  return parts.length === 1 || PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix))
}

function isPrivateV4(octets: number[]) {
  const [a, b] = octets
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  )
}

function isPrivateV6(host: string) {
  if (host === "::" || host === "::1") return true
  // An IPv4 address carried inside IPv6 ("::ffff:7f00:1") points wherever the IPv4 address points.
  const mapped = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
  if (mapped) {
    const high = parseInt(mapped[1], 16)
    const low = parseInt(mapped[2], 16)
    return isPrivateV4([high >> 8, high & 255, low >> 8, low & 255])
  }
  // fc00::/7 is the private range, fe80::/10 link-local.
  return /^f[cd]/.test(host) || /^fe[89ab]/.test(host)
}

/** URL hostnames wrap IPv6 addresses in brackets. */
const bare = (host: string) => host.replace(/^\[|\]$/g, "")

const escape = (text: string) => text.replace(/[.+?^${}()|[\]\\]/g, "\\$&")
