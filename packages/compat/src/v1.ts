// Message, part and session shapes of the v1 API. The session views in @bunker/session-ui still render these;
// @bunker/web converts the current server's messages into them (see packages/web/src/data/transcript.ts).
// The goal is to move the views onto the current shapes and delete this file.
export type * from "./v1.gen"
export type { FileDiffInfo } from "@opencode/client"
