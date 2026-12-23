// Tools for looking after the model library by asking: what is installed, what exists to install, in which
// sizes, whether it fits this Mac, and starting a download.
//
// Each one is the same route the Models pane uses, so the offline lock, the disk reserve and every other rule
// apply to an agent exactly as they do to the user.

import type { CatalogEntry, Download, LocalModel, RemoteRepo, SearchResult } from "../api"
import { text, type HubTool } from "./server"

export type Ask = <T>(method: string, route: string, body?: unknown) => Promise<T>

const gb = (bytes: number) => `${(bytes / 1e9).toFixed(bytes < 1e10 ? 1 : 0)} GB`

const fits: Record<string, string> = {
  fits: "fits in memory",
  tight: "tight on memory",
  ssd: "runs from disk, slowly",
  overnight: "too large; very slow",
}

const repoPattern = /^[\w.-]+\/[\w.-]+$/

export function modelTools(ask: Ask): HubTool[] {
  return [
    {
      name: "models_installed",
      description: "List the models installed on this Mac with their ids and sizes.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      async run() {
        const models = (await ask<LocalModel[]>("GET", "/models")).filter((model) => model.engine !== "fake")
        if (models.length === 0) return "No models are installed yet."
        return [
          "Installed models:",
          ...models.map(
            (model) =>
              `- ${model.name}${model.quant ? ` (${model.quant})` : ""}: id ${model.id}, ${gb(model.bytes)}, ${fits[model.plan.fit] ?? model.plan.fit}${model.vision ? ", reads images" : ""}`,
          ),
        ].join("\n")
      },
    },
    {
      name: "models_find",
      description:
        "Search Hugging Face for models that can run on this Mac. Give a name or family, such as 'qwen 9b' or 'gemma'. Returns repository names to pass to models_sizes.",
      parameters: {
        type: "object",
        properties: { query: { type: "string", description: "Model name or family to look for" } },
        required: ["query"],
        additionalProperties: false,
      },
      async run(args) {
        const query = text(args, "query")
        const [found, catalog] = await Promise.all([
          ask<SearchResult[]>("GET", `/library/search?q=${encodeURIComponent(query)}`),
          ask<CatalogEntry[]>("GET", "/library/catalog"),
        ])
        const words = query.toLowerCase().split(/\s+/)
        const picks = catalog.filter((entry) =>
          words.every((word) => `${entry.repo} ${entry.title}`.toLowerCase().includes(word)),
        )
        if (found.length === 0 && picks.length === 0)
          return `Nothing on Hugging Face matched "${query}" in a format this Mac can run (MLX or GGUF). Try fewer or different words.`
        // Known converters first, then by downloads, which is how the route already ordered them.
        const ranked = [...found.filter((item) => item.known), ...found.filter((item) => !item.known)].slice(0, 8)
        return [
          ...(picks.length
            ? [
                "Bunker's own picks:",
                ...picks.map(
                  (entry) =>
                    `- ${entry.repo}: ${entry.title}, about ${gb(entry.approxBytes)}${entry.installed ? ", installed" : ""}. ${entry.why}`,
                ),
                "",
              ]
            : []),
          `Found on Hugging Face for "${query}":`,
          ...ranked.map(
            (item) =>
              `- ${item.id} (${item.format.toUpperCase()}, ${item.downloads.toLocaleString("en")} downloads, updated ${item.lastModified.slice(0, 10)}${item.known ? ", trusted converter" : ""}${item.gated ? ", needs a licence accepted on Hugging Face" : ""}${item.installed ? ", installed" : ""})`,
          ),
          "",
          "Call models_sizes with one repository to see its sizes and whether each fits.",
        ].join("\n")
      },
    },
    {
      name: "models_sizes",
      description:
        "Show the sizes (quantizations) one Hugging Face repository offers, each with its download size and whether it fits this Mac's memory.",
      parameters: {
        type: "object",
        properties: { repo: { type: "string", description: "Repository as owner/name" } },
        required: ["repo"],
        additionalProperties: false,
      },
      async run(args) {
        const repo = text(args, "repo")
        if (!repoPattern.test(repo))
          throw new Error("Give the repository as owner/name, for example mlx-community/Qwen3.5-9B-MLX-4bit.")
        const info = await ask<RemoteRepo>("GET", `/library/repo?id=${encodeURIComponent(repo)}`)
        if (info.variants.length === 0) return `${info.id} has no files this Mac can run.`
        return [
          `${info.id} (${info.format.toUpperCase()}${info.license ? `, licence ${info.license}` : ""}${info.gated ? ", needs a licence accepted on Hugging Face first" : ""}):`,
          ...info.variants.map(
            (variant) =>
              `- variant "${variant.id}": ${variant.label}, ${gb(variant.bytes)} to download, needs about ${gb(variant.estimateBytes)} of memory, ${fits[variant.fit] ?? variant.fit}${variant.installed ? ", installed" : ""}`,
          ),
          "",
          `To install one, call models_install with this repository and the variant, or tell the user to paste "${info.id}" into Models, Find more.`,
        ].join("\n")
      },
    },
    {
      name: "models_install",
      description:
        "Start downloading a model from Hugging Face into Bunker. Give the repository and, when it has several sizes, the variant from models_sizes.",
      parameters: {
        type: "object",
        properties: {
          repo: { type: "string", description: "Repository as owner/name" },
          variant: {
            type: "string",
            description: "Variant id from models_sizes. Leave out for the only or first one.",
          },
        },
        required: ["repo"],
        additionalProperties: false,
      },
      async run(args) {
        const repo = text(args, "repo")
        if (!repoPattern.test(repo)) throw new Error("Give the repository as owner/name.")
        const variant = typeof args.variant === "string" && args.variant.trim() ? args.variant.trim() : undefined
        const download = await ask<Download>("POST", "/library/downloads", { repo, ...(variant ? { variant } : {}) })
        return `Download started: ${download.repo}, ${download.variant}, ${gb(download.bytesTotal)}. Its progress shows in Models, and the model appears there when it finishes. Call models_downloads to check on it.`
      },
    },
    {
      name: "models_downloads",
      description: "Show model downloads in progress and recently finished, with how far each has got.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      async run() {
        const downloads = await ask<Download[]>("GET", "/library/downloads")
        if (downloads.length === 0) return "No downloads are running or waiting."
        return downloads
          .map((download) => {
            const share = download.bytesTotal > 0 ? Math.floor((download.bytesDone / download.bytesTotal) * 100) : 0
            const left = download.etaSeconds ? `, about ${Math.ceil(download.etaSeconds / 60)} min left` : ""
            const problem = download.error ? `: ${download.error}` : ""
            return `- ${download.repo} (${download.variant}): ${download.status}, ${share}% of ${gb(download.bytesTotal)}${left}${problem}`
          })
          .join("\n")
      },
    },
  ]
}
