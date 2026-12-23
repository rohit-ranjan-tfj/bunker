// Bunker: serves the core's full-text session search to the web app.

import { SessionSearch } from "@opencode/core/session/search"
import { ServiceUnavailableError } from "@opencode/protocol/errors"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"

export const HistoryHandler = HttpApiBuilder.group(Api, "server.history", (handlers) =>
  Effect.gen(function* () {
    const search = yield* SessionSearch.Service
    return handlers.handle(
      "history.search",
      Effect.fn("server.history.search")(function* (request) {
        const output = yield* search
          .search({ query: request.query.query, limit: request.query.limit, subagents: false })
          .pipe(
            Effect.mapError(
              (error) => new ServiceUnavailableError({ message: error.reason, service: "session-search" }),
            ),
          )
        return { data: output.results ?? [] }
      }),
    )
  }),
)
