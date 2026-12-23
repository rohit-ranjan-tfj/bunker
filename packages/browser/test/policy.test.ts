import { describe, expect, test } from "bun:test"
import { check, isPrivateHost, matches, siteOf } from "../src/policy"
import type { Policy } from "../src/types"

const open: Policy = { mode: "open", allow: [], block: [] }
const page = (url: string, policy: Policy = open, offline = false) => check({ url, kind: "page", policy, offline })

describe("private addresses", () => {
  test.each([
    "localhost",
    "app.localhost",
    "127.0.0.1",
    "127.8.9.1",
    "0.0.0.0",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.254",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "[::1]",
    "[fd12:3456::1]",
    "[fe80::1]",
    "[::ffff:7f00:1]",
    "[::ffff:c0a8:101]",
    "nas",
    "printer.local",
    "router.lan",
    "box.home.arpa",
  ])("%s is private", (host) => {
    expect(isPrivateHost(host)).toBe(true)
  })

  test.each([
    "example.org",
    "en.wikipedia.org",
    "8.8.8.8",
    "172.32.0.1",
    "192.169.1.1",
    "100.128.0.1",
    "[2606:4700::1111]",
    "shop.test",
  ])("%s is public", (host) => {
    expect(isPrivateHost(host)).toBe(false)
  })

  test("the forms a URL can hide a loopback address in all resolve to it", () => {
    // The URL parser turns each of these into 127.0.0.1 before the check sees it.
    const hidden = ["http://2130706433/", "http://0x7f.1/", "http://127.1/", "http://0177.0.0.1/"]
    expect(hidden.map((url) => page(url).action)).toEqual(["refuse", "refuse", "refuse", "refuse"])
  })
})

describe("host patterns", () => {
  const url = (text: string) => new URL(text)

  test("a plain name matches that host only", () => {
    expect(matches(url("https://example.org/a"), "example.org")).toBe(true)
    expect(matches(url("https://www.example.org/"), "example.org")).toBe(false)
    expect(matches(url("https://notexample.org/"), "example.org")).toBe(false)
  })

  test("a leading wildcard covers the domain and every subdomain", () => {
    expect(matches(url("https://en.wikipedia.org/wiki"), "*.wikipedia.org")).toBe(true)
    expect(matches(url("https://a.b.wikipedia.org/"), "*.wikipedia.org")).toBe(true)
    expect(matches(url("https://wikipedia.org/"), "*.wikipedia.org")).toBe(true)
    expect(matches(url("https://wikipedia.org.evil.example/"), "*.wikipedia.org")).toBe(false)
    expect(matches(url("https://evilwikipedia.org/"), "*.wikipedia.org")).toBe(false)
  })

  test("a port in the pattern limits it to that port", () => {
    expect(matches(url("http://127.0.0.1:8080/"), "127.0.0.1:8080")).toBe(true)
    expect(matches(url("http://127.0.0.1:9090/"), "127.0.0.1:8080")).toBe(false)
    expect(matches(url("http://127.0.0.1:9090/"), "127.0.0.1")).toBe(true)
    expect(matches(url("https://example.org/"), "example.org:443")).toBe(true)
    expect(matches(url("http://[::1]:8080/"), "[::1]:8080")).toBe(true)
    expect(matches(url("http://[::1]:8080/"), "::1")).toBe(true)
  })

  test("a pattern written as an address is read as its host", () => {
    expect(matches(url("https://example.org/a/b"), "https://Example.org/start")).toBe(true)
  })
})

describe("check", () => {
  test("offline refuses everything", () => {
    expect(page("https://example.org/", open, true).action).toBe("refuse")
    expect(check({ url: "https://example.org/a.png", kind: "resource", policy: open, offline: true }).action).toBe(
      "refuse",
    )
    expect(page("https://example.org/", { ...open, allow: ["example.org"] }, true).action).toBe("refuse")
  })

  test("local files and browser pages are refused", () => {
    const refused = [
      "file:///etc/passwd",
      "chrome://settings",
      "chrome-extension://abc/page.html",
      "view-source:https://example.org",
      "javascript:alert(1)",
      "data:text/html,hi",
      "ftp://example.org/",
    ]
    expect(refused.map((url) => page(url).action)).toEqual(refused.map(() => "refuse"))
    expect(page("not an address").action).toBe("refuse")
  })

  test("a scheme opens only when the allow list names it", () => {
    expect(page("file:///tmp/a.html", { ...open, allow: ["file:"] }).action).toBe("allow")
    expect(page("chrome://settings", { ...open, allow: ["file:"] }).action).toBe("refuse")
  })

  test("a page may load inline data, a tab may not go to it", () => {
    expect(check({ url: "data:image/png;base64,AAAA", kind: "resource", policy: open, offline: false }).action).toBe(
      "allow",
    )
    expect(check({ url: "blob:https://example.org/1", kind: "resource", policy: open, offline: false }).action).toBe(
      "allow",
    )
    expect(page("about:blank").action).toBe("allow")
  })

  test("private addresses are refused in every mode unless listed", () => {
    const modes: Policy["mode"][] = ["open", "ask", "allow-listed"]
    expect(modes.map((mode) => page("http://127.0.0.1:8080/", { mode, allow: [], block: [] }).action)).toEqual([
      "refuse",
      "refuse",
      "refuse",
    ])
    expect(
      modes.map((mode) => page("http://127.0.0.1:8080/", { mode, allow: ["127.0.0.1:8080"], block: [] }).action),
    ).toEqual(["allow", "allow", "allow"])
    expect(check({ url: "http://192.168.1.1/admin", kind: "resource", policy: open, offline: false }).action).toBe(
      "refuse",
    )
    expect(check({ url: "ws://localhost:8080/", kind: "resource", policy: open, offline: false }).action).toBe("refuse")
  })

  test("the block list wins over the allow list", () => {
    const policy: Policy = { mode: "open", allow: ["*.example.org"], block: ["ads.example.org"] }
    expect(page("https://ads.example.org/", policy).action).toBe("refuse")
    expect(page("https://www.example.org/", policy).action).toBe("allow")
    expect(check({ url: "https://ads.example.org/pixel.gif", kind: "resource", policy, offline: false }).action).toBe(
      "refuse",
    )
  })

  test("allow-listed mode refuses pages and frames off the list, and lets a page load what it needs", () => {
    const policy: Policy = { mode: "allow-listed", allow: ["*.wikipedia.org"], block: [] }
    expect(page("https://en.wikipedia.org/wiki/Kettle", policy).action).toBe("allow")
    expect(page("https://example.org/", policy)).toEqual({
      action: "refuse",
      reason: "example.org is not on the allow list",
    })
    expect(check({ url: "https://example.org/embed", kind: "frame", policy, offline: false }).action).toBe("refuse")
    expect(check({ url: "https://upload.wikimedia.org/a.png", kind: "resource", policy, offline: false }).action).toBe(
      "allow",
    )
  })

  test("ask mode asks about a new site, by its host without www", () => {
    const policy: Policy = { mode: "ask", allow: ["*.wikipedia.org"], block: [] }
    expect(page("https://www.example.org/a", policy)).toEqual({ action: "ask", site: "example.org" })
    expect(page("https://en.wikipedia.org/", policy).action).toBe("allow")
    expect(check({ url: "https://example.org/embed", kind: "frame", policy, offline: false }).action).toBe("allow")
    expect(siteOf(new URL("http://www.example.org:8080/x"))).toBe("example.org:8080")
  })
})
