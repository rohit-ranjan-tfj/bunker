// Reading a web page: what a person would read on it, as plain text. Research hands this text to a model, so
// menus, scripts, forms and footers are left out and what remains is paragraphs.
//
// This is not a browser. A page that builds itself with JavaScript has no text here and is left out, which is
// the honest outcome: Bunker reads what the site sends, and does nothing to get around a site that sends none.

import { text as plainText } from "@opencode/core/plugin/websearch/duckduckgo"
import { leadPicture, type PagePicture } from "./web-pictures"
import type { WebOpener } from "./web-open"

export type ReadPage = {
  /** The address the page was read from, after any redirects. */
  readonly url: string
  readonly title: string
  /** What the page says, a paragraph to a line. */
  readonly text: string
  /** The picture the page names as its own, when it names one. */
  readonly picture?: PagePicture
}

/** The most of a page that is fetched. A long article is a tenth of this. */
const PAGE_BYTES = 2_000_000
/** The most text kept from one page: about five thousand words. */
const MOST = 30_000
/** A page with less text than this is a sign-in wall, a robot check or an empty shell. */
const LEAST = 400

/** Parts of a page that are not what it says: code, chrome and controls. */
const NOT_TEXT =
  /<(script|style|noscript|svg|template|iframe|nav|header|footer|aside|form|button|select|figure|dialog)\b[\s\S]*?<\/\1\s*>/gi
/** Where one block of text ends and the next begins. */
const BREAK = /<\/(p|div|section|article|li|h[1-6]|tr|blockquote|pre|ul|ol|table|dd|dt|figcaption)\s*>|<br\s*\/?>/gi

/** Marks that articles are full of and the shared reader of search results does not know. */
const MARKS: Record<string, string> = {
  mdash: "—",
  ndash: "–",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  deg: "°",
  times: "×",
  euro: "€",
  pound: "£",
  copy: "©",
  middot: "·",
  bull: "•",
}

/** One stretch of markup as the words a reader sees. */
const words = (html: string) =>
  plainText(html.replace(/&([a-z]+);/gi, (whole, name: string) => MARKS[name.toLowerCase()] ?? whole))
    .replace(/\s+/g, " ")
    .trim()

const lengthOf = (html: string) => html.replace(/<[^>]*>/g, "").replace(/\s+/g, "").length

/** The part of a page that holds its article: the longest `<article>`, else `<main>`, else the whole body. */
function body(html: string) {
  const longest = (pattern: RegExp) =>
    Array.from(html.matchAll(pattern), (match) => match[0]).toSorted((a, b) => lengthOf(b) - lengthOf(a))[0]
  const article = longest(/<article\b[\s\S]*?<\/article\s*>/gi)
  if (article && lengthOf(article) >= LEAST) return article
  const main = longest(/<main\b[\s\S]*?<\/main\s*>/gi)
  if (main && lengthOf(main) >= LEAST) return main
  return /<body\b[\s\S]*/i.exec(html)?.[0] ?? html
}

/** What a page says, as plain text: one paragraph, heading or list item to a line. */
export function readable(html: string) {
  const meta = (name: string) => {
    const tag = new RegExp(`<meta\\b[^>]*\\b(?:property|name)\\s*=\\s*["']${name}["'][^>]*>`, "i").exec(html)?.[0]
    const value = tag && /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag)
    return value ? words(value[1] ?? value[2] ?? "") : ""
  }
  const title = meta("og:title") || words(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "")
  // The page's own line breaks mean nothing; the ends of its blocks are where lines end.
  const kept = body(html.replace(/<!--[\s\S]*?-->/g, ""))
    .replace(NOT_TEXT, " ")
    .replace(/\s+/g, " ")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(BREAK, "\n")
  const lines = kept
    .split("\n")
    .map(words)
    // A line this short is a label, a link or a button; a list item may be shorter than a sentence.
    .filter((line) => line.length >= 40 || (line.startsWith("- ") && line.length >= 20))
  const text = lines
    .filter((line, index) => lines.indexOf(line) === index)
    .join("\n")
    .slice(0, MOST)
  return { title: title.slice(0, 200), text }
}

/** The character set a page says it is written in, when this machine can read it. */
function decoder(type: string) {
  const named = /charset\s*=\s*["']?([\w-]+)/i.exec(type)?.[1]
  try {
    return new TextDecoder(named ?? "utf-8")
  } catch {
    return new TextDecoder()
  }
}

/**
 * Opens a page and reads it. Nothing comes back when the site's rules forbid it, the site turns Bunker away,
 * it is not a web page (a PDF, a video), or it has too little text to be an article.
 */
export function createPageReader(opener: WebOpener) {
  return async function read(address: string, until: number): Promise<ReadPage | undefined> {
    const response = await opener.open(address, "text/html", until, opener.allowed(until))
    if (!response) return undefined
    const type = (response.headers.get("content-type") ?? "").toLowerCase()
    if (!type.includes("html")) {
      await response.body?.cancel().catch(() => undefined)
      return undefined
    }
    const bytes = await opener.bytesOf(response, PAGE_BYTES)
    if (!bytes) return undefined
    const html = decoder(type).decode(bytes)
    const page = readable(html)
    if (page.text.length < LEAST) return undefined
    const url = response.url || address
    const title = page.title || new URL(url).hostname.replace(/^www\./, "")
    return { url, title, text: page.text, picture: leadPicture(html, url, title) }
  }
}
