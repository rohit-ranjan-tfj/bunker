// The shapes Bunker's own API sends and receives. The web app imports these as types only.

import type { Usage } from "@bunker/engines/gateway"
import type { SupervisorState } from "@bunker/engines/supervisor"
import type { Plan, RunShape } from "@bunker/governor/fit"
import type { DiskUsage, SystemFacts, SystemSample } from "@bunker/governor/system"

export type { DiskUsage, Plan, RunShape, SupervisorState, SystemFacts, SystemSample, Usage }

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

export type ErrorBody = { readonly error: { readonly message: string; readonly code: string } }
