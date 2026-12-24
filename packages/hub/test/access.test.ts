import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import tls from "node:tls"
import type { AccessInfo } from "../src/api"
import { createAccess, isPrivate } from "../src/access"
import type { DoorOptions } from "../src/door"
import { resolveHome } from "../src/home"
import { createRouter } from "../src/router"

describe("access from the home network", () => {
  const cleanup: (() => Promise<unknown>)[] = []
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((stop) => stop()))
  })

  /** `real` makes real certificates and opens a real door on free ports; otherwise both are stand-ins. */
  async function start(input: { real?: boolean; target?: number; failing?: string } = {}) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "bunker-access-"))
    cleanup.push(() => rm(dir, { recursive: true, force: true }))
    const home = resolveHome(dir)
    const restarted: string[] = []
    const revealed: string[] = []
    const doors: { options: DoorOptions; open: boolean; replaced: number }[] = []
    const network = { address: "192.168.1.23" }
    const make = () => {
      const router = createRouter("/api/bunker")
      const access = createAccess({
        home,
        router,
        source: path.resolve(import.meta.dir, "../../.."),
        port: input.target ?? 4096,
        ...(input.real ? { securePort: 0, setupPort: 0 } : {}),
        localName: async () => "Kitchen-Mac",
        reveal: (file) => revealed.push(file),
        ...(input.real
          ? {}
          : {
              certificates: async (wanted) => ({
                authorityFile: path.join(wanted.folder, "bunker-certificate.crt"),
                authority: "AUTHORITY",
                certificate: `CERTIFICATE for ${[...wanted.names, ...wanted.addresses].join(" ")}`,
                key: "KEY",
                fingerprint: "AB CD",
                label: wanted.label,
                names: wanted.names,
                addresses: wanted.addresses,
                expires: 1_900_000_000_000,
              }),
              door: async (options) => {
                if (input.failing) throw new Error(input.failing)
                const record = { options, open: true, replaced: 0 }
                doors.push(record)
                return {
                  port: options.port,
                  setupPort: options.setupPort,
                  replace: () => void record.replaced++,
                  close: async () => void (record.open = false),
                }
              },
            }),
        restart: (script) => restarted.push(script),
        interfaces: () =>
          ({
            lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
            en0: [
              { address: network.address, family: "IPv4", internal: false },
              { address: "fe80::1", family: "IPv6", internal: false },
            ],
            // A public address, as on a phone hotspot or a direct line: never offered.
            en5: [{ address: "81.2.69.160", family: "IPv4", internal: false }],
          }) as never,
      })
      cleanup.push(() => access.close())
      return async <T>(method: string, route: string, body?: unknown) => {
        const response = await router.fetch(
          new Request(`http://bunker.test/api/bunker${route}`, {
            method,
            headers: { "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
          }),
        )
        return { status: response.status, body: (await response.json()) as T }
      }
    }
    return { home, restarted, revealed, doors, network, make, call: make() }
  }

  test("it is off until switched on, and switching it on opens the door at once", async () => {
    const { call, home, doors } = await start()
    expect((await call<AccessInfo>("GET", "/settings/access")).body).toEqual({
      lan: false,
      active: false,
      canRestart: true,
      addresses: ["192.168.1.23"],
      port: 4096,
    })
    expect(doors).toHaveLength(0)
    const on = await call<AccessInfo>("PUT", "/settings/access", { lan: true })
    expect(on.body).toMatchObject({
      lan: true,
      active: true,
      secure: {
        port: 4097,
        setupPort: 4098,
        name: "kitchen-mac.local",
        addresses: ["192.168.1.23"],
        fingerprint: "AB CD",
        label: "Bunker on Kitchen-Mac",
      },
    })
    // The door leads to the server on this Mac, and the certificate is for this Mac's name and address.
    expect(doors).toHaveLength(1)
    expect(doors[0]?.options.target).toEqual({ port: 4096 })
    expect(doors[0]?.options.certificate).toBe("CERTIFICATE for kitchen-mac.local 192.168.1.23")
    expect((await stat(path.join(home.state, "listen"))).mode & 0o777).toBe(0o600)

    const off = await call<AccessInfo>("PUT", "/settings/access", { lan: false })
    expect(off.body).toMatchObject({ lan: false, active: false })
    expect(off.body.secure).toBeUndefined()
    expect(doors[0]?.open).toBe(false)
    expect((await call<unknown>("PUT", "/settings/access", { lan: "yes" })).status).toBe(400)
  })

  test("the door opens by itself at the next start, and a new address gets a new certificate", async () => {
    const { call, make, doors, network } = await start()
    await call<AccessInfo>("PUT", "/settings/access", { lan: true })
    const after = make()
    expect((await after<AccessInfo>("GET", "/settings/access")).body).toMatchObject({ lan: true, active: true })
    expect(doors).toHaveLength(2)
    // Another Wi-Fi: same door, new certificate.
    network.address = "10.0.0.8"
    const moved = await after<AccessInfo>("GET", "/settings/access")
    expect(moved.body.secure?.addresses).toEqual(["10.0.0.8"])
    expect(doors).toHaveLength(2)
    expect(doors[1]?.replaced).toBe(1)
  })

  test("a door that cannot be opened is reported, not hidden", async () => {
    const { call } = await start({ failing: "The port is taken." })
    const on = await call<AccessInfo>("PUT", "/settings/access", { lan: true })
    expect(on.body).toMatchObject({ lan: true, active: false, problem: "The port is taken." })
    expect(on.body.secure).toBeUndefined()
  })

  test("only links to this Mac through the door, or to its certificate page, are drawn as a code", async () => {
    const { call } = await start()
    const draw = async (text: unknown) => (await call<{ svg: string }>("POST", "/settings/access/qr", { text })).status
    // Nothing is drawn while the door is closed.
    expect(await draw("https://kitchen-mac.local:4097/#pair=abc")).toBe(400)
    await call<AccessInfo>("PUT", "/settings/access", { lan: true })
    const drawn = await call<{ svg: string }>("POST", "/settings/access/qr", {
      text: "https://kitchen-mac.local:4097/#pair=abc",
    })
    expect(drawn.status).toBe(200)
    expect(drawn.body.svg).toStartWith("<svg")
    // However the name is capitalised: a browser writes it in lower case either way.
    expect(await draw("https://Kitchen-Mac.local:4097/#pair=abc")).toBe(200)
    expect(await draw("https://192.168.1.23:4097/#pair=abc")).toBe(200)
    expect(await draw("http://192.168.1.23:4098/")).toBe(200)
    // Never an unencrypted way into Bunker, another computer, or another port.
    expect(await draw("http://192.168.1.23:4096/#pair=abc")).toBe(400)
    expect(await draw("http://192.168.1.23:4097/#pair=abc")).toBe(400)
    expect(await draw("https://192.168.1.23:4096/#pair=abc")).toBe(400)
    expect(await draw("https://example.com:4097/#pair=abc")).toBe(400)
    expect(await draw("https://81.2.69.160:4097/")).toBe(400)
    expect(await draw("javascript:alert(1)")).toBe(400)
    expect(await draw(undefined)).toBe(400)
  })

  test("the certificate file can be shown in the Finder once there is one", async () => {
    const { call, revealed, home } = await start()
    expect((await call<unknown>("POST", "/settings/access/reveal")).status).toBe(400)
    await call<AccessInfo>("PUT", "/settings/access", { lan: true })
    expect((await call<{ ok: boolean }>("POST", "/settings/access/reveal")).body).toEqual({ ok: true })
    expect(revealed).toEqual([path.join(home.state, "tls", "bunker-certificate.crt")])
  })

  test("for real: a device that trusts the certificate reaches the server, encrypted, and can fetch the certificate", async () => {
    const inner = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("the server") })
    cleanup.push(() => inner.stop(true))
    const { call, home } = await start({ real: true, target: inner.port })
    const on = await call<AccessInfo>("PUT", "/settings/access", { lan: true })
    expect(on.body.problem).toBeUndefined()
    const secure = on.body.secure!
    expect(secure.fingerprint).toMatch(/^([0-9A-F]{2} ){31}[0-9A-F]{2}$/)
    // The key of the authority is readable by this account only.
    expect((await stat(path.join(home.state, "tls", "authority.key"))).mode & 0o777).toBe(0o600)

    const page = await fetch(`http://127.0.0.1:${secure.setupPort}/`)
    expect(page.headers.get("content-type")).toStartWith("text/html")
    const text = await page.text()
    expect(text).toContain(secure.fingerprint)
    expect(text).toContain(`https://kitchen-mac.local:${secure.port}`)
    const file = await fetch(`http://127.0.0.1:${secure.setupPort}/bunker-certificate.crt`)
    expect(file.headers.get("content-type")).toBe("application/x-x509-ca-cert")
    const authority = await file.text()
    expect(authority).toBe(await readFile(secure.file, "utf8"))
    // The certificate page gives no way into Bunker.
    expect((await fetch(`http://127.0.0.1:${secure.setupPort}/api/bunker/status`)).status).toBe(404)
    expect((await fetch(`http://127.0.0.1:${secure.setupPort}/`, { method: "POST" })).status).toBe(405)

    // With the downloaded certificate trusted, and asking for this Mac by its name, the server answers.
    const answer = await new Promise<string>((resolve, reject) => {
      const socket = tls.connect(
        { host: "127.0.0.1", port: secure.port, servername: "kitchen-mac.local", ca: authority },
        () => socket.write("GET / HTTP/1.1\r\nhost: kitchen-mac.local\r\nconnection: close\r\n\r\n"),
      )
      const parts: string[] = []
      socket.on("data", (data: Buffer) => parts.push(String(data)))
      socket.on("end", () => resolve(parts.join("")))
      socket.on("error", reject)
    })
    expect(answer).toEndWith("the server")
    // Without it, the device refuses the connection.
    const untrusted = new Promise<void>((resolve, reject) => {
      const socket = tls.connect({ host: "127.0.0.1", port: secure.port, servername: "kitchen-mac.local" }, () =>
        reject(new Error("an untrusted connection was accepted")),
      )
      socket.on("error", () => resolve())
    })
    await untrusted

    const off = await call<AccessInfo>("PUT", "/settings/access", { lan: false })
    expect(off.body.active).toBe(false)
    expect(fetch(`http://127.0.0.1:${secure.setupPort}/`)).rejects.toThrow()
  })

  test("a password of the user's own replaces the generated one, readable by this account only", async () => {
    const { call, home } = await start()
    const file = path.join(home.state, "dev-password")
    await writeFile(file, "generated\n")
    const set = (password: unknown) =>
      call<{ restartNeeded?: boolean; canRestart?: boolean }>("PUT", "/settings/password", { password })
    expect((await set("short")).status).toBe(400)
    expect((await set("line\nbreak-inside")).status).toBe(400)
    expect((await set(" space-at-the-start")).status).toBe(400)
    expect((await set("caf\u00e9-au-lait-9")).status).toBe(400)
    expect((await set(12345678)).status).toBe(400)
    expect(await readFile(file, "utf8")).toBe("generated\n")
    // Made up for this test.
    const done = await set('quiet "harbour" 41\\x')
    expect(done.body).toEqual({ restartNeeded: true, canRestart: true })
    expect(await readFile(file, "utf8")).toBe('quiet "harbour" 41\\x\n')
    expect((await stat(file)).mode & 0o777).toBe(0o600)
  })

  test("a restart is handed to the launcher", async () => {
    const { call, restarted } = await start()
    expect((await call<{ ok: boolean }>("POST", "/restart")).body).toEqual({ ok: true })
    expect(restarted).toHaveLength(1)
    expect(restarted[0]).toEndWith("/bin/bunker")
  })

  test("private addresses are told from public ones", () => {
    expect(["10.0.0.5", "192.168.0.12", "172.16.4.1", "172.31.255.2"].every(isPrivate)).toBe(true)
    expect(["8.8.8.8", "172.32.0.1", "169.254.1.1", "192.168.1.0", "100.64.0.1"].some(isPrivate)).toBe(false)
  })
})
