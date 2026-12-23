import { describe, expect, test } from "bun:test"
import { WebSearchDuckDuckGo } from "@opencode/core/plugin/websearch/duckduckgo"

const result = (href: string, title: string, snippet?: string) => `
<div class="result results_links results_links_deep web-result ">
  <div class="links_main links_deep result__body">
    <h2 class="result__title">
      <a rel="nofollow" class="result__a" href="${href}">${title}</a>
    </h2>
    <div class="result__extras"><a class="result__url" href="${href}">shown address</a></div>
    ${snippet === undefined ? "" : `<a class="result__snippet" href="${href}">${snippet}</a>`}
  </div>
</div>`

describe("DuckDuckGo results page", () => {
  test("reads the address, title and summary of each result in order", () => {
    const page = [
      result("https://example.org/a", "First &amp; <b>best</b>", "A <b>short</b> summary&#x27;s text."),
      result("https://example.org/b", "Second", "Another&nbsp;one."),
    ].join("")
    expect(WebSearchDuckDuckGo.parse(page)).toEqual([
      { url: "https://example.org/a", title: "First & best", content: "A short summary's text.", time: {} },
      { url: "https://example.org/b", title: "Second", content: "Another one.", time: {} },
    ])
  })

  test("follows the redirect form of a link to the real page", () => {
    const href = "//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fdocs%3Fpage%3D2&amp;rut=abc"
    expect(WebSearchDuckDuckGo.parse(result(href, "Docs"))).toEqual([
      { url: "https://example.org/docs?page=2", title: "Docs", time: {} },
    ])
  })

  test("leaves out advertisements, repeats and links that are not web pages", () => {
    const page = [
      result("https://duckduckgo.com/y.js?ad_domain=shop.example&amp;u3=x", "An advertisement", "Buy now"),
      result("javascript:alert(1)", "Not a page"),
      result("https://example.org/a", "Kept"),
      result("https://example.org/a", "Kept again"),
    ].join("")
    expect(WebSearchDuckDuckGo.parse(page).map((item) => item.title)).toEqual(["Kept"])
  })

  test("a summary belongs to its own result, not the next one", () => {
    const page = [
      result("https://example.org/a", "No summary"),
      result("https://example.org/b", "Has one", "Mine"),
    ].join("")
    expect(WebSearchDuckDuckGo.parse(page)).toEqual([
      { url: "https://example.org/a", title: "No summary", time: {} },
      { url: "https://example.org/b", title: "Has one", content: "Mine", time: {} },
    ])
  })

  test("stops at the result limit", () => {
    const page = Array.from({ length: 30 }, (_, index) =>
      result(`https://example.org/${index}`, `Result ${index}`),
    ).join("")
    expect(WebSearchDuckDuckGo.parse(page)).toHaveLength(WebSearchDuckDuckGo.MAX_RESULTS)
  })

  test("a page with no results reads as empty, and a human check is recognised", () => {
    expect(WebSearchDuckDuckGo.parse('<div class="no-results">No results.</div>')).toEqual([])
    expect(
      WebSearchDuckDuckGo.challenged('<div class="anomaly-modal__title">Unfortunately, bots use DuckDuckGo too.</div>'),
    ).toBe(true)
    expect(WebSearchDuckDuckGo.challenged(result("https://example.org/a", "Fine"))).toBe(false)
  })
})
