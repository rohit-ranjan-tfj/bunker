// The public shapes of the browser package: what a session accepts, returns and reports.

export type Viewport = { readonly width: number; readonly height: number }

export type Box = { readonly x: number; readonly y: number; readonly width: number; readonly height: number }

/** Fields only the user may type into. */
export type FieldKind = "password" | "one-time-code" | "payment-card"

export type Policy = {
  /** `ask`: a new site needs the user's approval. `allow-listed`: only sites in `allow`. `open`: any public site. */
  readonly mode: "ask" | "allow-listed" | "open"
  /**
   * Host patterns: "example.org", "*.wikipedia.org" (the domain and every subdomain), "127.0.0.1:8080" (one port).
   * A bare scheme such as "file:" allows that scheme. Private addresses and non-web schemes are open only when listed.
   */
  readonly allow: readonly string[]
  /** Host patterns that are always refused. A block wins over an allow. */
  readonly block: readonly string[]
}

export type ApprovalRequest =
  | { readonly kind: "navigate"; readonly session: string; readonly url: string; readonly site: string }
  /** `control` names what the agent is about to press; `target` is where the form sends its data. */
  | {
      readonly kind: "submit"
      readonly session: string
      readonly url: string
      readonly control: string
      readonly target: string
    }
  | { readonly kind: "download"; readonly session: string; readonly url: string; readonly filename: string }

export type Approve = (request: ApprovalRequest) => Promise<boolean>

/** An element from the latest snapshot, or a point in the viewport in CSS pixels. */
export type Target = { readonly ref: string } | { readonly x: number; readonly y: number }

export type Action =
  | ({ readonly type: "click"; /** 2 for a double click, 3 for a triple click. */ readonly count?: number } & Target)
  | { readonly type: "type"; readonly ref?: string; readonly text: string; readonly submit?: boolean }
  | { readonly type: "press"; readonly key: string }
  | {
      readonly type: "scroll"
      readonly direction: "up" | "down" | "left" | "right"
      /** Pixels. */ readonly amount?: number
    }
  | { readonly type: "select"; readonly ref: string; readonly value: string }
  | ({ readonly type: "hover" } & Target)
  | { readonly type: "wait"; readonly ms: number }
  | { readonly type: "navigate"; readonly url: string }
  | { readonly type: "back" }
  | { readonly type: "forward" }
  | { readonly type: "reload" }

export type ActionResult = {
  readonly ok: boolean
  /** Written for a language model to read. */
  readonly message: string
  readonly urlChanged: boolean
  /**
   * Why it failed. `needs-user`: only the user may do this (a password, a code, card details). `denied`: the user
   * said no. `blocked`: the policy refused it. `error`: anything else.
   */
  readonly code?: "needs-user" | "denied" | "blocked" | "error"
}

export type SnapshotElement = {
  readonly ref: string
  readonly role: string
  readonly name: string
  /** "(hidden)" for password, code and card fields. */
  readonly value?: string
  readonly checked?: boolean | "mixed"
  readonly disabled?: boolean
  /** Inside the viewport right now. */
  readonly visible: boolean
  readonly sensitive?: FieldKind
  readonly box: Box
}

export type Snapshot = {
  readonly url: string
  readonly title: string
  /** One line per meaningful node, the visible part of the page first. */
  readonly text: string
  /** Every element a model can act on, whether or not `text` was cut before reaching it. */
  readonly elements: readonly SnapshotElement[]
  readonly truncated: boolean
}

export type Screenshot = {
  readonly data: Uint8Array
  readonly mime: "image/jpeg" | "image/png"
  /** Viewport size in CSS pixels; the image has the same size. */
  readonly width: number
  readonly height: number
}

/** One picture of the live view. */
export type LiveFrame = {
  readonly data: Uint8Array
  readonly mime: "image/jpeg"
  /** Viewport size in CSS pixels. Scale pointer positions on the image to this before calling `userInput`. */
  readonly width: number
  readonly height: number
  readonly url: string
  readonly title: string
  readonly at: number
}

export type UserInput =
  | {
      readonly type: "click"
      readonly x: number
      readonly y: number
      readonly button?: "left" | "right" | "middle"
      readonly count?: number
    }
  | { readonly type: "move"; readonly x: number; readonly y: number }
  | { readonly type: "wheel"; readonly x: number; readonly y: number; readonly deltaX: number; readonly deltaY: number }
  /** A key or chord as the DOM names it: "a", "Enter", "ArrowLeft", "Control+c". */
  | { readonly type: "key"; readonly key: string }
  | { readonly type: "text"; readonly text: string }

export type BrowserEvent =
  | { readonly type: "navigation"; readonly session: string; readonly url: string; readonly title: string }
  | { readonly type: "navigation-blocked"; readonly session: string; readonly url: string; readonly reason: string }
  | { readonly type: "action"; readonly session: string; readonly action: Action; readonly result: ActionResult }
  | {
      readonly type: "download-blocked"
      readonly session: string
      readonly url: string
      readonly filename: string
      readonly reason: string
    }
  | {
      readonly type: "download-saved"
      readonly session: string
      readonly url: string
      readonly filename: string
      readonly path: string
    }
  | { readonly type: "approval-asked"; readonly session: string; readonly request: ApprovalRequest }
  | {
      readonly type: "approval-answered"
      readonly session: string
      readonly request: ApprovalRequest
      readonly approved: boolean
    }
  | { readonly type: "control"; readonly session: string; readonly owner: "user" | "agent" }
  | { readonly type: "closed"; readonly session: string }

export type Session = {
  readonly id: string
  readonly url: () => string
  readonly title: () => string
  readonly viewport: Viewport
  /**
   * Direct navigation for the app and the user: checked against the policy, but it does not wait for the agent's
   * turn. An agent navigates with `act({ type: "navigate" })`.
   */
  readonly goto: (url: string) => Promise<ActionResult>
  readonly back: () => Promise<ActionResult>
  readonly forward: () => Promise<ActionResult>
  readonly reload: () => Promise<ActionResult>
  readonly snapshot: (options?: { readonly limit?: number }) => Promise<Snapshot>
  /** One agent action. Waits while the user has control, and for earlier actions to finish. */
  readonly act: (action: Action) => Promise<ActionResult>
  readonly screenshot: (options?: {
    readonly format?: "jpeg" | "png"
    readonly quality?: number
  }) => Promise<Screenshot>
  /** Readable page text, main content first. */
  readonly text: (options?: { readonly limit?: number }) => Promise<string>
  /** Live view. Frames arrive while at least one listener is subscribed. Returns the unsubscribe function. */
  readonly frames: (listener: (frame: LiveFrame) => void) => () => void
  readonly events: (listener: (event: BrowserEvent) => void) => () => void
  readonly control: (owner: "user" | "agent") => void
  readonly controller: () => "user" | "agent"
  /** Resolves when the agent may act: at once, or when the user hands control back. */
  readonly agentTurn: () => Promise<void>
  /** Raw input from the user's take-over, at viewport coordinates. Not restricted by the typing rules. */
  readonly userInput: (input: UserInput) => Promise<void>
  readonly close: () => Promise<void>
  readonly closed: () => boolean
}
