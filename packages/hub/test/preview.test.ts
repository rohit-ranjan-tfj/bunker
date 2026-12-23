import { describe, expect, test } from "bun:test"
import type { PreviewTicket } from "../src/api"
import { createPreviews, policy } from "../src/preview"
import { createRouter } from "../src/router"

const prefix = "/api/bunker"

function start(offline = false) {
  const router = createRouter(prefix)
  const state = { offline }
  createPreviews({ router, prefix, offline: () => state.offline })
  const post = async (body: unknown) => {
    const response = await router.fetch(
      new Request(`http://localhost${prefix}/preview`, { method: "POST", body: JSON.stringify(body) }),
    )
    return { status: response.status, ticket: (await response.json()) as PreviewTicket }
  }
  const get = (path: string) => router.fetch(new Request(`http://localhost${path}`))
  return { post, get, state }
}

describe("previews", () => {
  test("a page is served back with no origin and no way to the network", async () => {
    const hub = start()
    const made = await hub.post({ html: "<h1>Hello</h1><script>document.title = 1</script>" })
    expect(made.ticket.path).toStartWith(`${prefix}/preview/`)
    expect(made.ticket.key.length).toBeGreaterThanOrEqual(32)
    const response = await hub.get(made.ticket.path)
    expect(response.status).toBe(200)
    expect(await response.text()).toContain("<h1>Hello</h1>")
    const rules = response.headers.get("content-security-policy") ?? ""
    expect(rules).toContain("sandbox allow-scripts")
    expect(rules).not.toContain("allow-same-origin")
    expect(rules).toContain("connect-src 'none'")
    expect(rules).toContain("default-src 'none'")
    expect(response.headers.get("cache-control")).toBe("no-store")
  })

  test("a drawing runs no scripts", async () => {
    const hub = start()
    const made = await hub.post({ html: "<svg></svg>", scripts: false })
    const rules = (await hub.get(made.ticket.path)).headers.get("content-security-policy") ?? ""
    expect(rules.startsWith("sandbox;")).toBe(true)
    expect(rules).not.toContain("script-src")
  })

  test("the internet is allowed only when asked for, and never under the offline lock", async () => {
    const hub = start()
    const made = await hub.post({ html: "<p>x</p>", net: true })
    expect(made.ticket.net).toBe(true)
    expect((await hub.get(made.ticket.path)).headers.get("content-security-policy")).toContain("default-src *")
    hub.state.offline = true
    expect((await hub.get(made.ticket.path)).headers.get("content-security-policy")).toContain("connect-src 'none'")
    expect((await hub.post({ html: "<p>x</p>", net: true })).ticket.net).toBe(false)
  })

  test("a page being written keeps its address, and an unknown key is not found", async () => {
    const hub = start()
    const first = await hub.post({ html: "<p>one</p>" })
    const second = await hub.post({ html: "<p>two</p>", key: first.ticket.key })
    expect(second.ticket.key).toBe(first.ticket.key)
    expect(await (await hub.get(first.ticket.path)).text()).toContain("two")
    expect((await hub.get(`${prefix}/preview/nope`)).status).toBe(404)
    expect((await hub.post({ html: 5 })).status).toBe(400)
  })

  test("only the newest pages are kept", async () => {
    const hub = start()
    const first = await hub.post({ html: "<p>first</p>" })
    await Promise.all(Array.from({ length: 60 }, (_, index) => hub.post({ html: `<p>${index}</p>` })))
    expect((await hub.get(first.ticket.path)).status).toBe(404)
  })

  test("the strict rules name no host", () => {
    expect(policy({ scripts: true, net: false })).not.toMatch(/https?:|\*/)
  })
})
