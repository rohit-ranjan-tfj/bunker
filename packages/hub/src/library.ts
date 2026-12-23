// The model library inside the hub: finding models on Hugging Face, downloading them, and removing them.
//
// This is the only part of Bunker that reaches the internet by itself, and only when the user searches or
// downloads. With the offline lock on, every route here that would leave the machine refuses.

import { namedSize, plan, type Machine } from "@bunker/governor/fit"
import { recommend } from "@bunker/governor/recommend"
import { createDownloads, createHub, createStore, format, HubError, StoreError, variants } from "@bunker/library"
import type { RepoInfo, RepoSummary, Variant } from "@bunker/library"
import path from "node:path"
import type { CatalogEntry, HubEvent, ModelFormat, RemoteRepo, RemoteVariant, SearchResult } from "./api"
import type { Db } from "./db"
import type { Home } from "./home"
import { catalog } from "./catalog"
import { HttpError, invalid, type createRouter } from "./router"

/** Publishers whose uploads are shown without a caution: the conversion groups and the model authors. */
export const knownPublishers = new Set(
  [
    "mlx-community",
    "mflux-community",
    "unsloth",
    "bartowski",
    "lmstudio-community",
    "Qwen",
    "google",
    "meta-llama",
    "microsoft",
    "mistralai",
    "allenai",
    "openai",
    "black-forest-labs",
    "deepseek-ai",
    "ibm-granite",
    "nvidia",
    "apple",
    "HuggingFaceTB",
    "LiquidAI",
    "Tongyi-MAI",
    "hexgrad",
  ].map((name) => name.toLowerCase()),
)

const isKnown = (repo: string) => knownPublishers.has((repo.split("/")[0] ?? "").toLowerCase())

export type LibraryOptions = {
  readonly home: Home
  readonly db: Db
  readonly machine: Machine
  readonly reserveBytes: number
  readonly emit: (event: HubEvent) => void
  readonly router: ReturnType<typeof createRouter>
  /** True while the offline lock is on: every route here that would leave the machine refuses. */
  readonly offline: () => boolean
  /** Called when the set of installed models changed. */
  readonly changed: () => Promise<void>
  /** Called before a model's files are deleted, so a loaded model can be unloaded first. */
  readonly beforeRemove: (installedID: string) => Promise<void>
  /** A different Hugging Face address and fetch, for tests. */
  readonly endpoint?: string
  readonly fetch?: typeof fetch
}

export function createLibrary(options: LibraryOptions) {
  const store = createStore({ root: options.home.models })
  const hf = createHub({ endpoint: options.endpoint, fetch: options.fetch })
  const downloads = createDownloads({
    stateFile: path.join(options.home.state, "downloads.json"),
    hub: hf,
    fetch: options.fetch,
    reserveBytes: options.reserveBytes,
  })
  const settled = new Set<string>()
  const unsubscribe = downloads.subscribe((download) => {
    options.emit({ type: "downloads.updated", download })
    if (download.status !== "done" || settled.has(download.id)) return
    settled.add(download.id)
    void options.changed().catch(() => undefined)
  })

  function online() {
    if (options.offline())
      throw new HttpError(403, "The offline lock is on. Turn it off in Settings to search or download.", "offline")
  }

  /** Errors from Hugging Face become answers the UI can show as they are. */
  const remote = <Value>(work: Promise<Value>) =>
    work.catch((cause: unknown) => {
      if (cause instanceof HubError)
        throw new HttpError(cause.status === 0 ? 503 : cause.status === 404 ? 404 : 502, cause.message, "huggingface")
      throw cause
    })

  function guessFormat(repo: RepoSummary): ModelFormat {
    if (repo.tags.includes("mflux") || repo.library === "mflux") return "mflux"
    if (repo.tags.includes("gguf") || repo.library === "gguf") return "gguf"
    if (repo.tags.includes("mlx") || repo.library === "mlx") return "mlx"
    return "other"
  }

  async function describeVariant(info: RepoInfo, variant: Variant): Promise<RemoteVariant> {
    const installed = await store.list()
    const first = variant.files[0]?.path
    const here = installed.some(
      (item) =>
        item.repo === info.id &&
        (variant.format !== "gguf" || (first !== undefined && path.basename(item.path) === path.basename(first))),
    )
    const active = downloads
      .list()
      .find(
        (download) =>
          download.repo === info.id &&
          download.variant === variant.id &&
          download.status !== "done" &&
          download.status !== "cancelled",
      )
    const kind =
      variant.format === "mflux" || info.pipeline === "text-to-image" || info.pipeline === "image-to-image"
        ? "image"
        : info.pipeline === "sentence-similarity" || info.pipeline === "feature-extraction"
          ? "embedding"
          : info.pipeline === "automatic-speech-recognition" || info.pipeline === "text-to-speech"
            ? "audio"
            : "chat"
    // The name is all there is to go on before a download: it tells a mixture-of-experts model, which stays
    // usable from disk, from a dense one of the same size, which does not.
    const facts = { id: `${info.id}:${variant.id}`, kind, weightsBytes: variant.bytes, ...namedSize(info.id) } as const
    const planned = recommend(facts, options.machine)
    // One shape for every size, so the figures can be compared down the list. A variant too large for it
    // is shown at the context it would really get.
    const shown = { ...planned.shape, contextTokens: Math.min(planned.shape.contextTokens, 16384) }
    return {
      id: variant.id,
      label: variant.label,
      format: variant.format,
      quant: variant.quant,
      bits: variant.bits,
      bytes: variant.bytes,
      files: variant.files.length,
      companions: variant.companions.map((file) => ({ path: file.path, bytes: file.size })),
      fit: planned.plan.fit,
      estimateBytes: plan(facts, shown, options.machine).estimate.totalBytes,
      contextTokens: shown.contextTokens,
      installed: here,
      downloadID: active?.id,
    }
  }

  const router = options.router

  router.get("/library/catalog", async (): Promise<CatalogEntry[]> => {
    const installed = await store.list()
    return catalog.map((entry) => ({ ...entry, installed: installed.some((item) => item.repo === entry.repo) }))
  })

  router.get("/library/search", async ({ url }): Promise<SearchResult[]> => {
    online()
    const query = (url.searchParams.get("q") ?? "").trim()
    if (!query) return []
    const wanted = url.searchParams.get("format") ?? "all"
    const sort = url.searchParams.get("sort") === "recent" ? "lastModified" : "downloads"
    const filters = wanted === "mlx" || wanted === "gguf" ? [wanted] : ["mlx", "gguf"]
    const found = await remote(Promise.all(filters.map((filter) => hf.search({ query, filter, limit: 24, sort }))))
    const installed = await store.list()
    const unique = [...new Map(found.flat().map((repo) => [repo.id, repo])).values()]
    return unique
      .map((repo) => ({
        id: repo.id,
        author: repo.author,
        downloads: repo.downloads,
        likes: repo.likes,
        lastModified: repo.lastModified,
        gated: repo.gated,
        format: guessFormat(repo),
        known: isKnown(repo.id),
        installed: installed.some((item) => item.repo === repo.id),
      }))
      .toSorted((a, b) =>
        sort === "lastModified" ? b.lastModified.localeCompare(a.lastModified) : b.downloads - a.downloads,
      )
  })

  router.get("/library/repo", async ({ url }): Promise<RemoteRepo> => {
    online()
    const id = url.searchParams.get("id") ?? ""
    if (!/^[\w.-]+\/[\w.-]+$/.test(id)) invalid("Give a repository as owner/name.")
    const info = await remote(hf.info(id))
    return {
      id: info.id,
      author: info.author,
      downloads: info.downloads,
      likes: info.likes,
      lastModified: info.lastModified,
      gated: info.gated,
      license: info.license,
      format: format(info),
      known: isKnown(info.id),
      variants: await Promise.all(variants(info).map((variant) => describeVariant(info, variant))),
    }
  })

  router.get("/library/downloads", () => downloads.list())

  router.post("/library/downloads", async ({ body }) => {
    online()
    const input = await body<{ repo?: string; variant?: string; companions?: string[] }>()
    if (!input.repo || !/^[\w.-]+\/[\w.-]+$/.test(input.repo)) invalid("Give a repository as owner/name.")
    const info = await remote(hf.info(input.repo))
    const available = variants(info)
    const variant = available.find((item) => item.id === input.variant) ?? (input.variant ? undefined : available[0])
    if (!variant) invalid("That repository has no such variant.")
    if (info.gated) throw new HttpError(403, "This model needs a licence accepted on Hugging Face first.", "gated")
    const extras = variant.companions.filter((file) => input.companions?.includes(file.path))
    return Promise.resolve()
      .then(() =>
        downloads.enqueue({
          repo: info.id,
          // The commit, not the branch: a repository updated between pause and resume must not mix versions.
          revision: info.sha ?? "main",
          variant: variant.id,
          files: [...variant.files, ...extras],
          dest: store.dest({ repo: info.id, format: variant.format }),
        }),
      )
      .catch((cause: unknown) => {
        throw new HttpError(409, cause instanceof Error ? cause.message : String(cause), "download")
      })
  })

  const act = (name: "pause" | "resume" | "cancel" | "clear") =>
    router.post(`/library/downloads/${name}`, async ({ body }) => {
      const { id } = await body<{ id?: string }>()
      if (!id || !downloads.get(id)) throw new HttpError(404, "That download was not found.", "not_found")
      await downloads[name](id)
      if (name === "cancel" || name === "clear") options.emit({ type: "downloads.removed", id })
      return downloads.list()
    })
  act("pause")
  act("resume")
  act("cancel")
  act("clear")

  router.delete("/library/installed", async ({ body }) => {
    const { id } = await body<{ id?: string }>()
    if (!id) invalid("Give the id of the installed model.")
    await options.beforeRemove(id)
    const freed = await store.remove(id).catch((cause: unknown) => {
      if (cause instanceof StoreError)
        throw new HttpError(cause.reason === "missing" ? 404 : 400, cause.message, "store")
      throw cause
    })
    await options.changed()
    return freed
  })

  return {
    store,
    downloads,
    async close() {
      unsubscribe()
      await downloads.close()
    },
  }
}

export type Library = ReturnType<typeof createLibrary>
