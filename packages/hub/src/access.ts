// Reaching Bunker from another device on the home network: a phone on the sofa, a tablet in the kitchen.
//
// Off unless the user switches it on. The server itself only ever listens on this Mac. Switching this on opens
// an encrypted door beside it (door.ts): an HTTPS port on the home network that leads to the server, with a
// certificate signed by an authority Bunker makes on this Mac (certificates.ts). A device trusts that authority
// once, and still needs the password or a one-time link from Settings. Nothing unencrypted leaves this Mac.

import { existsSync } from "node:fs"
import { chmod, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { renderSVG } from "@opencode/util/qr"
import type { AccessInfo } from "./api"
import { ensureCertificates, type Certificates } from "./certificates"
import { openDoor, type Door } from "./door"
import { setupHandler } from "./door-page"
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
  /** The server's own port, which only this Mac can reach. */
  readonly port?: number
  /** The HTTPS port for other devices, and the port of the page that hands out the certificate. */
  readonly securePort?: number
  readonly setupPort?: number
  readonly interfaces?: () => ReturnType<typeof os.networkInterfaces>
  /** This Mac's name on the network, without `.local`. */
  readonly localName?: () => Promise<string | undefined>
  readonly restart?: (script: string) => void
  readonly certificates?: typeof ensureCertificates
  readonly door?: typeof openDoor
  /** Shows a file in the Finder. */
  readonly reveal?: (file: string) => void
}) {
  const file = path.join(options.home.state, "listen")
  const launcher = path.join(options.source, "bin", "bunker")
  const port = options.port ?? Number(process.env.BUNKER_PORT ?? 4096)
  const securePort = options.securePort ?? Number(process.env.BUNKER_SECURE_PORT ?? port + 1)
  const setupPort = options.setupPort ?? Number(process.env.BUNKER_SETUP_PORT ?? port + 2)
  const state: { door?: Door; made?: Certificates; problem?: string; name?: string; title?: string } = {}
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

  /** `kitchen-mac.local`: the name other devices on the network find this Mac by, whatever its address is today. */
  async function localName() {
    if (state.name) return state.name
    const asked = options.localName ?? scutilName
    const name = (await asked().catch(() => undefined))?.trim()
    const host = os.hostname()
    // Lower case, as browsers write it: a link and the certificate must name this Mac the same way.
    state.title = name ?? host.replace(/\.local$/, "")
    state.name = (name ? `${name}.local` : host.endsWith(".local") ? host : undefined)?.toLowerCase()
    return state.name
  }

  /** Where devices find Bunker: by name when this Mac has one, else by its first address. */
  const origin = () => {
    const host = state.made?.names[0] ?? state.made?.addresses[0]
    return host && state.door ? `https://${host}:${state.door.port}` : undefined
  }

  const page = setupHandler(() => {
    const link = origin()
    return state.made && link
      ? { label: state.made.label, fingerprint: state.made.fingerprint, authority: state.made.authority, link }
      : undefined
  })

  /** Makes what is running match what the user chose. One at a time, so two changes cannot cross. */
  const turns = { last: Promise.resolve() }
  function apply() {
    const next = turns.last.then(async () => {
      if (!(await wanted())) {
        await state.door?.close()
        state.door = undefined
        state.problem = undefined
        return
      }
      try {
        const name = await localName()
        const made = await (options.certificates ?? ensureCertificates)({
          folder: path.join(options.home.state, "tls"),
          label: `Bunker on ${state.title ?? "this Mac"}`,
          names: name ? [name] : [],
          addresses: addresses(),
        })
        // A new address (another Wi-Fi) means a new certificate: put it in without closing the door.
        if (state.door && made.certificate !== state.made?.certificate) state.door.replace(made.certificate, made.key)
        state.made = made
        state.door ??= await (options.door ?? openDoor)({
          certificate: made.certificate,
          key: made.key,
          port: securePort,
          setupPort,
          target: { port },
          setup: page,
        })
        state.problem = undefined
      } catch (cause) {
        state.problem = cause instanceof Error ? cause.message : String(cause)
      }
    })
    turns.last = next.catch(() => undefined)
    return next
  }

  async function info(): Promise<AccessInfo> {
    await apply()
    const lan = await wanted()
    const { door, made } = state
    return {
      lan,
      active: door !== undefined,
      canRestart: existsSync(launcher),
      addresses: addresses(),
      port,
      ...(door && made
        ? {
            secure: {
              port: door.port,
              setupPort: door.setupPort,
              name: made.names[0],
              addresses: made.addresses,
              fingerprint: made.fingerprint,
              label: made.label,
              file: made.authorityFile,
              expires: made.expires,
            },
          }
        : {}),
      ...(state.problem ? { problem: state.problem } : {}),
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
    // Takes effect at once: the door opens or closes while the server keeps running.
    return info()
  })

  // A link as a picture a phone's camera can read. Only two kinds are drawn: a link into Bunker through the
  // encrypted door, and the address of the page that hands out the certificate.
  options.router.post("/settings/access/qr", async ({ body }) => {
    const { text } = await body<{ text?: unknown }>()
    if (typeof text !== "string" || text.length > 300) return invalid("Give the link to draw.")
    const link = URL.canParse(text) ? new URL(text) : undefined
    const { door, made } = state
    const mine = (hosts: readonly string[], scheme: string, at: number) =>
      link !== undefined && link.protocol === scheme && hosts.includes(link.hostname) && Number(link.port) === at
    const drawable =
      door !== undefined &&
      made !== undefined &&
      (mine([...made.names, ...made.addresses], "https:", door.port) || mine(made.addresses, "http:", door.setupPort))
    if (!drawable) return invalid("Only a link to this Mac on the home network can be drawn.")
    return { svg: renderSVG(text, { border: 2 }) }
  })

  // Shows the certificate file in the Finder, for sending it to a device by AirDrop instead of over the Wi-Fi.
  options.router.post("/settings/access/reveal", () => {
    const made = state.made
    if (!made) return invalid("There is no certificate yet. Switch on access from other devices first.")
    const reveal = options.reveal ?? ((target: string) => void Bun.spawn(["/usr/bin/open", "-R", target]))
    reveal(made.authorityFile)
    return { ok: true }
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

  // Open the door at start when the user left it on.
  void apply()

  return {
    info,
    async close() {
      await turns.last
      await state.door?.close()
      state.door = undefined
    },
  }
}

/** The name macOS announces this Mac under on the local network. */
async function scutilName() {
  const child = Bun.spawn(["/usr/sbin/scutil", "--get", "LocalHostName"], { stdout: "pipe", stderr: "ignore" })
  const [code, text] = await Promise.all([child.exited, new Response(child.stdout).text()])
  return code === 0 && /^[A-Za-z0-9-]+$/.test(text.trim()) ? text.trim() : undefined
}
