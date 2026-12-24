export * as WebSearchDuckDuckGo from "./duckduckgo.js"

// Bunker: a web search provider that needs no account and no key. It reads DuckDuckGo's plain HTML results
// page, the one made for browsers without JavaScript, and sends nothing but the query.

import { define } from "@opencode/plugin/effect/plugin"
import type { WebSearch } from "@opencode/schema/websearch"
import { Effect, Scope } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { WebSearchMcp } from "./mcp.js"

export const id = "duckduckgo"
export const endpoint = "https://html.duckduckgo.com/html/"
export const MAX_RESULTS = 8

/** A plain browser name: the page is served to browsers, and the request should not identify the user's setup. */
export const browserName =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15"

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " }

const codePoint = (value: number) =>
  Number.isFinite(value) && value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : ""

/** Text of an HTML fragment: tags removed, entities decoded, whitespace collapsed. */
export const text = (html: string) =>
  html
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
      if (name.startsWith("#x") || name.startsWith("#X")) return codePoint(Number.parseInt(name.slice(2), 16))
      if (name.startsWith("#")) return codePoint(Number.parseInt(name.slice(1), 10))
      return ENTITIES[name.toLowerCase()] ?? whole
    })
    .replace(/\s+/g, " ")
    .trim()

const attribute = (tag: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`, "i").exec(tag)?.[1]

/** The page a result link leads to. Links may be direct or go through DuckDuckGo's redirect with the target in `uddg`. */
export const target = (href: string) => {
  const absolute = text(href).replace(/^\/\//, "https://")
  if (!URL.canParse(absolute)) return undefined
  const url = new URL(absolute)
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined
  if (!url.hostname.endsWith("duckduckgo.com")) return url.toString()
  // Anything else on DuckDuckGo itself is an advertisement or a link back into the site.
  const forwarded = url.pathname === "/l/" ? url.searchParams.get("uddg") : undefined
  if (!forwarded || !URL.canParse(forwarded)) return undefined
  return new URL(forwarded).toString()
}

/** The results on one page, in the order shown, without advertisements and without repeats. */
export const parse = (html: string): WebSearch.Result[] => {
  const links = Array.from(html.matchAll(/<a\b[^>]*\bclass="[^"]*\bresult__a\b[^"]*"[^>]*>([\s\S]*?)<\/a>/gi))
  const seen = new Set<string>()
  return links
    .flatMap((link, index) => {
      const url = target(attribute(link[0].slice(0, link[0].indexOf(">") + 1), "href") ?? "")
      if (!url || seen.has(url)) return []
      seen.add(url)
      const start = (link.index ?? 0) + link[0].length
      const end = links[index + 1]?.index ?? html.length
      const snippet = /<a\b[^>]*\bclass="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(
        html.slice(start, end),
      )
      const content = snippet ? text(snippet[1]) : ""
      const title = text(link[1])
      return [{ url, ...(title ? { title } : {}), ...(content ? { content } : {}), time: {} }]
    })
    .slice(0, MAX_RESULTS)
}

/** True when the page is a request to prove the visitor is human instead of results. */
export const challenged = (html: string) => /anomaly-modal|class="[^"]*\bchallenge-form\b/i.test(html)

export const Plugin = define<HttpClient.HttpClient | Scope.Scope>({
  id: "opencode.websearch.duckduckgo",
  effect: Effect.fn("WebSearch.duckduckgo")(function* (ctx) {
    const http = yield* HttpClient.HttpClient
    yield* ctx.websearch.transform((editor) => {
      editor.add({
        id,
        name: "DuckDuckGo",
        execute: (input) =>
          Effect.gen(function* () {
            const request = HttpClientRequest.get(endpoint).pipe(
              HttpClientRequest.setUrlParam("q", input.query),
              HttpClientRequest.accept("text/html"),
              HttpClientRequest.setHeaders({ "User-Agent": browserName, "Accept-Language": "en" }),
            )
            const html = yield* HttpClient.withScope(HttpClient.filterStatusOk(http))
              .execute(request)
              .pipe(
                Effect.flatMap((response) => WebSearchMcp.readBody(response, "DuckDuckGo web search")),
                Effect.map((body) => body.toString("utf8")),
                WebSearchMcp.withTimeout("DuckDuckGo web search"),
              )
            const results = parse(html)
            if (results.length === 0 && challenged(html))
              return yield* Effect.fail(
                new Error("DuckDuckGo asked for a human check instead of answering. Try again in a minute."),
              )
            return results
          }),
      })
    })
  }),
})
