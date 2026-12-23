// Pages an agent wrote, served so they can be looked at without being trusted.
//
// A preview cannot be drawn inside the app's own page: the app's content rules forbid inline scripts, and anything
// framed from text inherits those rules. So each preview gets an address of its own. The response carries its own
// rules: no origin (it cannot read the app's storage or call its API), and no way to reach the network unless the
// reader allowed that for this page and the offline lock is off.
//
// The address holds a long random key and is read without signing in, because a frame cannot send the sign-in
// header. The key is made by a signed-in request and is only ever given to the page that asked.

import { randomBytes } from "node:crypto"
import type { PreviewInput, PreviewTicket } from "./api"
import { invalid, type createRouter } from "./router"

const KEEP = 48
const LARGEST = 4_000_000

type Page = { html: string; scripts: boolean; net: boolean }

/** The path, under the hub's prefix, that is served without signing in. */
export const openPath = "/preview/"

export function policy(page: { scripts: boolean; net: boolean }) {
  if (!page.scripts)
    return "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:"
  if (page.net) return "sandbox allow-scripts; default-src * data: blob: 'unsafe-inline' 'unsafe-eval'"
  return [
    "sandbox allow-scripts",
    "default-src 'none'",
    "script-src 'unsafe-inline' 'unsafe-eval' data: blob:",
    "style-src 'unsafe-inline'",
    "img-src data: blob:",
    "font-src data:",
    "media-src data: blob:",
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ")
}

export function createPreviews(options: {
  router: ReturnType<typeof createRouter>
  prefix: string
  offline: () => boolean
}) {
  const pages = new Map<string, Page>()

  options.router.post("/preview", async ({ body }): Promise<PreviewTicket> => {
    const input = await body<Partial<Record<keyof PreviewInput, unknown>>>()
    if (typeof input.html !== "string") return invalid("Give the page as html.")
    if (input.html.length > LARGEST) return invalid("That page is too large to preview.")
    const page = { html: input.html, scripts: input.scripts !== false, net: input.net === true }
    // The same key is kept while a page is still being written, so the frame's address stays put.
    const known = typeof input.key === "string" && pages.has(input.key) ? input.key : undefined
    const key = known ?? randomBytes(24).toString("base64url")
    pages.delete(key)
    pages.set(key, page)
    Array.from(pages.keys())
      .slice(0, Math.max(0, pages.size - KEEP))
      .forEach((old) => pages.delete(old))
    return { key, path: `${options.prefix}${openPath}${key}`, net: page.net && !options.offline() }
  })

  options.router.get("/preview/:key", ({ params }) => {
    const page = pages.get(params.key ?? "")
    const headers = {
      "content-type": "text/html; charset=utf-8",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    }
    if (!page)
      return new Response("<!doctype html><p style='font:14px system-ui;color:#888'>This preview has expired.</p>", {
        status: 404,
        headers: { ...headers, "content-security-policy": policy({ scripts: false, net: false }) },
      })
    return new Response(page.html, {
      headers: {
        ...headers,
        "content-security-policy": policy({ scripts: page.scripts, net: page.net && !options.offline() }),
      },
    })
  })

  return { size: () => pages.size }
}
