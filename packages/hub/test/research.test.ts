import { afterEach, describe, expect, test } from "bun:test"
import { createMemoryStore, createSwarm, templates, type CompleteRequest } from "@bunker/swarm"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { WebAccess } from "../src/api"
import type { FoundPicture } from "../src/found"
import {
  asSearch,
  choosePages,
  citedIn,
  linked,
  mapOf,
  reportName,
  researchTool,
  webResearch,
  writeReport,
  type ResearchWeb,
} from "../src/research"
import type { ReadPage } from "../src/web-read"

const QUESTION = "How does a heat pump heat a house, and what does it cost to run?"
const AT = Date.UTC(2026, 11, 24, 9, 0)

const page = (site: string, title: string, text: string, picture = true): ReadPage => ({
  url: `https://www.${site}/article`,
  title,
  text,
  picture: picture
    ? { title, site, source: `https://www.${site}/article`, address: `https://cdn.${site}/lead.jpg` }
    : undefined,
})

const PAGES: Record<string, ReadPage> = Object.fromEntries(
  [
    page(
      "pumps-site.org",
      "How heat pumps work",
      "A heat pump moves heat from outside air into the house with a refrigerant.",
    ),
    page(
      "energy-site.gov",
      "Running costs",
      "Running a heat pump costs about a third of what electric heaters cost.",
      false,
    ),
    page("review-site.com", "Heat pump reviews", "Owners say a heat pump keeps the house warm in cold weather."),
  ].map((item) => [item.url, item]),
)

describe("web research", () => {
  const cleanup: string[] = []
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  async function start(options: {
    access?: WebAccess
    results?: (query: string) => { url: string; title?: string }[] | undefined
    pages?: Record<string, ReadPage>
    replies?: Record<string, (request: CompleteRequest) => string>
    look?: ResearchWeb["look"]
  }) {
    const folder = path.join(await mkdtemp(path.join(os.tmpdir(), "bunker-research-")), "research")
    cleanup.push(path.dirname(folder))
    const searched: string[] = []
    const opened: string[] = []
    const pictured: string[] = []
    const calls: CompleteRequest[] = []
    const pages = options.pages ?? PAGES
    const replies: Record<string, (request: CompleteRequest) => string> = {
      searcher: () => JSON.stringify({ queries: ["heat pump how it works", "heat pump running cost"] }),
      planner: () => JSON.stringify({ subquestions: ["How does a heat pump work?", "What does it cost to run?"] }),
      researcher: (request) =>
        request.messages[1].content.includes("How does a heat pump work?")
          ? "It moves heat from outside air with a refrigerant [1]."
          : "About a third of the cost of electric heaters [2].",
      synthesizer: () =>
        "A heat pump moves heat from the outside air into the house [1]. It costs about a third as much to run as electric heaters [2].\n\nWhat is uncertain\nHow it does in very cold weather [1, 3].",
      ...options.replies,
    }
    const swarm = createSwarm({
      templates: [
        ...templates,
        webResearch({
          access: () => options.access ?? "search",
          async search(query) {
            searched.push(query)
            const results =
              options.results ?? (() => Object.values(pages).map((item) => ({ url: item.url, title: item.title })))
            return results(query)
          },
          async read(address) {
            opened.push(address)
            return pages[address]
          },
          async picture(picture) {
            pictured.push(picture.address)
            const found: FoundPicture = {
              title: picture.title,
              credit: `From ${picture.site}`,
              file: `/data/found/${picture.site}.jpg`,
              width: 1200,
              height: 800,
              source: picture.source,
            }
            return found
          },
          look: options.look,
          folder,
          now: () => AT,
          sleep: async () => undefined,
        }),
      ],
      store: createMemoryStore(),
      limit: () => 4,
      contextTokens: () => 8192,
      async complete(request) {
        calls.push(request)
        const reply = replies[(request.label ?? "").replace("swarm:", "")]
        if (!reply) throw new Error(`No reply for ${request.label}`)
        return { text: reply(request), promptTokens: 50, completionTokens: 20 }
      },
    })
    const run = (input: Record<string, unknown> = {}) =>
      swarm.wait(swarm.start({ template: "webResearch", input: { question: QUESTION, ...input }, model: "m" }).id)
    return { swarm, run, folder, searched, opened, pictured, calls }
  }

  test("searches, reads the pages, answers from them and writes a report that cites them", async () => {
    const context = await start({})
    const done = await context.run()
    expect(done.status).toBe("done")
    expect(done.stages.map((stage) => `${stage.name}:${stage.agents.length}`)).toEqual([
      "searches:1",
      "plan:1",
      "research:2",
      "synthesize:1",
    ])
    // The model's searches, then the question's own words.
    expect(context.searched).toEqual([
      "heat pump how it works",
      "heat pump running cost",
      "heat pump heat house cost run",
    ])
    expect(context.opened.toSorted()).toEqual(Object.keys(PAGES).toSorted())
    // Each page is a numbered source for the agents.
    const planner = context.calls.find((call) => call.label?.endsWith("planner"))
    expect(planner?.messages[1].content).toContain("[1] How heat pumps work\n[2] Running costs\n[3] Heat pump reviews")

    const report = done.result?.text ?? ""
    expect(
      report.startsWith(
        `# ${QUESTION}\n\n*Researched on the web on 24 December 2026. 3 pages were read and 3 are cited.`,
      ),
    ).toBe(true)
    expect(report).toContain("into the house [[1]](https://www.pumps-site.org/article).")
    expect(report).toContain("[[1]](https://www.pumps-site.org/article)[[3]](https://www.review-site.com/article)")
    expect(report).toContain(
      "## Sources\n\n1. [How heat pumps work](https://www.pumps-site.org/article) (pumps-site.org)\n2. [Running costs]",
    )
    expect(report).not.toContain("### Also read")
    expect(report).toContain(
      '```mermaid\nflowchart TD\n  Q["How does a heat pump heat a house, and what does it cost to run?"]\n  Q --> P1["How does a heat pump work?"]\n  Q --> P2["What does it cost to run?"]\n```',
    )
    expect(report).toContain(
      'Searches made: "heat pump how it works", "heat pump running cost", "heat pump heat house cost run".',
    )
    // The pictures of the pages that have one, cited pages first.
    expect(context.pictured).toEqual(["https://cdn.pumps-site.org/lead.jpg", "https://cdn.review-site.com/lead.jpg"])
    expect(report).toContain('```pictures\n[\n {\n  "file": "/data/found/pumps-site.org.jpg"')

    const data = done.result?.data as { file: string; read: number; cited: number; pictures: number }
    expect(data).toMatchObject({ read: 3, cited: 3, pictures: 2 })
    expect(path.basename(data.file)).toBe("2026-12-24-how-does-a-heat-pump-heat-a-house.md")
    expect(await Bun.file(data.file).text()).toBe(`${report}\n`)
    expect(await readdir(context.folder)).toHaveLength(1)
  })

  test("reads one page a site, the best of each search in turn, and no more than asked", async () => {
    const many = Object.fromEntries(
      Array.from({ length: 12 }, (_, index) =>
        page(`site${index}-site.org`, `Page ${index}`, `Text of page ${index} about heat pumps.`, false),
      ).map((item) => [item.url, item]),
    )
    const context = await start({ pages: many })
    const done = await context.run({ pages: 4 })
    // Half as many again are opened, since some sites turn programs away; four are kept.
    expect(context.opened).toHaveLength(6)
    expect((done.result?.data as { read: number }).read).toBe(4)
    expect(done.result?.text).toContain("### Also read")
  })

  test("pictures that are only lettering are left out when a model can look", async () => {
    const context = await start({
      look: async (_, files) =>
        files.map((file) => ({ shows: `Seen ${path.basename(file)}`, words: file.includes("review"), match: true })),
    })
    const report = (await context.run()).result?.text ?? ""
    expect(report).toContain('"seen": "Seen pumps-site.org.jpg"')
    expect(report).not.toContain("review-site.com.jpg")
  })

  test("a model that plans no searches still gets the question searched", async () => {
    const context = await start({ replies: { searcher: () => "I am not sure what to search for." } })
    const done = await context.run()
    expect(done.status).toBe("done")
    expect(context.searched).toEqual(["heat pump heat house cost run"])
  })

  test("says plainly why there is no report", async () => {
    const off = await start({ access: "off" })
    const refused = await off.run()
    expect(refused.status).toBe("failed")
    expect(refused.error).toContain("switched off in Settings")
    expect(off.searched).toEqual([])

    const nothing = await start({ results: () => undefined })
    expect((await nothing.run()).error).toContain("The web search found nothing")

    const shut = await start({ pages: {}, results: () => [{ url: "https://www.closed-site.com/a" }] })
    const failed = await shut.run()
    expect(failed.error).toContain("None of the 1 pages the search found could be read")
  })

  describe("the parts", () => {
    test("the question as a search", () => {
      expect(asSearch("What is the best way to learn the piano as an adult?")).toBe("best way learn piano adult")
      expect(asSearch("  ")).toBe("")
    })

    test("choosing pages", () => {
      const chosen = choosePages(
        [
          [
            { url: "https://www.a-site.com/1" },
            { url: "https://shop.a-site.com/2" },
            { url: "https://www.b-site.org/paper.pdf" },
            { url: "https://www.c-site.org/3" },
          ],
          [
            { url: "https://www.youtube.com/watch?v=1" },
            { url: "http://plain-site.com/4" },
            { url: "https://192.168.0.20/5" },
            { url: "https://www.d-site.net/6" },
            { url: "https://en.wikipedia.org/wiki/Heat_pump" },
          ],
        ],
        10,
      )
      expect(chosen.map((item) => item.url)).toEqual([
        "https://www.a-site.com/1",
        "https://www.c-site.org/3",
        "https://www.d-site.net/6",
        "https://en.wikipedia.org/wiki/Heat_pump",
      ])
      expect(choosePages([[{ url: "https://www.a-site.com/1" }, { url: "https://www.b-site.com/2" }]], 1)).toHaveLength(
        1,
      )
    })

    test("citations", () => {
      expect(citedIn("First [2]. Then [1, 3] and [2] again, never [9] or [0].", 3)).toEqual([2, 1, 3])
      const pages = [{ url: "https://a-site.com/" }, { url: "https://b-site.com/" }]
      expect(linked("Yes [1]. Both [1, 2]. Not there [3]. Not a number [x].", pages)).toBe(
        "Yes [[1]](https://a-site.com/). Both [[1]](https://a-site.com/)[[2]](https://b-site.com/). Not there [3]. Not a number [x].",
      )
    })

    test("the map keeps the diagram's own characters out of its text", () => {
      expect(
        mapOf('What is "x" (really)?', [
          { question: "- A [part]: one", answered: true },
          { question: "Two", answered: false },
        ]),
      ).toBe('flowchart TD\n  Q["What is x really ?"]\n  Q --> P1["A part one"]\n  Q -.-> P2["Two - no answer found"]')
    })

    test("more than four parts are stacked beside the question", () => {
      const parts = Array.from({ length: 5 }, (_, index) => ({ question: `Part ${index + 1}`, answered: true }))
      expect(mapOf("Q?", parts).startsWith("flowchart LR\n")).toBe(true)
    })

    test("sources are numbered in the order the answer mentions them", () => {
      const report = writeReport({
        question: "Q?",
        answer: "Third page first [3]. Then the first [1, 3].",
        pages: [
          { url: "https://a-site.com/", title: "A" },
          { url: "https://b-site.com/", title: "B" },
          { url: "https://c-site.com/", title: "C" },
        ],
        parts: [],
        pictures: [],
        searches: ["q"],
        at: AT,
      })
      expect(report).toContain(
        "Third page first [[1]](https://c-site.com/). Then the first [[2]](https://a-site.com/)[[1]](https://c-site.com/).",
      )
      expect(report).toContain(
        "## Sources\n\n1. [C](https://c-site.com/) (c-site.com)\n2. [A](https://a-site.com/) (a-site.com)",
      )
      expect(report).toContain("### Also read\n\n- [B](https://b-site.com/) (b-site.com)")
    })

    test("a report with one page, nothing cited and no pictures", () => {
      const report = writeReport({
        question: "Q?",
        answer: "An answer with no numbers.",
        pages: [{ url: "https://a-site.com/x", title: "A [page]" }],
        parts: [{ question: "Q?", answered: true }],
        pictures: [],
        searches: ["q"],
        at: AT,
      })
      expect(report).toContain("One page was read and 0 are cited.")
      expect(report).toContain("The answer cites none of the pages by number.")
      expect(report).toContain("### Also read\n\n- [A page](https://a-site.com/x) (a-site.com)")
      expect(report).not.toContain("```")
      expect(reportName("  ¿Qué es?  ", AT)).toBe("2026-12-24-qué-es")
      expect(reportName("???", AT)).toBe("2026-12-24-research")
    })
  })

  describe("the tool a conversation calls", () => {
    const tool = (access: WebAccess, run: Parameters<typeof researchTool>[0]["run"]) =>
      researchTool({ access: () => access, run })
    const answer = async (result: ReturnType<ReturnType<typeof tool>["run"]>) => {
      const value = await result
      return typeof value === "string" ? { text: value, failed: false } : { failed: false, ...value }
    }

    test("hands back the report's words, where it is kept, and what to say", async () => {
      const asked: unknown[] = []
      const result = await answer(
        tool("search", async (input) => {
          asked.push(input)
          return {
            status: "done",
            text: "# Q\n\n*Researched.*\n\n```pictures\n[]\n```\n\nThe answer [[1]](https://a-site.com/).\n\n## How the question was split\n\n```mermaid\nmindmap\n```\n\n## Sources\n\n1. [A](https://a-site.com/)",
            data: { file: "/data/research/q.md", read: 5, cited: 2 },
          }
        }).run({ question: "  What is Q?  ", pages: 40 }),
      )
      expect(asked).toEqual([{ question: "What is Q?", pages: 16, maxSubquestions: 4 }])
      expect(result.failed).toBe(false)
      expect(result.text).toContain("5 pages were read and 2 are cited")
      expect(result.text).toContain("\n\nReport: /data/research/q.md\n\n")
      expect(result.text).toContain("The answer [[1]](https://a-site.com/).")
      expect(result.text).not.toContain("```")
      expect(result.text).not.toContain("## Sources")
      // What to do with it comes last, where a small model heeds it most.
      expect(result.text.endsWith("the main finding, and what is uncertain.")).toBe(true)
    })

    test("says why when there is nothing to hand back", async () => {
      const never = async () => {
        throw new Error("must not run")
      }
      expect((await answer(tool("off", never).run({ question: "Q?" }))).text).toContain("switched off")
      expect((await answer(tool("search", never).run({}))).failed).toBe(true)
      const failed = await answer(
        tool("search", async () => ({ status: "failed", error: "The web search found nothing." })).run({
          question: "Q?",
        }),
      )
      expect(failed).toMatchObject({ failed: true })
      expect(failed.text).toContain("The research did not finish: The web search found nothing.")
      const thrown = await answer(
        tool("search", async () => {
          throw new Error("Install a chat model in Models first.")
        }).run({ question: "Q?" }),
      )
      expect(thrown.text).toContain("Install a chat model in Models first.")
    })
  })
})
