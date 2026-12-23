// The inbox: what happened while the user was not looking. Reminders that came due, results of tasks that ran
// by themselves, and what went wrong. Kept in Bunker's own database, newest first.

import { randomUUID } from "node:crypto"
import type { HubEvent, InboxInfo, InboxItem } from "./api"
import type { Db } from "./db"
import { invalid, notFound, type createRouter } from "./router"

export type InboxOptions = {
  readonly db: Db
  readonly router: ReturnType<typeof createRouter>
  readonly emit: (event: HubEvent) => void
  /** Shows something outside the app: a notification on the Mac. */
  readonly notify?: (title: string, body: string) => void
  readonly now?: () => number
}

/** Read items beyond this many are dropped, oldest first. Unread ones are never dropped. */
const KEEP = 400

export function createInbox(options: InboxOptions) {
  const records = options.db.records<InboxItem>("inbox")
  const now = options.now ?? Date.now

  const list = () => records.list().toSorted((a, b) => b.at - a.at)
  const info = (): InboxInfo => {
    const items = list()
    return { items, unread: items.filter((item) => !item.read).length }
  }
  const changed = (arrived?: InboxItem) =>
    options.emit({ type: "inbox.updated", unread: info().unread, ...(arrived ? { arrived } : {}) })

  /** Puts something in the inbox and tells the app and the Mac. */
  function add(input: Omit<InboxItem, "id" | "at" | "read">): InboxItem {
    const item: InboxItem = { ...input, id: randomUUID(), at: now(), read: false }
    records.put(item.id, item)
    list()
      .filter((old) => old.read)
      .slice(KEEP)
      .forEach((old) => records.remove(old.id))
    changed(item)
    options.notify?.(
      item.kind === "reminder" ? "Reminder" : item.kind === "failure" ? "A task did not finish" : "A task finished",
      item.title,
    )
    return item
  }

  options.router.get("/inbox", info)

  options.router.post("/inbox/read", async ({ body }) => {
    const input = await body<{ id?: string; all?: boolean; read?: boolean }>()
    const read = input.read !== false
    const targets = input.all ? list() : [records.get(input.id ?? "") ?? notFound("That item")]
    targets.filter((item) => item.read !== read).forEach((item) => records.put(item.id, { ...item, read }))
    changed()
    return info()
  })

  options.router.delete("/inbox", async ({ body }) => {
    const input = await body<{ id?: string; read?: boolean }>()
    if (!input.id && !input.read) invalid("Say which item to remove.")
    // `read: true` clears everything that has been read.
    const targets = input.id ? [records.get(input.id) ?? notFound("That item")] : list().filter((item) => item.read)
    targets.forEach((item) => records.remove(item.id))
    changed()
    return info()
  })

  return { add, info, list }
}

export type Inbox = ReturnType<typeof createInbox>
