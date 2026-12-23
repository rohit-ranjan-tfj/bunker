// Reaching Bunker from another device on the home network: a phone on the sofa, a tablet in the kitchen.
//
// Off unless the user switches it on. The server then listens on every network this Mac is on, which takes a
// restart. A device still needs the password, or a one-time link from Settings. The connection is plain HTTP,
// not encrypted, so this is for a network the user trusts. The choice is kept in a small file because the
// launcher reads it before any of this code runs.

import { existsSync } from "node:fs"
import { chmod, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { renderSVG } from "@opencode/util/qr"
import type { AccessInfo } from "./api"
import type { Home } from "./home"
import { invalid, type createRouter } from "./router"
import { restartLater } from "./tools/self"

export const SHORTEST_PASSWORD = 8

/** Addresses only a home or office network gives out. A public address is never offered as a way in. */
export const isPrivate = (address: string) =>
  /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address) && !address.endsWith(".0")

export function createAccess(options: {
  readonly home: Home
  readonly router: ReturnType<typeof createRouter>
  /** Bunker's own source folder, where the launcher is. */
  readonly source: string
  /** What the server was started to listen on. Default: what the launcher said. */
  readonly listening?: string
  readonly port?: number
  readonly interfaces?: () => ReturnType<typeof os.networkInterfaces>
  readonly restart?: (script: string) => void
}) {
  const file = path.join(options.home.state, "listen")
  const launcher = path.join(options.source, "bin", "bunker")
  const listening = options.listening ?? process.env.BUNKER_LISTEN ?? "127.0.0.1"
  const port = options.port ?? Number(process.env.BUNKER_PORT ?? 4096)
  const wanted = async () =>
    (
      await Bun.file(file)
        .text()
        .catch(() => "")
    ).trim() === "lan"

  function addresses() {
    return Object.values((options.interfaces ?? os.networkInterfaces)())
      .flatMap((entries) => entries ?? [])
      .filter((entry) => entry.family === "IPv4" && !entry.internal && isPrivate(entry.address))
      .map((entry) => entry.address)
  }

  async function info(): Promise<AccessInfo> {
    const lan = await wanted()
    const active = listening !== "127.0.0.1" && listening !== "localhost"
    return {
      lan,
      active,
      restartNeeded: lan !== active,
      canRestart: existsSync(launcher),
      addresses: addresses(),
      port,
    }
  }

  options.router.get("/settings/access", info)

  options.router.put("/settings/access", async ({ body }) => {
    const input = await body<{ lan?: unknown }>()
    if (typeof input.lan !== "boolean") invalid("lan must be true or false.")
    if (!input.lan) await rm(file, { force: true })
    if (input.lan) {
      await writeFile(file, "lan\n")
      await chmod(file, 0o600)
    }
    return info()
  })

  // A link as a picture a phone's camera can read. Only links to this Mac are drawn.
  options.router.post("/settings/access/qr", async ({ body }) => {
    const { text } = await body<{ text?: unknown }>()
    if (typeof text !== "string" || text.length > 300) return invalid("Give the link to draw.")
    const host = URL.canParse(text) ? new URL(text) : undefined
    if (!host || host.protocol !== "http:" || !addresses().includes(host.hostname))
      return invalid("Only a link to this Mac on the home network can be drawn.")
    return { svg: renderSVG(text, { border: 2 }) }
  })

  // The user's own password in place of the generated one. The server reads it when it starts, and every
  // sign-in it has handed out is tied to the old one, so the restart signs every browser and device out.
  options.router.put("/settings/password", async ({ body }) => {
    const { password } = await body<{ password?: unknown }>()
    if (typeof password !== "string" || password.length < SHORTEST_PASSWORD)
      return invalid(`The password needs at least ${SHORTEST_PASSWORD} characters.`)
    if (password.length > 200 || !/^[\x20-\x7e]+$/.test(password) || password !== password.trim())
      return invalid("Use letters, digits and common symbols only, with no space at either end.")
    const target = path.join(options.home.state, "dev-password")
    await writeFile(target, `${password}\n`, { mode: 0o600 })
    await chmod(target, 0o600)
    return { restartNeeded: true, canRestart: existsSync(launcher) }
  })

  options.router.post("/restart", () => {
    if (!existsSync(launcher)) invalid("Bunker was not started by its launcher, so it cannot restart itself.")
    const restart = options.restart ?? ((script: string) => restartLater(script, options.source))
    restart(launcher)
    return { ok: true }
  })

  return { info }
}
