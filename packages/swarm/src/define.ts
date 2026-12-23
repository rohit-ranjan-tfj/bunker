// What a template is, and the tools the runner hands it.
//
// A template is a function that asks for agents and combines what they say. It never calls the model itself:
// every call goes through `tools.agent` or `tools.session`, which is what puts the agent on the board, holds it
// to the parallel limit, saves its output and lets a resumed run skip it.

import { isRecord, validate } from "./json"
import { SwarmError } from "./types"
import type { Json, JsonSchema } from "./types"

/** One text handed to a template. The id is what the final text cites, as `[id]`. */
export type SourceDocument = { id: string; title?: string; text: string }

/** One input of a template, described well enough to draw a form field and to check what the form sends. */
export type Field = {
  readonly name: string
  readonly label: string
  /**
   * `text` is one line, `longtext` several. `strings` is a list of short texts. `documents` is a list of
   * `{ id, title?, text }`. `directory` is an absolute folder path.
   */
  readonly type: "text" | "longtext" | "integer" | "strings" | "documents" | "directory"
  readonly required: boolean
  readonly help?: string
  /** Only integers have defaults. */
  readonly default?: number
  /** Smallest and largest value of an integer. */
  readonly min?: number
  readonly max?: number
}

export type Estimate = {
  readonly agents: number
  readonly stages: number
  /** Rounds of calls one after another at this parallel limit. Time is roughly this many calls long. */
  readonly waves: number
}

/** What a UI needs to offer a template: its name, a form, and how big a run will be. */
export type TemplateInfo = {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly fields: readonly Field[]
  /** True when the template runs agent sessions and so needs the host's `runSession`. */
  readonly needsSessions: boolean
  /**
   * How large a run with this input would be. Takes the form's input as it is, complete or not, and never
   * throws. `contextTokens` matters to templates that split their input to fit; it defaults to 8192.
   */
  estimate(input: unknown, limit: number, contextTokens?: number): Estimate
}

export type Template = TemplateInfo & {
  /** Checks an input and fills in defaults. Throws `SwarmError` with code `invalid_input`. */
  parse(input: unknown): Json
  run(tools: Tools, input: Json): Promise<RunResult>
}

export type RunResult = { text: string; data?: Json }

export type AgentRequest = {
  readonly system: string
  readonly user: string
  /** When set, the reply is parsed as JSON and checked against this before the agent counts as done. */
  readonly schema?: JsonSchema
  readonly maxTokens: number
  readonly temperature?: number
  /** Short name of the kind of agent. Sent to `complete` as "swarm:<label>". */
  readonly label: string
}

export type SessionRequest = { readonly agent: string; readonly prompt: string; readonly directory: string }

export type AgentDone<Data = undefined> = {
  readonly ok: true
  readonly id: string
  readonly role: string
  readonly text: string
  readonly data: Data
  readonly sessionID?: string
}

export type AgentFailed = { readonly ok: false; readonly id: string; readonly role: string; readonly error: string }

export type AgentResult<Data = undefined> = AgentDone<Data> | AgentFailed

export type Tools = {
  readonly model: string
  /** The host's names for the agents that sessions run as. */
  readonly agents: { readonly explore: string; readonly build: string }
  /** Puts stages on the board before their agents exist, so the board shows the road ahead. */
  stages(names: readonly string[]): void
  /**
   * Runs one tracked model call and resolves when it is done or has failed; it rejects only when the run is
   * cancelled. Pass `Data` together with a schema: the reply is checked against the schema, which is what
   * makes the type true.
   */
  agent<Data = undefined>(stage: string, role: string, request: AgentRequest): Promise<AgentResult<Data>>
  /** Like `agent`, for one full agent session run by the host. */
  session(stage: string, role: string, request: SessionRequest): Promise<AgentResult>
  /** Starts the work for every item at once. The runner's limit decides how many calls really overlap. */
  parallel<Item, Result>(
    items: readonly Item[],
    work: (item: Item, index: number) => Promise<Result>,
  ): Promise<Result[]>
  /** The results that succeeded. Fails the stage, and with it the run, when there are fewer than `needed`. */
  quorum<Data>(stage: string, results: readonly AgentResult<Data>[], needed: number): AgentDone<Data>[]
  /** The reply size to ask for: `preferred`, capped for small contexts. */
  replyTokens(preferred: number): number
  /**
   * Tokens left for the variable part of a prompt, given the reply size and the fixed part of the prompt.
   * Throws when the context is too small for the step to make sense.
   */
  room(maxTokens: number, fixed: string): number
}

export type Context<Input> = Tools & { readonly input: Input }

export function defineTemplate<Input>(definition: {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly fields: readonly Field[]
  readonly needsSessions?: boolean
  /** Agents per stage, in order, for this input. The estimate is derived from it. */
  shape(input: Input, contextTokens: number): number[]
  run(context: Context<Input>): Promise<RunResult>
}): Template {
  return {
    name: definition.name,
    title: definition.title,
    description: definition.description,
    fields: definition.fields,
    needsSessions: definition.needsSessions ?? false,
    estimate(input, limit, contextTokens = 8192) {
      const stages = definition.shape(fill<Input>(definition.fields, input), contextTokens)
      const parallel = limit >= 1 ? Math.floor(limit) : 1
      return {
        agents: stages.reduce((sum, agents) => sum + agents, 0),
        stages: stages.length,
        waves: stages.reduce((sum, agents) => sum + Math.ceil(agents / parallel), 0),
      }
    },
    parse(input) {
      if (!isRecord(input)) throw new SwarmError("The input must be an object.", "invalid_input")
      const errors = definition.fields.flatMap((field) => {
        const value = input[field.name]
        if (value === undefined || value === null)
          return field.required && field.default === undefined ? [`${field.label} is required.`] : []
        const problems = validate(fieldSchema(field), value, field.name)
        if (problems.length > 0) return problems
        return field.required && typeof value === "string" && value.trim() === "" ? [`${field.label} is empty.`] : []
      })
      if (errors.length > 0) throw new SwarmError(errors.join(" "), "invalid_input")
      return fill<Json>(definition.fields, input)
    },
    run: (tools, input) => definition.run({ ...tools, input: fill<Input>(definition.fields, input) }),
  }
}

const DOCUMENT: JsonSchema = {
  type: "object",
  properties: { id: { type: "string" }, title: { type: "string" }, text: { type: "string" } },
  required: ["id", "text"],
}

function fieldSchema(field: Field): JsonSchema {
  if (field.type === "integer") return { type: "integer", minimum: field.min, maximum: field.max }
  if (field.type === "strings") return { type: "array", items: { type: "string" } }
  if (field.type === "documents") return { type: "array", items: DOCUMENT, minItems: field.required ? 1 : 0 }
  return { type: "string" }
}

/**
 * The input with only the declared fields: each valid value kept, each missing or invalid one replaced by its
 * default. A required field with neither gets an empty value, which only an estimate ever sees, because
 * `parse` has already refused such an input.
 *
 * The cast to `Input` is the one place where a template's input type is asserted. It holds because `fields`
 * is that template's own description of `Input`.
 */
function fill<Input>(fields: readonly Field[], input: unknown) {
  const given = isRecord(input) ? input : {}
  return Object.fromEntries(
    fields.flatMap((field) => {
      const value = given[field.name]
      if (value !== undefined && value !== null && validate(fieldSchema(field), value).length === 0)
        return [[field.name, value]]
      if (field.default !== undefined) return [[field.name, field.default]]
      if (!field.required) return []
      return [[field.name, field.type === "documents" || field.type === "strings" ? [] : ""]]
    }),
  ) as Input
}
