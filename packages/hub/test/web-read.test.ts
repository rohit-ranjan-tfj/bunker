import { describe, expect, test } from "bun:test"
import { createWebOpener } from "../src/web-open"
import { createPageReader, readable } from "../src/web-read"

const paragraph = (start: string) =>
  `${start} ${"and it goes on in plain words for a good while ".repeat(4)}to the end.`

const article = `<!doctype html><html><head>
<title>Heat pumps &amp; how they work | Example</title>
<meta property="og:title" content="How heat pumps work">
<meta property="og:image" content="https://cdn.pumps-site.org/pump.jpg">
<style>p { color: red }</style>
<script>window.tracking = "A heat pump moves heat from outside to inside rather than making it."</script>
</head><body>
<nav><a href="/">Home</a> <a href="/shop">A menu entry that is long enough to look like a sentence of text</a></nav>
<header><h1>How heat pumps work</h1></header>
<main>
<article>
  <h2>The idea</h2>
  <p>${paragraph("A heat pump moves heat <b>from outside</b> to inside rather than making it,")}</p>
  <p>${paragraph("The refrigerant boils at a low temperature &mdash; that is the trick,")}</p>
  <ul><li>Compressor: squeezes the gas and makes it hot</li><li>Short</li></ul>
  <figure><img src="x.jpg"><figcaption>A caption that would otherwise read like a sentence of its own here.</figcaption></figure>
  <form><label>Sign up to our newsletter to get more articles like this one every week</label></form>
  <!-- <p>A paragraph that was commented out and must not be read by anyone at all, ever.</p> -->
</article>
</main>
<footer><p>Copyright Example Ltd, all rights reserved, and a long line of legal words follows here.</p></footer>
</body></html>`

describe("reading a web page", () => {
  test("keeps what the page says and leaves out its menus, code, forms and footer", () => {
    const page = readable(article)
    expect(page.title).toBe("How heat pumps work")
    const lines = page.text.split("\n")
    expect(lines).toHaveLength(3)
    expect(lines[0].startsWith("A heat pump moves heat from outside to inside rather than making it,")).toBe(true)
    expect(lines[1].startsWith("The refrigerant boils at a low temperature — that is the trick,")).toBe(true)
    expect(lines[2]).toBe("- Compressor: squeezes the gas and makes it hot")
    for (const absent of ["menu entry", "tracking", "newsletter", "Copyright", "commented out", "caption", "color"])
      expect(page.text).not.toContain(absent)
  })

  test("without an article it reads the body, and the title falls back to the page's own", () => {
    const page = readable(
      `<html><head><title> Plain &amp; simple </title></head><body><div>${paragraph("First thing said,")}</div><div>${paragraph("First thing said,")}</div><p>${paragraph("Second thing said,")}</p></body></html>`,
    )
    expect(page.title).toBe("Plain & simple")
    // A line that is on the page twice is read once.
    expect(page.text.split("\n")).toHaveLength(2)
  })

  describe("opening one", () => {
    const start = (answers: Record<string, () => Response>) => {
      const asked: string[] = []
      const opener = createWebOpener({
        resolve: async () => ["93.184.216.34"],
        fetch: async (address) => {
          asked.push(address)
          const url = new URL(address)
          if (url.pathname === "/robots.txt") return new Response("User-agent: *\nDisallow: /private/", { status: 200 })
          return answers[address]?.() ?? new Response("", { status: 404 })
        },
      })
      return { read: createPageReader(opener), asked }
    }
    const html =
      (body: string, type = "text/html; charset=utf-8") =>
      () =>
        new Response(body, { headers: { "content-type": type } })
    const soon = () => Date.now() + 5000

    test("gives the page's text, title and own picture", async () => {
      const { read, asked } = start({ "https://www.pumps-site.org/how": html(article) })
      const page = await read("https://www.pumps-site.org/how", soon())
      expect(page?.title).toBe("How heat pumps work")
      expect(page?.text).toContain("The refrigerant boils")
      expect(page?.picture?.address).toBe("https://cdn.pumps-site.org/pump.jpg")
      // The site's rules for programs are read before the page.
      expect(asked).toEqual(["https://www.pumps-site.org/robots.txt", "https://www.pumps-site.org/how"])
    })

    test("leaves out what is not a readable page", async () => {
      const { read, asked } = start({
        "https://www.pumps-site.org/paper": html("%PDF-1.7", "application/pdf"),
        "https://www.pumps-site.org/wall": html("<html><body><p>Please sign in to read this.</p></body></html>"),
        "https://www.pumps-site.org/private/notes": html(article),
      })
      expect(await read("https://www.pumps-site.org/paper", soon())).toBeUndefined()
      expect(await read("https://www.pumps-site.org/wall", soon())).toBeUndefined()
      expect(await read("https://www.pumps-site.org/gone", soon())).toBeUndefined()
      // Forbidden to programs by the site's rules: never asked for.
      expect(await read("https://www.pumps-site.org/private/notes", soon())).toBeUndefined()
      expect(asked).not.toContain("https://www.pumps-site.org/private/notes")
      // Not a public address: nothing is asked at all.
      expect(await read("http://192.168.0.20/admin", soon())).toBeUndefined()
      expect(asked.some((address) => address.includes("192.168"))).toBe(false)
    })

    test("reads a page in the character set it names", async () => {
      const bytes = Uint8Array.from([
        ...new TextEncoder().encode("<html><body><p>Caf"),
        0xe9,
        ...new TextEncoder().encode(
          ` ${paragraph("is where it was written,")}</p><p>${paragraph("And a second paragraph follows it,")}</p></body></html>`,
        ),
      ])
      const { read } = start({
        "https://www.pumps-site.org/latin": () =>
          new Response(bytes, { headers: { "content-type": "text/html; charset=iso-8859-1" } }),
      })
      expect((await read("https://www.pumps-site.org/latin", soon()))?.text.startsWith("Café is where")).toBe(true)
    })
  })
})
