import type { Message, Session, Part, SnapshotFileDiff, SessionStatus, Provider } from "@bunker/compat/v1"
import type { FileDiffInfo } from "@bunker/compat/v1"
import { createSimpleContext } from "@bunker/kit/context"
import { PreloadMultiFileDiffResult } from "@pierre/diffs/ssr"

export type NormalizedProviderListResponse = {
  all: Map<string, Provider>
  defaultModel?: {
    providerID: string
    modelID: string
  } | null
  default: {
    [key: string]: string
  }
  connected: Array<string>
}

type Data = {
  agent?: {
    name: string
    color?: string
  }[]
  provider?: NormalizedProviderListResponse
  session: Session[]
  session_status: {
    [sessionID: string]: SessionStatus
  }
  session_diff: {
    [sessionID: string]: (SnapshotFileDiff | FileDiffInfo)[]
  }
  session_diff_preload?: {
    [sessionID: string]: PreloadMultiFileDiffResult<any>[]
  }
  message: {
    [sessionID: string]: Message[]
  }
  part: {
    [messageID: string]: Part[]
  }
  part_text_accum_delta?: {
    [partID: string]: string
  }
}

export type NavigateToSessionFn = (sessionID: string) => void

export type SpeechControls = {
  readonly speaking: () => string | undefined
  readonly speak: (id: string, text: string) => void
  readonly stop: () => void
}

export type SessionHrefFn = (sessionID: string) => string

export const { use: useData, provider: DataProvider } = createSimpleContext({
  name: "Data",
  init: (props: {
    data: Data
    directory: string
    sessionID?: string
    onNavigateToSession?: NavigateToSessionFn
    onSessionHref?: SessionHrefFn
    /** The name to show for a model, where the host knows a friendlier one than its id. */
    modelName?: (providerID: string, modelID: string) => string | undefined
    /** Reading answers aloud, where the host can. `speaking` is the id of the part being read. */
    speech?: SpeechControls
  }) => {
    return {
      get speech() {
        return props.speech
      },
      modelName: (providerID: string, modelID: string) => props.modelName?.(providerID, modelID),
      get store() {
        return props.data
      },
      get directory() {
        return props.directory
      },
      get sessionID() {
        return props.sessionID
      },
      navigateToSession: props.onNavigateToSession,
      sessionHref: props.onSessionHref,
    }
  },
})
