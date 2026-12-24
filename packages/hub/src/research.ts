// Web research: a question goes in, and a report that cites the pages it was written from comes out.
//
// It is a swarm template, so a run shows on the Swarms board, can be scheduled for the night, and lands in the
// Inbox like any other swarm. The steps: the model plans a few searches; Bunker runs them and reads the pages
// they find; then the research swarm answers the question from those pages, one part to an agent, each fact
// with the number of its page; and Bunker puts the answer, a map of the parts, the pictures the pages name as
// their own and the list of sources into one document.
//
// Starting a run is the user's go-ahead to open the pages the searches find. As everywhere in Bunker, only
// search words and page addresses go out, each page is opened under its site's rules for programs, and a site
// that turns Bunker away is left out.

import { defineTemplate, SwarmError, templates, type JsonSchema, type Template } from "@bunker/swarm"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import type { WebAccess } from "./api"
import type { FoundPicture } from "./found"
import type { Look } from "./picture-look"
import type { HubTool } from "./tools/server"
import { ownerOf, publicAddress } from "./web-open"
import type { PagePicture } from "./web-pictures"
import type { ReadPage } from "./web-read"

export type ResearchInput = { question: string; pages: number; maxSubquestions: number }

export type ResearchWeb = {
  /** What agents may do on the web right now. */
  readonly access: () => WebAccess
  /** The pages an ordinary web search finds, best first. Nothing when the search fails or asks for a human. */
  readonly search: (query: string) => Promise<readonly { url: string; title?: string }[] | undefined>
  /** Opens one page and reads it, giving up at `until`. */
  readonly read: (address: string, until: number) => Promise<ReadPage | undefined>
  /** Fetches a picture a page names and keeps it where the app can show it. */
  readonly picture?: (picture: PagePicture) => Promise<FoundPicture | undefined>
  /** Shows pictures to the model in memory, when it can see. */
  readonly look?: Look
  /** Where reports are kept. */
  readonly folder: string
  readonly now?: () => number
  readonly sleep?: (ms: number) => Promise<unknown>
}

/** Searches one run makes at most. */
const SEARCHES = 4
/** How long one run spends opening pages. */
const PATIENCE = 15_000
/** A pause between searches: the search page is made for people, who do not ask four things in one second. */
const BETWEEN = 700
/** Pictures in one report at most. */
const PICTURES = 3
/** Addresses that are not pages of text: files, and sites that are video or need a sign-in to read. */
const NOT_READ = /\.(pdf|docx?|pptx?|xlsx?|zip|mp4|mp3|png|jpe?g|gif)$/i
const NOT_PAGES = new Set([
  "youtube",
  "youtu",
  "facebook",
  "instagram",
  "tiktok",
  "twitter",
  "x",
  "pinterest",
  "linkedin",
])

const QUERIES: JsonSchema = {
  type: "object",
  properties: { queries: { type: "array", items: { type: "string" }, minItems: 1 } },
  required: ["queries"],
}

const searcherSystem = (most: number) =>
  [
    `Write at most ${most} web searches that together would find what is needed to answer the question.`,
    "Each search is a few key words, as a person would type them into a search engine, not a sentence.",
    "Make them different from one another: each should look for a different part of the answer.",
    "Never put a person's private details in a search.",
    "Reply with only JSON in this shape:",
    '{"queries": ["...", "..."]}',
  ].join("\n")

const oneLine = (text: string, most: number) => {
  const line = text.replace(/\s+/g, " ").trim()
  return line.length > most ? `${line.slice(0, most - 1).trimEnd()}…` : line
}

/** The question as a search of its own, for when the model planned none: its words, without the small ones. */
export function asSearch(question: string) {
  const words = question
    .replace(/[^\p{L}\p{N}\s.'-]/gu, " ")
    .split(/\s+/)
    .filter(
      (word) =>
        word.length > 2 && !/^(the|and|for|are|what|which|how|does|did|was|were|with|from|that|this)$/i.test(word),
    )
  return words.slice(0, 10).join(" ")
}

/**
 * The pages to read: the best of every search in turn, one page to a site, so no one site or one search decides
 * the answer.
 */
export function choosePages(found: readonly (readonly { url: string; title?: string }[])[], most: number) {
  const longest = Math.max(0, ...found.map((list) => list.length))
  const turns = Array.from({ length: longest }).flatMap((_, index) =>
    found.flatMap((list) => list.slice(index, index + 1)),
  )
  const usable = turns.filter((result) => {
    const url = publicAddress(result.url)
    return url && !NOT_READ.test(url.pathname) && !NOT_PAGES.has(ownerOf(url.hostname))
  })
  return usable
    .filter(
      (result, index) =>
        usable.findIndex((other) => ownerOf(new URL(other.url).hostname) === ownerOf(new URL(result.url).hostname)) ===
        index,
    )
    .slice(0, most)
}

/** Text safe to put in a box of a diagram: no characters that mean something to the diagram's own language. */
const nodeText = (text: string, most = 90) =>
  oneLine(text.replace(/[^\p{L}\p{N}\s.,?'%-]/gu, " "), most).replace(/^[-\s]+/, "") || "…"

/**
 * A diagram of how the question was split, drawn by the app from this text: the question, an arrow to each part,
 * and a dotted arrow to a part the pages had no answer for. Up to four parts sit side by side under the
 * question; more than that would be too small to read, so they are stacked beside it.
 */
export function mapOf(question: string, parts: readonly { question: string; answered: boolean }[]) {
  return [
    parts.length > 4 ? "flowchart LR" : "flowchart TD",
    `  Q["${nodeText(question, 120)}"]`,
    ...parts.map((part, index) =>
      part.answered
        ? `  Q --> P${index + 1}["${nodeText(part.question)}"]`
        : `  Q -.-> P${index + 1}["${nodeText(part.question)} - no answer found"]`,
    ),
  ].join("\n")
}

/** The numbers of the sources a text cites, in the order they first appear: `[2]`, `[1, 3]`. */
export function citedIn(text: string, count: number) {
  const numbers = Array.from(text.matchAll(/\[(\d+(?:\s*[,;]\s*\d+)*)\]/g)).flatMap((match) =>
    match[1].split(/[,;]/).map((part) => Number.parseInt(part.trim(), 10)),
  )
  return numbers.filter((number, index) => number >= 1 && number <= count && numbers.indexOf(number) === index)
}

/**
 * The text with each citation made a link to its page. `shown` gives the number a reader sees for a page: the
 * agents number pages as they were read, and a report numbers them as it mentions them.
 */
export const linked = (text: string, pages: readonly { url: string }[], shown: (number: number) => number = (n) => n) =>
  text.replace(/\[(\d+(?:\s*[,;]\s*\d+)*)\]/g, (whole, inner: string) => {
    const numbers = inner.split(/[,;]/).map((part) => Number.parseInt(part.trim(), 10))
    if (numbers.some((number) => !pages[number - 1])) return whole
    return numbers.map((number) => `[[${shown(number)}]](${pages[number - 1].url})`).join("")
  })

const titled = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

const linkText = (text: string) => oneLine(text, 110).replace(/[[\]]/g, "")

export type Report = {
  readonly question: string
  /** The answer as the swarm wrote it, citing pages by number. */
  readonly answer: string
  readonly pages: readonly { url: string; title: string }[]
  readonly parts: readonly { question: string; answered: boolean }[]
  readonly pictures: readonly FoundPicture[]
  readonly searches: readonly string[]
  readonly at: number
}

/** The report as one Markdown document. The app draws the `pictures` and `mermaid` blocks in place. */
export function writeReport(report: Report) {
  const cited = citedIn(report.answer, report.pages.length)
  const others = report.pages.map((_, index) => index + 1).filter((number) => !cited.includes(number))
  const site = (url: string) => new URL(url).hostname.replace(/^www\./, "")
  const source = (number: number) => {
    const page = report.pages[number - 1]
    return `[${linkText(page.title)}](${page.url}) (${site(page.url)})`
  }
  // Sources are numbered in the order the answer first mentions them, so the list reads 1, 2, 3.
  const shown = (number: number) => cited.indexOf(number) + 1
  const day = new Date(report.at).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })
  const read = report.pages.length
  return [
    `# ${titled(oneLine(report.question, 140))}`,
    `*Researched on the web on ${day}. ${read === 1 ? "One page was" : `${read} pages were`} read and ${cited.length} ${cited.length === 1 ? "is" : "are"} cited. A small model on this Mac wrote this from those pages, so check what matters against the sources.*`,
    ...(report.pictures.length > 0
      ? [
          `\`\`\`pictures\n${JSON.stringify(
            report.pictures.map((picture) => ({
              file: picture.file,
              title: picture.title,
              source: picture.source,
              credit: picture.credit,
              seen: picture.seen,
            })),
            null,
            1,
          )}\n\`\`\``,
        ]
      : []),
    linked(report.answer.trim(), report.pages, shown),
    ...(report.parts.length > 1
      ? ["## How the question was split", `\`\`\`mermaid\n${mapOf(report.question, report.parts)}\n\`\`\``]
      : []),
    "## Sources",
    cited.length > 0
      ? cited.map((number) => `${shown(number)}. ${source(number)}`).join("\n")
      : "The answer cites none of the pages by number.",
    ...(others.length > 0 ? ["### Also read", others.map((number) => `- ${source(number)}`).join("\n")] : []),
    `Searches made: ${report.searches.map((query) => `"${query}"`).join(", ")}.`,
  ].join("\n\n")
}

/** A file name for a report: the day, then the first words of the question. */
export function reportName(question: string, at: number) {
  const day = new Date(at).toISOString().slice(0, 10)
  const words = question
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(" ")
    .filter(Boolean)
    .slice(0, 8)
    .join("-")
    .slice(0, 60)
  return `${day}-${words || "research"}`
}

const sleeping = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** The template the Swarms pane offers as "Web research". */
export function webResearch(web: ResearchWeb): Template {
  const answer = templates.find((template) => template.name === "research")
  const now = web.now ?? Date.now
  const pause = web.sleep ?? sleeping

  return defineTemplate<ResearchInput>({
    name: "webResearch",
    title: "Web research",
    description:
      "Searches the web, reads the pages it finds, and writes a report that cites them. Takes a few minutes; needs the web switched on in Settings.",
    fields: [
      { name: "question", label: "Question", type: "longtext", required: true },
      {
        name: "pages",
        label: "Pages to read",
        type: "integer",
        required: false,
        default: 8,
        min: 3,
        max: 16,
        help: "More pages take longer and give the answer more to stand on.",
      },
      { name: "maxSubquestions", label: "Sub-questions", type: "integer", required: false, default: 4, min: 1, max: 6 },
    ],
    shape: (input) => [1, 1, input.maxSubquestions, 1],

    async run(ctx) {
      const input = ctx.input
      const question = input.question.trim()
      if (web.access() === "off")
        throw new SwarmError(
          "Looking things up on the web is switched off in Settings, so there are no pages to read.",
          "invalid_input",
        )
      if (!answer) throw new SwarmError("The research template is missing.", "unknown_template")
      ctx.stages(["searches", "plan", "research", "synthesize"])

      const system = searcherSystem(SEARCHES)
      const tokens = ctx.replyTokens(200)
      const planned = await ctx.agent<{ queries: string[] }>("searches", "search planner", {
        system,
        user: `Question:\n${oneLine(question, Math.max(200, ctx.room(tokens, system) * 3))}`,
        schema: QUERIES,
        maxTokens: tokens,
        temperature: 0.3,
        label: "searcher",
      })
      // The model's searches are a help, not a need: the question's own words are always searched too.
      const wanted = [...(planned.ok ? planned.data.queries : []), asSearch(question)]
        .map((query) => oneLine(query.replace(/["“”]/g, ""), 120))
        .filter(Boolean)
      const searches = wanted
        .filter((query, index) => wanted.findIndex((other) => other.toLowerCase() === query.toLowerCase()) === index)
        .slice(0, SEARCHES)

      // One after another: the search page is made for people.
      const found = await searches.reduce<Promise<{ url: string; title?: string }[][]>>(
        async (earlier, query, index) => {
          const lists = await earlier
          if (index > 0) await pause(BETWEEN)
          return [...lists, [...((await web.search(query).catch(() => undefined)) ?? [])]]
        },
        Promise.resolve([]),
      )
      // A few more than wanted are opened, since some sites turn programs away.
      const chosen = choosePages(found, input.pages + Math.ceil(input.pages / 2))
      if (chosen.length === 0)
        throw new SwarmError(
          "The web search found nothing for this question. It may be busy: try again in a few minutes.",
          "quorum",
        )
      const until = now() + PATIENCE
      const opened = await Promise.all(chosen.map((result) => web.read(result.url, until).catch(() => undefined)))
      const pages = opened.flatMap((page) => page ?? []).slice(0, input.pages)
      if (pages.length === 0)
        throw new SwarmError(
          `None of the ${chosen.length} pages the search found could be read: their sites turned Bunker away or sent no text.`,
          "quorum",
        )

      const written = await answer.run(ctx, {
        question,
        sources: pages.map((page, index) => ({ id: String(index + 1), title: page.title, text: page.text })),
        maxSubquestions: input.maxSubquestions,
      })
      const parts = readParts(written.data)

      // The pictures of the pages the answer leans on, most cited first.
      const cited = citedIn(written.text, pages.length)
      const named = [...cited, ...pages.map((_, index) => index + 1).filter((number) => !cited.includes(number))]
        .flatMap((number) => pages[number - 1].picture ?? [])
        .slice(0, PICTURES + 2)
      const kept = (await Promise.all(named.map((picture) => web.picture?.(picture).catch(() => undefined)))).flatMap(
        (picture) => picture ?? [],
      )
      const seen =
        kept.length > 0
          ? await web.look?.(
              oneLine(question, 200),
              kept.map((picture) => picture.file),
            )
          : undefined
      // A title card says nothing a reader of the report does not already have in words.
      const pictures = kept
        .map((picture, index) => ({ ...picture, seen: seen?.[index]?.shows, words: seen?.[index]?.words === true }))
        .filter((picture) => !picture.words)
        .map(({ words: _, ...picture }) => picture)
        .slice(0, PICTURES)

      const text = writeReport({
        question,
        answer: written.text,
        pages: pages.map((page) => ({ url: page.url, title: page.title })),
        parts,
        pictures,
        searches,
        at: now(),
      })
      const file = path.join(web.folder, `${reportName(question, now())}.md`)
      const saved = await mkdir(web.folder, { recursive: true })
        .then(() => Bun.write(file, `${text}\n`))
        .then(
          () => true,
          () => false,
        )
      return {
        text,
        data: {
          ...(saved ? { file } : {}),
          searches,
          read: pages.length,
          cited: cited.length,
          pictures: pictures.length,
          sources: pages.map((page) => ({ url: page.url, title: page.title })),
        },
      }
    },
  })
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** How the research swarm split the question, from what it reports about itself. */
function readParts(data: unknown) {
  const listed = isRecord(data) && Array.isArray(data.subquestions) ? data.subquestions : []
  return listed.flatMap((item) =>
    isRecord(item) && typeof item.question === "string"
      ? [{ question: item.question, answered: item.answered === true }]
      : [],
  )
}

/** What the report says, without the blocks the app draws and without the list of sources. */
const prose = (report: string) =>
  report
    .replace(/```(?:pictures|mermaid)\n[\s\S]*?\n```\n*/g, "")
    .replace(/\n## How the question was split[\s\S]*$/, "")
    .replace(/\n## Sources[\s\S]*$/, "")
    .trim()

/** The tool a conversation calls: it starts a run, waits for it, and hands the report back. */
export function researchTool(options: {
  readonly access: () => WebAccess
  /** Starts a web research run and waits until it has ended. */
  readonly run: (input: ResearchInput) => Promise<{ status: string; text?: string; data?: unknown; error?: string }>
}): HubTool {
  return {
    name: "research",
    description:
      "Research a question on the web in depth: it runs several searches, reads the pages they find and writes a report that cites its sources. It takes a few minutes. Use it when the user asks for research or a report, wants options compared, or asks something that needs several sources. For one quick fact use websearch.",
    parameters: {
      type: "object",
      properties: {
        question: {
          type: "string",
          description: "The whole question, in a sentence or two, with what the user wants to know.",
        },
        pages: { type: "integer", minimum: 3, maximum: 16, description: "How many pages to read. Default 8." },
      },
      required: ["question"],
    },
    async run(args) {
      const question = typeof args.question === "string" ? args.question.trim().slice(0, 2000) : ""
      if (!question) return { text: "Give the question to research in question.", failed: true }
      if (options.access() === "off")
        return {
          text: "Looking things up on the web is switched off in Bunker's settings, so nothing can be researched. Tell the user that.",
          failed: true,
        }
      const wanted = typeof args.pages === "number" ? Math.round(args.pages) : Number.parseInt(String(args.pages), 10)
      const pages = Number.isFinite(wanted) ? Math.min(Math.max(wanted, 3), 16) : 8
      const done = await options.run({ question, pages, maxSubquestions: 4 }).catch((cause: unknown) => ({
        status: "failed",
        text: undefined,
        data: undefined,
        error: cause instanceof Error ? cause.message : String(cause),
      }))
      if (done.status !== "done" || !done.text)
        return {
          text: `The research did not finish: ${done.error ?? "it was stopped"}. Tell the user that.`,
          failed: true,
        }
      const data = isRecord(done.data) ? done.data : {}
      const file = typeof data.file === "string" ? data.file : undefined
      // The instruction comes last: a small model follows what it read most recently.
      return [
        `Research finished: ${data.read ?? "several"} pages were read and ${data.cited ?? "some"} are cited.`,
        ...(file ? [`Report: ${file}`] : []),
        prose(done.text).slice(0, 6000),
        "The user is already reading that report in the conversation, in full, with its sources and pictures. Do not repeat it, do not list sources, and add nothing that is not in it. Reply with two or three sentences only: the main finding, and what is uncertain.",
      ].join("\n\n")
    },
  }
}
