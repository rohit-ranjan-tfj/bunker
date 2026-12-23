// Shared shapes for the swarm orchestrator.
//
// `Run` is the whole live board: stages in order, every agent in them, and what each one produced. It is plain
// JSON, so the host can store it, send it to a UI and hand it back for a resume without converting anything.

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json }

/** The part of JSON Schema that this package checks replies against. */
export type JsonSchema = {
  readonly type?: "object" | "array" | "string" | "number" | "integer" | "boolean"
  readonly description?: string
  readonly properties?: Readonly<Record<string, JsonSchema>>
  readonly required?: readonly string[]
  readonly items?: JsonSchema
  readonly enum?: readonly (string | number | boolean | null)[]
  readonly minItems?: number
  readonly maxItems?: number
  readonly minimum?: number
  readonly maximum?: number
}

export type Message = { role: "system" | "user" | "assistant"; content: string }

export type CompleteRequest = {
  model: string
  messages: Message[]
  /** JSON Schema the reply must satisfy. The engine may or may not enforce it, so always validate. */
  schema?: JsonSchema
  maxTokens?: number
  temperature?: number
  signal?: AbortSignal
  /** Shown in usage records, e.g. "swarm:voter". */
  label?: string
}

export type CompleteResult = { text: string; promptTokens?: number; completionTokens?: number; durationMs?: number }

export type Complete = (request: CompleteRequest) => Promise<CompleteResult>

/** For templates whose agents need tools (reading files, editing): one full agent session run by the host. */
export type RunSession = (request: {
  agent: string
  prompt: string
  directory: string
  model: string
  signal?: AbortSignal
}) => Promise<{ text: string; sessionID?: string }>

export type Store = {
  load(id: string): Promise<Run | undefined>
  save(run: Run): Promise<void>
  list(): Promise<Run[]>
  remove(id: string): Promise<void>
}

export type RunStatus = "queued" | "running" | "done" | "failed" | "cancelled"

/** `skipped` means the stage did not finish: the run was cancelled, failed earlier, or never needed it. */
export type StageStatus = "queued" | "running" | "done" | "failed" | "skipped"

export type AgentStatus = "queued" | "running" | "done" | "failed" | "skipped"

export type AgentState = {
  /** "<stage>/<role>" in slug form. The same agent gets the same id every time, so a resumed run finds it again. */
  id: string
  /** What the board shows, e.g. "voter 3" or "critic: clarity". */
  role: string
  /** A plain model call, or a full agent session run by the host. */
  kind: "call" | "session"
  status: AgentStatus
  startedAt?: number
  endedAt?: number
  /** Calls made for this agent: the retry after an invalid reply counts, and so does every resume. */
  attempts: number
  promptTokens: number
  completionTokens: number
  /** The first 200 characters of the output, on one line. */
  preview?: string
  output?: string
  /** The parsed reply, when the agent had a schema. */
  data?: Json
  error?: string
  sessionID?: string
  /** Hash of the prompt. A resumed run reuses a finished agent only while its prompt is unchanged. */
  fingerprint: string
}

export type Stage = { name: string; status: StageStatus; agents: AgentState[] }

export type Run = {
  id: string
  template: string
  title: string
  /** The template's input after checking, with defaults filled in. */
  input: Json
  model: string
  status: RunStatus
  stages: Stage[]
  result?: { text: string; data?: Json }
  error?: string
  createdAt: number
  updatedAt: number
  finishedAt?: number
  tokens: { prompt: number; completion: number }
}

export type SwarmEvent =
  /** Sent on every change, with the whole run as it is now. */
  | { type: "run.updated"; run: Run }
  /** Sent just before the `run.updated` of a change to one agent, for a board that redraws one card. */
  | { type: "agent.updated"; runID: string; stage: string; agent: AgentState }
  | { type: "run.removed"; runID: string }
  /** The store rejected a write. The run goes on, but it may not survive a crash. */
  | { type: "store.failed"; runID: string; message: string }

/**
 * `invalid_input`, `unknown_template`, `no_sessions` and `not_found` are thrown to the caller of the swarm.
 * `quorum`, `budget` and `cancelled` end a run from inside and show up as the run's status and `error`.
 */
export class SwarmError extends Error {
  constructor(
    message: string,
    readonly code:
      | "invalid_input"
      | "unknown_template"
      | "no_sessions"
      | "not_found"
      | "quorum"
      | "budget"
      | "cancelled",
  ) {
    super(message)
    this.name = "SwarmError"
  }
}
