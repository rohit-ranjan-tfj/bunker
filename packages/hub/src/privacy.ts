// What may leave this Mac. One stored setting, read by everything that could reach the network: the model
// library, and the agents' web tools.

import type { Privacy, PrivacyInfo, SearchService, WebAccess } from "./api"
import type { Db } from "./db"
import { HttpError, type createRouter } from "./router"

const WEB: readonly WebAccess[] = ["off", "ask", "search", "allow"]
const isWeb = (value: unknown): value is WebAccess => WEB.some((item) => item === value)

/**
 * Search services the harness can use with no account and no key. The first is the default: it reads a plain
 * results page and sends only the query.
 */
export const searchServices: readonly SearchService[] = [
  { id: "duckduckgo", name: "DuckDuckGo", summary: "Reads the plain results page. No account." },
  { id: "exa", name: "Exa", summary: "A search service made for AI assistants. Free use is limited." },
  { id: "tavily", name: "Tavily", summary: "A search service made for AI assistants. Free use is limited." },
]

export const defaults: Privacy = { offline: false, web: "search", search: "duckduckgo" }

export function createPrivacy(options: {
  db: Db
  router: ReturnType<typeof createRouter>
  changed: () => Promise<void>
}) {
  const stored = options.db.setting<Partial<Privacy>>("privacy", {})
  const get = (): Privacy => ({ ...defaults, ...stored.get() })

  function check(patch: Partial<Record<keyof Privacy, unknown>>): Partial<Privacy> {
    if ("offline" in patch && typeof patch.offline !== "boolean")
      throw new HttpError(400, "offline must be true or false.", "setting")
    if ("web" in patch && !isWeb(patch.web))
      throw new HttpError(400, `web must be one of ${WEB.join(", ")}.`, "setting")
    if ("search" in patch && !searchServices.some((service) => service.id === patch.search))
      throw new HttpError(400, "That search service is not one Bunker knows.", "setting")
    return {
      ...(typeof patch.offline === "boolean" ? { offline: patch.offline } : {}),
      ...(isWeb(patch.web) ? { web: patch.web } : {}),
      ...(typeof patch.search === "string" ? { search: patch.search } : {}),
    }
  }

  const info = (): PrivacyInfo => ({ ...get(), services: searchServices })

  options.router.get("/settings/privacy", info)
  options.router.put("/settings/privacy", async ({ body }) => {
    const before = get()
    stored.set({ ...before, ...check(await body<Partial<Record<keyof Privacy, unknown>>>()) })
    const after = get()
    // The agents' permissions are part of the harness config, so it is written again when the answer changes.
    if (web(before) !== web(after) || before.search !== after.search) await options.changed()
    return info()
  })

  return {
    get,
    offline: () => get().offline,
    /** What agents may do on the web right now. The offline lock wins over the web setting. */
    web: () => web(get()),
    search: () => get().search,
  }
}

export const web = (privacy: Privacy): WebAccess => (privacy.offline ? "off" : privacy.web)
