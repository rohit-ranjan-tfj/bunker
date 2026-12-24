// The shapes Bunker's own API sends and receives. The web app imports these as types only.

import type { Schedule } from "./when"
import type { ApprovalRequest as BrowserApprovalRequest, UserInput as BrowserInput } from "@bunker/browser"
import type {
  AgentState as SwarmAgent,
  Field as SwarmField,
  Run as SwarmRun,
  SwarmEvent,
  TemplateInfo,
} from "@bunker/swarm"
import type {
  ImageModel,
  ImageRecord,
  ImagesEvent,
  ImagesState,
  Job as ImageJob,
  Limits as ImageLimits,
  Preset as ImagePreset,
} from "@bunker/images"
import type { Usage } from "@bunker/engines/gateway"
import type { SupervisorState } from "@bunker/engines/supervisor"
import type { Plan, RunShape } from "@bunker/governor/fit"
import type { DiskUsage, SystemFacts, SystemSample } from "@bunker/governor/system"
import type { Download } from "@bunker/library/downloads"

export type { BrowserApprovalRequest, BrowserInput }
export type { SwarmAgent, SwarmEvent, SwarmField, SwarmRun }
export type { ImageJob, ImageLimits, ImageModel, ImagePreset, ImageRecord, ImagesEvent, ImagesState }
export type { DiskUsage, Download, Plan, RunShape, SupervisorState, SystemFacts, SystemSample, Usage }

export type ModelRole = "chat" | "embedding" | "reranker" | "image" | "speech-to-text" | "text-to-speech" | "other"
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
  /** Small-model mode: shorter requests, repaired tool calls, hints and loop stops. Automatic goes by size. */
  readonly smallModel?: "auto" | "on" | "off"
  /** Tokens of thinking allowed before a reply is restarted without it. 0 means no limit. */
  readonly thinkingBudget?: number
}

export type ModelSpeed = {
  readonly tokensPerSecond: number
  readonly promptTokensPerSecond?: number
  readonly firstTokenMs?: number
  readonly at: number
}

/** One ready-made way to load a model, as a set of settings and what it costs in memory. */
export type Preset = {
  readonly id: "balanced" | "quick" | "documents" | "team"
  readonly title: string
  readonly summary: string
  /** The settings it applies. A missing key goes back to the recommendation. */
  readonly settings: Pick<ModelSettings, "contextTokens" | "slots" | "cacheBits" | "thinking">
  readonly shape: RunShape
  readonly plan: Plan
  /** True when the model's current settings are this preset. */
  readonly active: boolean
}

/** What one measurement of a model on this Mac found. */
export type Benchmark = {
  readonly id: string
  readonly at: number
  /** The settings it was measured with. */
  readonly shape: RunShape
  readonly quant?: string
  readonly levels: readonly {
    /** Requests running at the same time. */
    readonly concurrency: number
    readonly firstTokenMs: number
    /** Speed of each request. */
    readonly tokensPerSecond: number
    /** Speed of all requests together. */
    readonly totalTokensPerSecond: number
    readonly failures: number
    readonly peakUsedBytes: number
    /** How far swap grew during this step, above where it stood before the test began. */
    readonly peakSwapBytes: number
  }[]
  /** How fast it reads a long, new document. */
  readonly longPrompt?: {
    readonly promptTokens: number
    readonly firstTokenMs: number
    readonly promptTokensPerSecond: number
  }
  /** Whether the Mac was slowing itself down from heat when the run ended. */
  readonly thermal: "nominal" | "throttled" | "unknown"
  readonly speedLimit: number
  readonly problem?: string
}

export type BenchmarkProgress = {
  readonly id: string
  readonly step: number
  readonly steps: number
  readonly label: string
  readonly since: number
}

export type BenchmarksInfo = { readonly running?: BenchmarkProgress; readonly results: readonly Benchmark[] }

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
  /** Parameter count: from the model's own files, or estimated from the size of its weights. */
  readonly params?: number
  /** Whether small-model mode applies, after the user's setting. */
  readonly small: boolean
  readonly settings: ModelSettings
  /** The shape it loads with: the user's settings over the recommendation. */
  readonly shape: RunShape
  readonly recommended: RunShape
  readonly plan: Plan
  readonly speed?: ModelSpeed
  /** Ready-made settings for this model on this Mac. Empty for models that are not chat models. */
  readonly presets: readonly Preset[]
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

/** What the MLX engine keeps on disk to avoid reading long conversations again, and the most it may keep. */
export type EngineCache = { readonly bytes: number; readonly limitBytes: number }

export type EnginesInfo = {
  readonly state: SupervisorState
  readonly settings: EngineSettings
  /** Recent requests, newest last. */
  readonly recent: readonly Usage[]
}

export type Status = {
  readonly version: string
  readonly home: string
  /** The user's own home folder, which paths are shortened against when shown. */
  readonly userHome: string
  /** Folders sessions run in: Chat's own folder, Work's default, and Bunker's own source for Maintain. */
  readonly folders: { readonly chat: string; readonly work: string; readonly source: string }
  readonly system: SystemFacts
  readonly sample: SystemSample
  readonly disk: DiskUsage
  /** Free disk Bunker will not go below. */
  readonly reserveBytes: number
  /** Memory a model may use on this machine. */
  readonly modelBudgetBytes: number
  readonly notice?: Notice
}

export type BrowserSettings = {
  /** `ask`: a new site needs a yes. `allow-listed`: only sites on the allow list. `open`: any public site. */
  readonly mode: "ask" | "allow-listed" | "open"
  readonly allow: readonly string[]
  readonly block: readonly string[]
  /** How tasks drive the page: MolmoWeb from screenshots, a chat model from the page's text, or whichever is installed. */
  readonly driver: "auto" | "snapshot" | "molmoweb"
}

export type BrowserSessionInfo = {
  readonly id: string
  readonly url: string
  readonly title: string
  readonly controller: "user" | "agent"
  /** "Tab" for one the user opened, "Agent" for the one agents share, "Task" for one a task opened. */
  readonly label: string
  /** The task running in it now. */
  readonly task?: string
}

/** A question the browser is waiting on: a new site, a form about to be sent, or a download. */
export type BrowserApproval = { readonly id: string; readonly request: BrowserApprovalRequest; readonly asked: number }

export type BrowserTaskStep = {
  readonly index: number
  readonly thought: string
  /** The action in a few words, e.g. `click e12`. Missing when the model's reply held no usable action. */
  readonly action?: string
  readonly ok: boolean
  readonly message: string
  readonly url: string
}

export type BrowserTask = {
  readonly id: string
  readonly session: string
  readonly goal: string
  readonly driver: "snapshot" | "molmoweb"
  readonly model: string
  readonly status: "running" | "done" | "stopped" | "failed" | "needs-user"
  readonly answer?: string
  readonly steps: readonly BrowserTaskStep[]
  readonly started: number
  readonly ended?: number
}

export type BrowserInfo = {
  /** False when Chromium is not in Bunker's tools folder. */
  readonly installed: boolean
  readonly running: boolean
  readonly offline: boolean
  readonly settings: BrowserSettings
  readonly sessions: readonly BrowserSessionInfo[]
  readonly approvals: readonly BrowserApproval[]
  /** Newest first. */
  readonly tasks: readonly BrowserTask[]
  /** The model each way of driving would use, when one is installed. */
  readonly drivers: {
    readonly snapshot?: { readonly id: string; readonly name: string }
    readonly molmoweb?: { readonly id: string; readonly name: string }
  }
}

/** One run in the Swarms list: enough to draw its row without its agents' outputs. */
export type SwarmRunSummary = {
  readonly id: string
  readonly template: string
  readonly title: string
  readonly model: string
  readonly status: SwarmRun["status"]
  readonly createdAt: number
  readonly updatedAt: number
  readonly finishedAt?: number
  readonly tokens: { readonly prompt: number; readonly completion: number }
  /** Agents the run has started so far, and how many of them finished. */
  readonly agents: number
  readonly finished: number
  readonly error?: string
}

export type SwarmTemplate = Pick<TemplateInfo, "name" | "title" | "description" | "fields" | "needsSessions">

export type SwarmsInfo = {
  readonly templates: readonly SwarmTemplate[]
  /** Newest first. */
  readonly runs: readonly SwarmRunSummary[]
  /** Ids of the runs executing now. A run marked running that is not among them was cut off by a restart. */
  readonly active: readonly string[]
}

/** Everything the Images pane needs to draw itself. */
export type ImagesInfo = {
  /** False until the image engine (mflux) is installed in the tools folder. */
  readonly ready: boolean
  readonly state: ImagesState
  readonly models: readonly ImageModel[]
  readonly presets: readonly ImagePreset[]
  /** The size the form starts on. */
  readonly defaultPreset: ImagePreset["id"]
  readonly limits: ImageLimits
  /** Waiting, running and recently finished jobs, oldest first. */
  readonly jobs: readonly ImageJob[]
}

/** Something about the machine the user should know right now. Shown until it no longer applies. */
export type Notice = { readonly level: "info" | "warn"; readonly message: string; readonly at: number }

/**
 * What agents may do on the web: nothing; ask each time; search freely but ask before opening a page; or both
 * freely. The offline lock overrides all of them.
 */
export type WebAccess = "off" | "ask" | "search" | "allow"
export type Privacy = { readonly offline: boolean; readonly web: WebAccess; readonly search: string }
export type SearchService = { readonly id: string; readonly name: string; readonly summary: string }
export type PrivacyInfo = Privacy & { readonly services: readonly SearchService[] }

/** What an automation does when its time comes. */
export type AutomationAction =
  | { readonly type: "remind"; readonly text: string }
  | {
      readonly type: "prompt"
      /** The agent that does the task, with that agent's own tools and limits. */
      readonly agent: "chat" | "work" | "code"
      readonly prompt: string
      /** The folder it works in. Chat and Work have their own when none is given. */
      readonly directory?: string
      /** The model, or the default one when none is given. */
      readonly model?: string
      /** The longest one run may take, in minutes. Half an hour when not given; a slow model needs more. */
      readonly minutes?: number
    }
  | {
      readonly type: "swarm"
      readonly template: string
      readonly input: unknown
      readonly model?: string
      /** Form fields that are folders of documents, by field name: read again at every run. */
      readonly folders?: Readonly<Record<string, string>>
    }

export type AutomationRun = {
  readonly at: number
  readonly outcome: "done" | "failed"
  /** One line about how it went. */
  readonly note?: string
  readonly seconds?: number
}

/** A reminder or a task that happens at a time, once or again and again. */
export type Automation = {
  readonly id: string
  readonly name: string
  readonly schedule: Schedule
  /** The schedule in words: "Once", "Every weekday at 09:00". */
  readonly scheduleText: string
  /** What was typed for when and how often, so the form can show it again. */
  readonly asked: { readonly when: string; readonly repeat: string }
  readonly action: AutomationAction
  /** `done`: it happened and will not happen again. */
  readonly status: "active" | "paused" | "done"
  readonly nextDue?: number
  readonly runs: number
  readonly last?: AutomationRun
  readonly created: number
  /** Who made it: the user in the app, or an agent asked to in a conversation. */
  readonly by: "user" | "agent"
}

export type AutomationsInfo = {
  readonly automations: readonly Automation[]
  /** Ids of the ones at work right now. */
  readonly running: readonly string[]
  /** The time zone schedules are read in: this Mac's. */
  readonly zone: string
}

/** What a "when" and a "how often" would mean, before anything is saved. */
export type AutomationPreview = {
  readonly first: number
  readonly scheduleText: string
  /** The first few times it would happen. */
  readonly times: readonly number[]
}

export type InboxItem = {
  readonly id: string
  readonly at: number
  readonly kind: "reminder" | "result" | "failure"
  readonly title: string
  /** Markdown. */
  readonly body?: string
  readonly read: boolean
  readonly automation?: { readonly id: string; readonly name: string }
  /** The conversation a task ran in, to open it. */
  readonly session?: { readonly id: string; readonly agent: string }
  /** The swarm run a task started, to open it. */
  readonly swarm?: string
  /** What the agent asked for and was refused, because nobody was there to say yes. */
  readonly refused?: readonly string[]
  /** How late it was, in milliseconds, when it could not happen on time. */
  readonly late?: number
}

export type InboxInfo = { readonly items: readonly InboxItem[]; readonly unread: number }

export type NotificationSettings = {
  /** Show reminders and finished tasks as notifications on the Mac. */
  readonly mac: boolean
}

export type { Schedule }

export type HubEvent =
  | { readonly type: "hub.connected" }
  | { readonly type: "system.sample"; readonly sample: SystemSample; readonly disk: DiskUsage }
  | { readonly type: "system.notice"; readonly notice?: Notice }
  | { readonly type: "images.updated"; readonly event: ImagesEvent }
  | { readonly type: "swarms.updated"; readonly event: SwarmEvent }
  /** Tabs, questions or tasks changed; the app reads `/browser` again. */
  | { readonly type: "browser.updated" }
  /** A newer picture of a tab's live view is ready. */
  | { readonly type: "browser.frame"; readonly session: string; readonly at: number }
  | { readonly type: "automations.updated" }
  | { readonly type: "arena.updated"; readonly id: string }
  | { readonly type: "knowledge.updated" }
  | { readonly type: "reference.updated" }
  | { readonly type: "personal.updated" }
  | { readonly type: "inbox.updated"; readonly unread: number; readonly arrived?: InboxItem }
  | { readonly type: "engines.updated"; readonly state: SupervisorState }
  | { readonly type: "engines.usage"; readonly usage: Usage }
  | { readonly type: "models.updated" }
  | { readonly type: "benchmarks.updated"; readonly info: BenchmarksInfo }
  | { readonly type: "downloads.updated"; readonly download: Download }
  | { readonly type: "downloads.removed"; readonly id: string }

export type ErrorBody = { readonly error: { readonly message: string; readonly code: string } }

/** A page to look at in a frame of its own. */
export type PreviewInput = {
  readonly html: string
  /** Whether its scripts may run. Default yes; a drawing needs none. */
  readonly scripts?: boolean
  /** Whether it may load files from the internet. Default no, and never while the offline lock is on. */
  readonly net?: boolean
  /** The key of an earlier preview to replace. */
  readonly key?: string
}

export type PreviewTicket = {
  readonly key: string
  /** Where the frame reads it. */
  readonly path: string
  /** Whether it may in fact reach the internet. */
  readonly net: boolean
}

/** One model's answer in a comparison. */
export type ArenaAnswer = {
  readonly model: string
  readonly name: string
  readonly status: "waiting" | "loading" | "writing" | "done" | "failed" | "stopped"
  readonly text: string
  readonly thinking?: string
  readonly error?: string
  /** From asking to the first word, which includes loading the model. */
  readonly firstMs?: number
  readonly seconds?: number
  readonly tokens?: number
  readonly tokensPerSecond?: number
}

/** One question put to several models, one after another. */
export type ArenaRun = {
  readonly id: string
  readonly at: number
  readonly prompt: string
  readonly thinking: boolean
  readonly maxTokens: number
  readonly status: "running" | "done" | "stopped"
  readonly answers: readonly ArenaAnswer[]
  /** The model whose answer the reader liked best. */
  readonly picked?: string
}

export type ArenaSummary = Pick<ArenaRun, "id" | "at" | "prompt" | "status" | "picked"> & {
  readonly models: readonly string[]
}

export type ArenaInfo = {
  readonly runs: readonly ArenaSummary[]
  /** The run in progress, if any. */
  readonly running?: string
  /** How often each model's answer was picked, over the comparisons it took part in. */
  readonly tally: readonly {
    readonly model: string
    readonly name: string
    readonly picked: number
    readonly shown: number
  }[]
}

export type ArenaInput = {
  readonly prompt: string
  readonly models: readonly string[]
  readonly thinking?: boolean
  readonly maxTokens?: number
}

// Knowledge: folders and imported conversations that can be searched, and what Bunker remembers about the user.

export type KnowledgeSource = import("@bunker/knowledge").Source
export type KnowledgeHit = import("@bunker/knowledge").Hit

/** One thing Bunker has been asked to remember. Agents suggest; only the user keeps. */
export type Memory = {
  readonly id: string
  readonly text: string
  readonly created: number
  readonly status: "kept" | "suggested"
}

export type KnowledgeInfo = {
  readonly sources: readonly KnowledgeSource[]
  /** The source being read now, and how far along it is. */
  readonly progress?: import("@bunker/knowledge").Progress
  /** Sources waiting their turn to be read. */
  readonly waiting: readonly string[]
  /** The installed search models. Without an embedder nothing can be indexed or searched. */
  readonly models: {
    readonly embedder?: { readonly id: string; readonly name: string }
    readonly reranker?: { readonly id: string; readonly name: string }
  }
  readonly memories: readonly Memory[]
}

export type KnowledgeSearch = {
  readonly query: string
  readonly hits: readonly KnowledgeHit[]
  readonly ms: number
  readonly reranked: boolean
}

// Voice: speech to text and text to speech, both on this Mac.

export type VoiceSettings = {
  /** The voice answers are read in, such as `af_heart`. */
  readonly voice: string
  /** 1 is the voice's own pace. */
  readonly speed: number
}

export type VoiceInfo = {
  /** The installed speech-to-text model. Without it there is no dictation or transcription. */
  readonly listen?: { readonly id: string; readonly name: string }
  /** The installed text-to-speech model. Without it nothing is read aloud. */
  readonly speak?: { readonly id: string; readonly name: string }
  readonly voices: readonly { readonly id: string; readonly label: string }[]
  readonly settings: VoiceSettings
}

export type Transcript = {
  readonly text: string
  /** How long the recording is. */
  readonly seconds?: number
  readonly language?: string
  /** How long transcribing took. */
  readonly ms: number
}

/** How agent commands are confined on this Mac. */
export type SandboxInfo = {
  /** Commands run inside the macOS sandbox. */
  readonly confine: boolean
  /** False where the sandbox does not exist (not a Mac); the switch then does nothing. */
  readonly available: boolean
  /** "local" when commands can reach only this Mac, which follows the web setting. */
  readonly network: "all" | "local"
}

// Data analysis: confined Python over the user's tables.

export type AnalysisInfo = {
  /** Bunker's own Python environment for analysis is installed. */
  readonly ready: boolean
  /** The subfolder of a data folder that results are written to. */
  readonly output: string
}

export type AnalysisRun = {
  readonly ok: boolean
  /** What the code printed. */
  readonly output: string
  /** Why it failed, in Python's own words with a hint where there is one. */
  readonly error?: string
  /** Files the run created or changed, charts included. */
  readonly files: readonly { readonly path: string; readonly name: string; readonly bytes: number }[]
  /** The folder it ran in. */
  readonly folder: string
  readonly ms: number
}

/** Counts for some slice of use: a day, a model, a kind of work. */
export type UsageRow = {
  readonly requests: number
  readonly failed: number
  /** Tokens read. */
  readonly promptTokens: number
  /** Tokens written. */
  readonly completionTokens: number
  /** Time models spent on these requests, not counting waits for a model to load. */
  readonly busyMs: number
}

export type UsageInfo = {
  /** One entry per day of the span, oldest first, with zeros for days nothing happened. */
  readonly days: readonly (UsageRow & { readonly day: string })[]
  /** Most used first. */
  readonly models: readonly (UsageRow & { readonly id: string; readonly name: string })[]
  /** By what it was for: chat, work, code, maintain, housekeeping, voice, features. */
  readonly work: readonly (UsageRow & { readonly work: string })[]
  readonly total: UsageRow
  /** The first day anything was recorded, whatever the span. */
  readonly since?: string
}

/** Whether other devices on the home network can reach Bunker. */
export type AccessInfo = {
  /** What the user chose. */
  readonly lan: boolean
  /** The encrypted door is open. */
  readonly active: boolean
  /** Bunker can restart itself (it was started by its launcher). */
  readonly canRestart: boolean
  /** This Mac's addresses on the home network. */
  readonly addresses: readonly string[]
  /** The server's own port, which only this Mac can reach. */
  readonly port: number
  /** How other devices get in, while the door is open. */
  readonly secure?: {
    /** The HTTPS port. */
    readonly port: number
    /** The port of the plain page that hands out the certificate. */
    readonly setupPort: number
    /** This Mac's network name (`kitchen-mac.local`), when it has one. Survives a change of address. */
    readonly name?: string
    /** The addresses the certificate is good for. */
    readonly addresses: readonly string[]
    /** The certificate authority's SHA-256 fingerprint, to compare with what a device shows. */
    readonly fingerprint: string
    /** What the certificate is called on a device. */
    readonly label: string
    /** The certificate file a device installs. */
    readonly file: string
    /** When the server certificate is due to be renewed, in ms. Bunker renews it by itself. */
    readonly expires: number
  }
  /** Why the door could not be opened. */
  readonly problem?: string
}

/** One backup file that was written. */
export type BackupMade = { readonly path: string; readonly bytes: number; readonly at: number }

export type BackupInfo = {
  /** Where the next backup goes unless another folder is given. */
  readonly folder: string
  readonly last?: BackupMade
  /** The fewest characters a passphrase may have. */
  readonly shortest: number
}

/** One offline reference collection in Bunker's `reference` folder. */
export type ReferenceFile = {
  readonly name: string
  readonly bytes: number
  readonly title: string
  readonly language?: string
  readonly date?: string
  /** Titles indexed so far. */
  readonly articles: number
  readonly status: "indexing" | "ready" | "failed"
  readonly error?: string
}

export type ReferenceInfo = { readonly folder: string; readonly files: readonly ReferenceFile[] }
export type ReferenceHit = { readonly title: string; readonly file: string; readonly path: string }
export type ReferenceArticle = ReferenceHit & { readonly text: string }

/** One attempt at teaching a model the user's writing. */
export type PersonalJob = {
  readonly id: string
  readonly name: string
  /** The model being taught. */
  readonly base: string
  readonly folder: string
  readonly stage: "reading" | "answers" | "training" | "saving" | "done" | "failed" | "stopped"
  /** Examples in all: passages of the user's writing plus ordinary answers. */
  readonly examples?: number
  readonly step?: number
  readonly steps?: number
  /** How far off the model's guesses are on the examples it trains on; falls as it learns. */
  readonly loss?: number
  /** The same on examples held back from training. */
  readonly check?: number
  readonly error?: string
  readonly started: number
  readonly finished?: number
  /** The new model's id, once made. */
  readonly model?: string
}

export type PersonalInfo = {
  /** The training tools are installed. */
  readonly ready: boolean
  readonly bases: readonly { readonly id: string; readonly name: string; readonly bytes: number }[]
  readonly job?: PersonalJob
  /** The fewest passages a folder must have. */
  readonly fewest: number
  /** The words that ask the taught model for the user's voice. */
  readonly ask: string
}

/** What macOS has said about Bunker using Reminders or Calendar. `undetermined`: the user has not been asked. */
export type AppleAccess = "allowed" | "undetermined" | "denied" | "restricted" | "write-only" | "unknown"

export type AppleSettings = {
  /** Copy the reminders set in Bunker into Apple Reminders, so they reach the user's other devices. */
  readonly mirror: boolean
  /** Agents may read the calendar and the reminders that are due when asked what is on. */
  readonly read: boolean
  /** The list in Reminders that copies go to. Empty: the list Reminders itself adds to. */
  readonly list: string
}

export type AppleInfo = {
  /** False when Bunker's Mac app, which holds the permission, has not been built. */
  readonly available: boolean
  /** Why nothing could be asked, when that is so. */
  readonly reason?: string
  readonly reminders: AppleAccess
  readonly calendar: AppleAccess
  readonly settings: AppleSettings
  /** The lists in Reminders, once it may be read. */
  readonly lists: readonly string[]
  readonly defaultList: string
  /** How many of Bunker's reminders have a copy in Apple Reminders now. */
  readonly copied: number
}
