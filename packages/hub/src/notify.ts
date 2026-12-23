// Notifications outside the app. On a Mac they go through the system's own `osascript`, which needs nothing
// installed and no permission prompt; the text is passed as arguments, never pasted into the script.

import type { Db } from "./db"
import type { NotificationSettings } from "./api"
import type { createRouter } from "./router"

const SCRIPT = ["on run argv", "display notification (item 2 of argv) with title (item 1 of argv)", "end run"].flatMap(
  (line) => ["-e", line],
)

export function createNotifier(options: {
  readonly db: Db
  readonly router: ReturnType<typeof createRouter>
  /** Replaces the Mac notification, for tests. */
  readonly send?: (title: string, body: string) => void
}) {
  const setting = options.db.setting<NotificationSettings>("notifications", { mac: true })

  const post = (title: string, body: string) => {
    if (options.send) return options.send(title, body)
    if (process.platform !== "darwin") return
    Bun.spawn(["osascript", ...SCRIPT, "--", title, body.slice(0, 240)], { stdout: "ignore", stderr: "ignore" })
  }

  options.router.get("/settings/notifications", () => setting.get())
  options.router.put("/settings/notifications", async ({ body }) => {
    const input = await body<Partial<NotificationSettings>>()
    setting.set({ ...setting.get(), ...(typeof input.mac === "boolean" ? { mac: input.mac } : {}) })
    return setting.get()
  })

  return {
    /** Shows a notification on the Mac, unless the user turned that off. Never throws. */
    send(title: string, body: string) {
      if (!setting.get().mac) return
      Promise.resolve()
        .then(() => post(title, body))
        .catch(() => undefined)
    },
  }
}
