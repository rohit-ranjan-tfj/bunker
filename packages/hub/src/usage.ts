// What the models on this Mac have been used for: a tally per day, per model and per kind of work.
//
// Nothing of what was said is kept here, only counts: requests, words in and out (as tokens), and time. It is
// for the user's own curiosity ("which model do I actually use?") and for choosing what to keep installed.

import type { UsageInfo, UsageRow } from "./api"
import type { Db } from "./db"
import type { createRouter } from "./router"

/** One request, as the gateway reports it. */
export type Served = {
  readonly model: string
  readonly ok: boolean
  readonly promptTokens: number
  readonly completionTokens: number
  readonly waitMs: number
  readonly totalMs: number
  readonly at: number
  readonly kind?: string
  readonly agent?: string
}

type Tally = UsageRow & { readonly day: string; readonly model: string; readonly work: string }

const DAY_MS = 86_400_000
/** Days of history kept. */
const KEEP_DAYS = 400
const MOST_DAYS = 366

/** The day on this Mac's clock, as 2026-12-24. */
export function dayOf(at: number) {
  const date = new Date(at)
  const two = (value: number) => String(value).padStart(2, "0")
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`
}

/**
 * What a request was for. Conversations are named by their pane; the small jobs done on their behalf (naming a
 * conversation, shortening a long one) are counted together; anything else came from Bunker's own features,
 * such as swarms, the arena and search.
 */
export function workOf(served: Pick<Served, "kind" | "agent">) {
  if (served.kind === "title" || served.kind === "compaction" || served.agent === "summary") return "housekeeping"
  if (served.agent === "chat" || served.agent === "work" || served.agent === "code" || served.agent === "maintain")
    return served.agent
  if (served.agent === "explore") return "work"
  // The everyday answers collected before a model is taught the user's voice.
  if (served.agent === "personal") return "voice"
  return "features"
}

const empty: UsageRow = { requests: 0, failed: 0, promptTokens: 0, completionTokens: 0, busyMs: 0 }

const add = (a: UsageRow, b: UsageRow): UsageRow => ({
  requests: a.requests + b.requests,
  failed: a.failed + b.failed,
  promptTokens: a.promptTokens + b.promptTokens,
  completionTokens: a.completionTokens + b.completionTokens,
  busyMs: a.busyMs + b.busyMs,
})

export function createUsage(options: {
  readonly db: Db
  readonly router: ReturnType<typeof createRouter>
  /** The name shown for a model id, when it is still installed. */
  readonly name?: (id: string) => Promise<string | undefined> | string | undefined
  readonly now?: () => number
}) {
  const records = options.db.records<Tally>("usage")
  const now = options.now ?? Date.now

  // Old days go at start, so the table cannot grow without end.
  const oldest = dayOf(now() - KEEP_DAYS * DAY_MS)
  records
    .list()
    .filter((tally) => tally.day < oldest)
    .forEach((tally) => records.remove(`${tally.day}|${tally.model}|${tally.work}`))

  function record(served: Served) {
    const day = dayOf(served.at)
    const work = workOf(served)
    const key = `${day}|${served.model}|${work}`
    const before = records.get(key) ?? { ...empty, day, model: served.model, work }
    records.put(key, {
      ...before,
      ...add(before, {
        requests: 1,
        failed: served.ok ? 0 : 1,
        promptTokens: served.promptTokens,
        completionTokens: served.completionTokens,
        // Waiting for a model to load is not the model working.
        busyMs: Math.max(0, served.totalMs - served.waitMs),
      }),
    })
  }

  async function info(days: number): Promise<UsageInfo> {
    const span = Math.min(Math.max(Math.round(days) || 30, 1), MOST_DAYS)
    const today = now()
    const wanted = Array.from({ length: span }, (_, index) => dayOf(today - (span - 1 - index) * DAY_MS))
    const first = wanted[0]
    const all = records.list()
    const inside = all.filter((tally) => tally.day >= first && tally.day <= wanted[wanted.length - 1])
    const group = (key: (tally: Tally) => string) =>
      inside.reduce(
        (found, tally) => found.set(key(tally), add(found.get(key(tally)) ?? empty, tally)),
        new Map<string, UsageRow>(),
      )
    const byDay = group((tally) => tally.day)
    const byModel = group((tally) => tally.model)
    const byWork = group((tally) => tally.work)
    const size = (row: UsageRow) => row.promptTokens + row.completionTokens
    const models = await Promise.all(
      [...byModel].map(async ([id, row]) => ({
        id,
        name: (await options.name?.(id)) ?? id.split("/").at(-1) ?? id,
        ...row,
      })),
    )
    return {
      days: wanted.map((day) => ({ day, ...(byDay.get(day) ?? empty) })),
      models: models.toSorted((a, b) => size(b) - size(a)),
      work: [...byWork].map(([work, row]) => ({ work, ...row })).toSorted((a, b) => size(b) - size(a)),
      total: inside.reduce<UsageRow>(add, empty),
      since: all.reduce<string | undefined>(
        (least, tally) => (least && least < tally.day ? least : tally.day),
        undefined,
      ),
    }
  }

  options.router.get("/usage", ({ url }) => info(Number(url.searchParams.get("days") ?? 30)))

  options.router.delete("/usage", () => {
    records.list().forEach((tally) => records.remove(`${tally.day}|${tally.model}|${tally.work}`))
    return { ok: true }
  })

  return { record, info }
}

export type UsageStore = ReturnType<typeof createUsage>
