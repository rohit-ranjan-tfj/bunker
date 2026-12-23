// Shared shapes for the engine layer.

import type { RunShape as PlannedShape } from "@bunker/governor/fit"

export type ModelFormat = "mlx" | "gguf" | "fake"

/** A model on disk that an engine can serve. */
export type ModelRef = {
  /** The id the rest of Bunker and the agent harness use, e.g. `mlx/mlx-community/Qwen3.5-4B-MLX-4bit`. */
  readonly id: string
  readonly format: ModelFormat
  /** A folder for MLX, a `.gguf` file for GGUF. */
  readonly path: string
  /** Vision projector beside a GGUF model, when it has one. */
  readonly mmproj?: string
  readonly bytes: number
}

/** How a model is loaded: the governor's shape plus engine-only switches. */
export type RunShape = PlannedShape & {
  /** Keep weights in memory and never page them out. Off for models larger than memory. */
  readonly pinWeights?: boolean
  /**
   * The model is larger than memory. Its weights stay on the SSD and are read as they are needed, by the CPU,
   * instead of being loaded onto the GPU, which fails outright or pushes every other app into swap.
   */
  readonly fromDisk?: boolean
}

export type Endpoint = {
  /** Base URL of an OpenAI-compatible API, ending in `/v1`. */
  readonly url: string
  /** The model name this engine expects in requests. */
  readonly model: string
  readonly headers?: Readonly<Record<string, string>>
}

export type EngineStatus = "stopped" | "starting" | "running" | "failed"

export type EngineState = {
  readonly kind: string
  readonly status: EngineStatus
  readonly pid?: number
  readonly url?: string
  readonly version?: string
  readonly error?: string
  readonly logPath?: string
}

/** One engine program. The supervisor guarantees calls to a driver never overlap. */
export type Driver = {
  readonly kind: string
  /** True when the engine can hold several models; the supervisor still keeps one heavy model loaded. */
  readonly formats: readonly ModelFormat[]
  load(model: ModelRef, shape: RunShape, report: (stage: string) => void): Promise<Endpoint>
  unload(model: ModelRef): Promise<void>
  /**
   * Where to reach a small helper model (search vectors, reranking, speech) that runs beside the chat model.
   * The engine loads it at its first request. Only engines that can hold several models have this.
   */
  side?(model: ModelRef, report: (stage: string) => void): Promise<Endpoint>
  /** Frees a helper model. */
  sideUnload?(model: ModelRef): Promise<void>
  /** Stop the engine program and free everything it holds. */
  stop(): Promise<void>
  state(): EngineState
}
