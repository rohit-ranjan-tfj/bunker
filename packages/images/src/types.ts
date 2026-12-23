// The words the image engine and its callers share.

/** The model families the worker has an adapter for. */
export type Family = "flux3" | "flux2" | "z-image" | "qwen" | "seedvr2"

/** A model on disk. The library's `Installed` fits, and so does an `ImageModel`. */
export type ModelRef = {
  readonly id: string
  /** Absolute folder of the model. */
  readonly path: string
}

/** What `models()` reads from the library: its `Installed` fits. */
export type InstalledModel = ModelRef & {
  readonly repo: string
  readonly format: string
  readonly bytes?: number
}

export type Capabilities = {
  readonly textToImage: boolean
  /** The most reference pictures one edit takes. 0: the model cannot edit from references. */
  readonly references: number
  /** Takes one source picture and a strength: how much of the source survives, between 0 and 1. */
  readonly strength: boolean
  readonly negativePrompt: boolean
  /** Has a guidance setting. Distilled models have none. */
  readonly guidance: boolean
  readonly upscale: boolean
}

export type ImageModel = InstalledModel & {
  readonly family?: Family
  /** The name mflux knows the model by, such as "flux3-image-klein". */
  readonly variant?: string
  readonly label: string
  readonly supported: boolean
  /** Why not, when `supported` is false. */
  readonly reason?: string
  /** The bit width stored in the weights, such as "q4". */
  readonly quant?: string
  /** The mflux version that saved the folder. */
  readonly savedBy?: string
  readonly defaults: {
    readonly steps: number
    readonly guidance?: number
    readonly width: number
    readonly height: number
  }
  readonly capabilities: Capabilities
}

export type GenerateInput = {
  readonly model: ModelRef
  readonly prompt: string
  readonly negativePrompt?: string
  /** Default 1024 x 1024. */
  readonly width?: number
  readonly height?: number
  /** Default: what mflux uses for the model. */
  readonly steps?: number
  /** Default: a random one, recorded with the picture. */
  readonly seed?: number
  readonly guidance?: number
}

export type EditInput = {
  readonly model: ModelRef
  readonly prompt: string
  readonly negativePrompt?: string
  /** Absolute paths of the reference pictures. May be left out when `from` names the picture to edit. */
  readonly references?: readonly string[]
  /** The gallery picture this edit starts from. It becomes the first reference. */
  readonly from?: string
  /** For models with a strength setting, with exactly one reference: how much of it survives, between 0 and 1. */
  readonly strength?: number
  /** Default: the size of the first reference, scaled down to about a megapixel if it is larger. */
  readonly width?: number
  readonly height?: number
  readonly steps?: number
  readonly seed?: number
  readonly guidance?: number
}

export type UpscaleInput = {
  /** A SeedVR2 model. Upscaling is unavailable until one is installed. */
  readonly model: ModelRef
  /** Absolute path of the picture. May be left out when `from` names a gallery picture. */
  readonly image?: string
  readonly from?: string
  /** How many times larger each side gets. Default 2. */
  readonly scale?: number
  /** 0 to 1; mflux blurs the source first by this much. Default 0. */
  readonly softness?: number
  readonly seed?: number
}

export type JobKind = "generate" | "edit" | "upscale"
export type JobStatus = "queued" | "loading" | "running" | "done" | "failed" | "cancelled"

/** A job's input with every default filled in: exactly what the worker is asked for. */
export type JobInput = {
  readonly model: ModelRef
  readonly variant: string
  readonly prompt: string
  readonly negativePrompt?: string
  /** Left out for an edit that takes the size of its first reference. */
  readonly width?: number
  readonly height?: number
  readonly steps: number
  readonly seed: number
  readonly guidance?: number
  readonly references: readonly string[]
  readonly strength?: number
  /** Upscale only. */
  readonly scale?: number
  readonly softness?: number
  /** The gallery picture the job started from. */
  readonly from?: string
}

export type Job = {
  /** Also the id of the picture the job makes. */
  readonly id: string
  readonly kind: JobKind
  readonly status: JobStatus
  readonly input: JobInput
  /** Finished denoising steps, out of `steps`. */
  readonly step: number
  readonly steps: number
  readonly createdAt: number
  /** When the job left the queue. */
  readonly startedAt?: number
  readonly endedAt?: number
  /** Seconds mflux took for the picture, without loading the model. */
  readonly seconds?: number
  readonly output?: ImageRecord
  readonly error?: string
}

/** One picture in the gallery: `<id>.png` and what `<id>.json` beside it says. */
export type ImageRecord = {
  readonly id: string
  /** Absolute path of the PNG. */
  readonly path: string
  readonly kind: JobKind
  readonly prompt: string
  readonly negativePrompt?: string
  /** The id of the model that made it. */
  readonly model: string
  readonly variant: string
  readonly seed: number
  readonly steps: number
  readonly guidance?: number
  readonly width: number
  readonly height: number
  /** Absolute paths of the pictures it was made from. */
  readonly references: readonly string[]
  readonly strength?: number
  readonly scale?: number
  readonly seconds: number
  /** Milliseconds since the epoch. */
  readonly created: number
  /** The gallery picture it was edited or upscaled from. */
  readonly from?: string
}

export type ImagesState = {
  /** stopped: no worker, no memory held. idle: a model is loaded and waiting. busy: loading or making a picture. */
  readonly status: "stopped" | "idle" | "busy"
  /** The id of the model in memory, or being loaded. */
  readonly model?: string
  /** The job being worked on. */
  readonly job?: string
  readonly queued: number
  /** Reported by the worker once it has started. */
  readonly mflux?: string
}

export type ImagesEvent =
  | { readonly type: "job"; readonly job: Job }
  | { readonly type: "state"; readonly state: ImagesState }
  | { readonly type: "gallery"; readonly action: "added" | "removed"; readonly id: string }

/** Memory the host has set aside for the image model. */
export type Claim = { release(): void }

export type Limits = {
  /** Width and height are multiples of 16 between these. Defaults 256 and 1536. */
  readonly minSide: number
  readonly maxSide: number
  /** Default 1 572 864: 1536 x 1024. */
  readonly maxPixels: number
  /** Defaults 1 and 100. */
  readonly minSteps: number
  readonly maxSteps: number
  /** Reference pictures larger than this are scaled down before mflux sees them. Default 1 048 576. */
  readonly maxReferencePixels: number
}

/**
 * `invalid`: the input is wrong, and the message says how. `unsupported`: this model cannot do it.
 * `unavailable`: something that has to be installed first is not. `missing`: no such job or picture.
 * `closed`: the engine has been closed.
 */
export class ImagesError extends Error {
  readonly reason: "invalid" | "unsupported" | "unavailable" | "missing" | "closed"

  constructor(reason: ImagesError["reason"], message: string) {
    super(message)
    this.name = "ImagesError"
    this.reason = reason
  }
}
