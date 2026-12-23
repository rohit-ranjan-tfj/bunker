// The shapes the two drivers share: how a model is called, and what it may decide.

export type Part =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly mime: string; readonly data: Uint8Array }

export type Message = { readonly role: "system" | "user" | "assistant"; readonly content: string | Part[] }

/** The model call, injected by the app. The package never loads or talks to a model itself. */
export type Complete = (request: {
  messages: Message[]
  /** JSON schema of the reply, for engines that can constrain their output. */
  schema?: object
  maxTokens?: number
  temperature?: number
  signal?: AbortSignal
}) => Promise<{ text: string }>

/** One decision of a model, whichever driver produced it. */
export type StepAction = {
  readonly action: "click" | "type" | "press" | "scroll" | "navigate" | "back" | "wait" | "read" | "done" | "ask_user"
  /** An element of the latest snapshot (snapshot driver). */
  readonly ref?: string
  /** A point in the viewport, in CSS pixels (MolmoWeb driver). */
  readonly x?: number
  readonly y?: number
  /** 2 for a double click, 3 for a triple click. */
  readonly count?: number
  /** What to type, or the question for `ask_user`. */
  readonly text?: string
  /** Press Enter after typing. */
  readonly submit?: boolean
  readonly url?: string
  readonly key?: string
  readonly direction?: "up" | "down"
  /** Pixels to scroll. */
  readonly amount?: number
  /** How long to wait. */
  readonly ms?: number
  readonly answer?: string
}

/** A model reply turned into an action, or the reason it could not be. */
export type Parsed =
  | { readonly ok: true; readonly thought: string; readonly action: StepAction }
  | { readonly ok: false; readonly thought: string; readonly error: string }

/** JSON.parse that answers undefined for text that is not JSON. */
export function json(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
