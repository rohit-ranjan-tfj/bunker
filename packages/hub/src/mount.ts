// Mounts the hub into the server: requests under `/api/bunker` are checked with the server's own credentials and
// handed to the hub; everything else goes on to the server's API untouched.

import { authorizedRequest, unauthorizedResponse } from "@opencode/server/middleware/authorization"
import { Effect, Option } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { createHub, prefix, type HubOptions } from "./hub"
import { openPath } from "./preview"

export const mount = Effect.fn("bunker.mount")(function* (options: HubOptions & { readonly password: string }) {
  const hub = yield* Effect.acquireRelease(
    Effect.promise(() => createHub(options)),
    (created) => Effect.promise(() => created.close()),
  )
  const auth = { password: Option.some(options.password), username: "opencode" }
  const transform = <E, R>(api: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const path = request.url.split(/[?#]/, 1)[0]
      if (path !== prefix && !path.startsWith(`${prefix}/`)) return yield* api
      // A preview is read by a frame, which cannot sign in: its address carries a long random key instead.
      const open = request.method === "GET" && path.startsWith(`${prefix}${openPath}`)
      if (!open && !(yield* authorizedRequest(request, auth))) return unauthorizedResponse(request)
      const web = yield* HttpServerRequest.toWeb(request).pipe(Effect.option)
      if (Option.isNone(web)) return HttpServerResponse.empty({ status: 400 })
      const response = yield* Effect.promise(() => hub.fetch(web.value))
      return HttpServerResponse.fromWeb(response)
    })
  return { hub, transform }
})

export * as Bunker from "./mount"
