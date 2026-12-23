// The shapes Bunker's own API sends and receives. The web app imports these as types only.

import type { Usage } from "@bunker/engines/gateway"
import type { SupervisorState } from "@bunker/engines/supervisor"
import type { Plan, RunShape } from "@bunker/governor/fit"
import type { DiskUsage, SystemFacts, SystemSample } from "@bunker/governor/system"
import type { Download } from "@bunker/library/downloads"

export type { DiskUsage, Download, Plan, RunShape, SupervisorState, SystemFacts, SystemSample, Usage }

export type ModelRole = "chat" | "embedding" | "image" | "speech-to-text" | "text-to-speech" | "other"
export type ModelFormat = "mlx" | "gguf" | "mflux" | "other"
export type Thinking = "auto" | "on" | "off"

/** What the user chose for one model. Anything unset follows the governor's recommendation. */
export type ModelSettings = {
  readonly contextTokens?: number
  readonly slots?: number
  readonly cacheBits?: 16 | 8 | 4
  readonly thinking?: Thinking
  readonly temperature?: number
  readonly maxOutputTokens?: number
}

export type ModelSpeed = {
  readonly tokensPerSecond: number
  readonly promptTokensPerSecond?: number
  readonly firstTokenMs?: number
  readonly at: number
}

/** A model on this Mac's disk. */
export type LocalModel = {
  /** The id used in sessions and requests, e.g. `mlx/mlx-community/Qwen3.5-4B-MLX-4bit`. */
  readonly id: string
  /** The library's id for this install, used to delete it. */
  readonly installedID: string
  readonly repo: string
  readonly name: string
  readonly format: ModelFormat
  /** Which engine runs it; `none` when nothing here can. */
  readonly engine: "omlx" | "llamacpp" | "mflux" | "fake" | "none"
  readonly role: ModelRole
  /** Set for models trained for one job: "browser" for models that operate web pages from screenshots. */
  readonly purpose?: "browser"
  readonly quant?: string
  readonly bytes: number
  readonly path: string
  readonly modified: number
  readonly vision: boolean
  readonly tools: boolean
  readonly reasoning: boolean
  readonly contextMax?: number
  readonly settings: ModelSettings
  /** The shape it loads with: the user's settings over the recommendation. */
  readonly shape: RunShape
  readonly recommended: RunShape
  readonly plan: Plan
  readonly speed?: ModelSpeed
}

/** The folders inside one folder of the user's home, for choosing where an agent works. */
export type FolderListing = {
  readonly path: string
  /** Missing at the home folder: browsing stops there. */
  readonly parent?: string
  readonly home: string
  readonly folders: readonly { readonly name: string; readonly path: string }[]
  /** How many files sit directly in this folder. */
  readonly files: number
}

/** One file or folder inside a working folder. */
export type FileEntry = {
  readonly name: string
  readonly path: string
  readonly kind: "folder" | "file"
  readonly bytes: number
  readonly modified: number
}

/** A file's content as the app can show it. Pictures and PDFs are fetched separately as raw bytes. */
export type FileContent = {
  readonly path: string
  readonly bytes: number
  readonly modified: number
  readonly kind: "text" | "image" | "pdf" | "binary" | "too-large"
  readonly text?: string
  readonly mime?: string
}

/** One suggested model for a job, from Bunker's starting set. */
export type CatalogEntry = {
  readonly repo: string
  readonly title: string
  readonly role: ModelRole | "browser"
  /** A short label for what it is for: Fast, Balanced, Images. */
  readonly tier: string
  readonly why: string
  readonly approxBytes: number
  /** The variant to take from a repository that holds several. */
  readonly variant?: string
  readonly installed: boolean
}

export type SearchResult = {
  readonly id: string
  readonly author: string
  readonly downloads: number
  readonly likes: number
  readonly lastModified: string
  readonly gated: boolean
  readonly format: ModelFormat
  /** From a conversion group or model author Bunker recognises. */
  readonly known: boolean
  readonly installed: boolean
}

/** One downloadable form of a repository: a quantization, with what it costs to store and run. */
export type RemoteVariant = {
  readonly id: string
  readonly label: string
  readonly format: ModelFormat
  readonly quant?: string
  readonly bits?: number
  readonly bytes: number
  readonly files: number
  /** Optional extras, such as a GGUF model's vision projector. */
  readonly companions: readonly { readonly path: string; readonly bytes: number }[]
  readonly fit: Plan["fit"]
  /** Memory it would need with the recommended context. */
  readonly estimateBytes: number
  readonly contextTokens: number
  readonly installed: boolean
  /** The unfinished download of this variant, if there is one. */
  readonly downloadID?: string
}

export type RemoteRepo = Omit<SearchResult, "installed"> & {
  readonly license?: string
  readonly variants: readonly RemoteVariant[]
}

export type EngineSettings = {
  /** Unload the model after this many minutes without a request. 0 keeps it loaded. */
  readonly idleUnloadMinutes: number
  /** The model new sessions use, when it is installed. */
  readonly defaultModel?: string
}

export type EnginesInfo = {
  readonly state: SupervisorState
  readonly settings: EngineSettings
  /** Recent requests, newest last. */
  readonly recent: readonly Usage[]
}

export type Status = {
  readonly version: string
  readonly home: string
  /** Folders sessions run in: Chat's own folder, and Work's default. */
  readonly folders: { readonly chat: string; readonly work: string }
  readonly system: SystemFacts
  readonly sample: SystemSample
  readonly disk: DiskUsage
  /** Free disk Bunker will not go below. */
  readonly reserveBytes: number
  /** Memory a model may use on this machine. */
  readonly modelBudgetBytes: number
}

export type HubEvent =
  | { readonly type: "hub.connected" }
  | { readonly type: "system.sample"; readonly sample: SystemSample; readonly disk: DiskUsage }
  | { readonly type: "engines.updated"; readonly state: SupervisorState }
  | { readonly type: "engines.usage"; readonly usage: Usage }
  | { readonly type: "models.updated" }
  | { readonly type: "downloads.updated"; readonly download: Download }
  | { readonly type: "downloads.removed"; readonly id: string }

export type ErrorBody = { readonly error: { readonly message: string; readonly code: string } }
