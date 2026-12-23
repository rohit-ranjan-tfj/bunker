// A local site for the tests, and a browser wired to it. Nothing here reaches the internet: the server listens on
// a random loopback port, and the names ending in ".test" are mapped to that port inside Chromium.

import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { createBrowser } from "../src/browser"
import type { BrowserOptions } from "../src/browser"
import type { ApprovalRequest, BrowserEvent, Policy, SnapshotElement } from "../src/types"

const page = (title: string, body: string) =>
  new Response(
    `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`,
    {
      headers: { "content-type": "text/html; charset=utf-8" },
    },
  )

const ITEMS = ["Red kettle", "Blue kettle", "Green kettle"]

export function startServer() {
  const hits: string[] = []
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request, server) {
      const url = new URL(request.url)
      hits.push(`${request.headers.get("host")?.replace(/:\d+$/, "")}${url.pathname}`)
      if (url.pathname === "/") return page("Home", `<h1>Test site</h1><p>Nothing to see.</p>`)

      // A search form that leads to a results page.
      if (url.pathname === "/search")
        return page(
          "Search",
          `<h1>Find a kettle</h1>
           <form action="/results"><label>Query <input name="q"></label> <button>Search</button></form>`,
        )
      if (url.pathname === "/results") {
        const query = url.searchParams.get("q") ?? ""
        const found = ITEMS.filter((item) => item.toLowerCase().includes(query.toLowerCase()))
        return page(
          `Results for ${query}`,
          `<h1>Results for "${query}"</h1><p>${found.length} found</p>
           <ul>${found.map((item) => `<li><a href="/shop/item/${ITEMS.indexOf(item)}">${item}</a></li>`).join("")}</ul>`,
        )
      }

      // A three-step flow: list, detail, confirm.
      if (url.pathname === "/shop")
        return page(
          "Kettles",
          `<main><h1>Kettles</h1>
           <ul>${ITEMS.map((item, index) => `<li><a href="/shop/item/${index}">${item}</a></li>`).join("")}</ul></main>`,
        )
      if (url.pathname.startsWith("/shop/item/")) {
        const index = Number(url.pathname.split("/").at(-1))
        return page(
          ITEMS[index],
          `<nav><a href="/shop">All kettles</a></nav>
           <main><h1>${ITEMS[index]}</h1><p>Price: ${10 + index} euros. Boils in ${3 + index} minutes.</p>
           <a href="/shop/confirm?item=${index}">Choose this kettle</a></main>`,
        )
      }
      if (url.pathname === "/shop/confirm")
        return page(
          "Confirmed",
          `<h1>Confirmed</h1><p>You chose the ${ITEMS[Number(url.searchParams.get("item"))]}.</p>`,
        )

      // A login page with a password field.
      if (url.pathname === "/login" && request.method === "POST") {
        const form = await request.formData()
        return page(
          "Signed in",
          `<h1>Signed in as ${form.get("user")}</h1><p>Password length: ${String(form.get("secret")).length}</p>`,
        )
      }
      if (url.pathname === "/login")
        return page(
          "Sign in",
          `<h1>Sign in</h1>
           <form method="post" action="/login">
             <label>User name <input name="user" value="ada"></label>
             <label>Password <input type="password" name="secret" value="hunter2"></label>
             <label>Code from your phone <input name="otp" autocomplete="one-time-code"></label>
             <button>Sign in</button>
           </form>
           <form action="/paid">
             <label>Card number <input name="cardnumber" autocomplete="cc-number"></label>
             <label>Name on card <input name="holder"></label>
           </form>`,
        )

      // A page with a download link.
      if (url.pathname === "/download")
        return page("Reports", `<h1>Reports</h1><a href="/files/report.csv">Download the report</a>`)
      if (url.pathname === "/files/report.csv")
        return new Response("name,price\nRed kettle,10\n", {
          headers: { "content-type": "text/csv", "content-disposition": 'attachment; filename="report.csv"' },
        })

      // A long page that needs scrolling.
      if (url.pathname === "/long")
        return page(
          "Long page",
          `<h1>Top of the page</h1><button onclick="document.title = 'Top pressed'">Top button</button>
           ${Array.from({ length: 60 }, (_, index) => `<p>Paragraph ${index + 1} of the long page.</p>`).join("")}
           <button onclick="document.title = 'Bottom pressed'">Bottom button</button><p>End of the page.</p>`,
        )

      // A page that opens a popup.
      if (url.pathname === "/popup")
        return page(
          "Opener",
          `<h1>Opener</h1><a href="/popup/target" target="_blank">Open the details</a>
           <a href="http://blocked.test/" target="_blank">Open a blocked site</a>`,
        )
      if (url.pathname === "/popup/target")
        return page("Details", `<h1>Details in a new tab</h1><a href="/shop">Shop</a>`)

      // One of each control.
      if (url.pathname === "/controls")
        return page(
          "Controls",
          `<h1>Controls</h1>
           <label>Notes <input name="notes" onkeydown="if (event.key !== 'Enter') document.getElementById('key').textContent = 'Key: ' + event.key"></label>
           <p id="key">Key: none</p>
           <label>Colour <select name="colour" onchange="document.getElementById('colour').textContent = 'Colour: ' + this.value">
             <option value="r">Red</option><option value="g">Green</option><option value="b">Blue</option></select></label>
           <p id="colour">Colour: r</p>
           <label><input type="checkbox" onchange="document.getElementById('news').textContent = 'News: ' + this.checked"> Send me news</label>
           <p id="news">News: false</p>
           <button disabled>Not yet</button>
           <div id="menu" onmouseover="this.textContent = 'Menu is open'" style="width:200px;height:40px;background:#ddd">Menu</div>
           <button ondblclick="this.textContent = 'Pressed twice'">Press twice</button>
           <div onclick="this.textContent = 'Card opened'" style="cursor:pointer;width:200px">Open card</div>
           <button onclick="alert('Saved your notes')">Save</button>`,
        )

      if (url.pathname === "/links")
        return page(
          "Links",
          `<h1>Links</h1><a href="http://other.test/">Other site</a> <a href="http://blocked.test/">Blocked site</a>
           <a href="/redirect?to=${encodeURIComponent("http://blocked.test/")}">Redirect to a blocked site</a>
           <a href="http://127.0.0.1:${server.port}/">Local address</a>
           <a href="https://shop.test/">Broken site</a>
           <img src="http://blocked.test/pixel.png" alt="Tracker">
           <img src="/redirect?to=${encodeURIComponent("http://blocked.test/hop.png")}" alt="Hop">
           <script>
             window.socket = "connecting"
             const socket = new WebSocket("ws://blocked.test/socket")
             socket.onopen = () => (window.socket = "open")
             socket.onclose = () => (window.socket = window.socket === "open" ? "open" : "closed")
           </script>`,
        )
      // Counts visits in a cookie that outlives the browser, to show that the profile is kept.
      if (url.pathname === "/visits") {
        const visits = Number(request.headers.get("cookie")?.match(/visits=(\d+)/)?.[1] ?? 0) + 1
        const response = page("Visits", `<h1>Visit number ${visits}</h1>`)
        response.headers.set("set-cookie", `visits=${visits}; Max-Age=3600; Path=/`)
        return response
      }
      if (url.pathname === "/redirect") return Response.redirect(url.searchParams.get("to") ?? "/", 302)
      if (url.pathname === "/socket")
        return server.upgrade(request) ? undefined : new Response("no upgrade", { status: 400 })
      return new Response("Not found", { status: 404 })
    },
    websocket: { message() {} },
  })
  return {
    port: server.port,
    /** The server by its loopback address, which the policy refuses unless a test allows it. */
    local: `http://127.0.0.1:${server.port}`,
    /** Every request received, as "host/path". */
    hits,
    stop: () => server.stop(true),
  }
}

export type TestServer = ReturnType<typeof startServer>

/** A browser whose policy, approvals and offline switch a test can change while it runs. */
export async function startBrowser(server: TestServer, options: Partial<BrowserOptions> = {}) {
  const profile = await mkdtemp(path.join(tmpdir(), "bunker-browser-test-"))
  const hooks: {
    policy: Policy
    approve: (request: ApprovalRequest) => Promise<boolean> | boolean
    offline: boolean
    asked: ApprovalRequest[]
    events: BrowserEvent[]
  } = {
    policy: { mode: "open", allow: [], block: ["blocked.test"] },
    approve: () => true,
    offline: false,
    asked: [],
    events: [],
  }
  const browser = createBrowser({
    policy: () => hooks.policy,
    approve: async (request) => {
      hooks.asked.push(request)
      return hooks.approve(request)
    },
    offline: () => hooks.offline,
    userDataDir: profile,
    // Names under ".test" never resolve on the internet; here they all lead to the test server.
    args: [`--host-resolver-rules=MAP *.test 127.0.0.1:${server.port}`],
    onEvent: (event) => hooks.events.push(event),
    actionTimeoutMs: 3_000,
    ...options,
  })
  return {
    browser,
    hooks,
    profile,
    reset: () => {
      hooks.policy = { mode: "open", allow: [], block: ["blocked.test"] }
      hooks.approve = () => true
      hooks.offline = false
      hooks.asked = []
      hooks.events = []
      server.hits.length = 0
    },
    stop: async () => {
      await browser.close()
      await rm(profile, { recursive: true, force: true })
    },
  }
}

export type TestBrowser = Awaited<ReturnType<typeof startBrowser>>

/** The element with this role and name in a snapshot, or a failure that lists what is there. */
export function find(elements: readonly SnapshotElement[], role: string, name: string) {
  const found = elements.find((element) => element.role === role && element.name === name)
  if (!found)
    throw new Error(
      `No ${role} "${name}" among: ${elements.map((element) => `${element.role} "${element.name}"`).join(", ")}`,
    )
  return found
}

/** Ids of the Chromium processes that run on this profile folder. */
export function processes(profile: string) {
  return Bun.spawnSync(["pgrep", "-f", `user-data-dir=${profile}`])
    .stdout.toString()
    .split("\n")
    .filter(Boolean)
}

/** True once no Chromium runs on this profile folder. Gives up at the deadline. */
export async function gone(profile: string, deadline = Date.now() + 10_000): Promise<boolean> {
  if (processes(profile).length === 0) return true
  if (Date.now() > deadline) return false
  await Bun.sleep(50)
  return gone(profile, deadline)
}
