// Bunker: full-text search over every conversation, for the app's history search. The core already keeps the
// index (session/search.ts) for its own agent tool; this exposes the same search to the web app.

import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { ServiceUnavailableError } from "../errors.js"

const Match = Schema.Struct({
  messageID: Schema.String.pipe(Schema.optional),
  type: Schema.String,
  time: Schema.String,
  snippet: Schema.String,
})

const Result = Schema.Struct({
  sessionID: Schema.String,
  title: Schema.String,
  directory: Schema.String,
  created: Schema.String,
  updated: Schema.String,
  parentID: Schema.String.pipe(Schema.optional),
  matches: Schema.Array(Match),
})

export const HistoryGroup = HttpApiGroup.make("server.history")
  .add(
    HttpApiEndpoint.get("history.search", "/api/experimental/history/search", {
      query: Schema.Struct({
        query: Schema.String,
        limit: Schema.NumberFromString.pipe(Schema.optional),
      }),
      success: Schema.Struct({ data: Schema.Array(Result) }),
      error: ServiceUnavailableError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.history.search",
        summary: "Search conversation history",
        description:
          "Full-text search over session titles and message text. Returns the best sessions with a short excerpt around each match.",
      }),
    ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "history",
      description: "Experimental conversation history search.",
    }),
  )
