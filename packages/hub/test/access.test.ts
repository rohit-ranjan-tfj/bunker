import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { AccessInfo } from "../src/api"
import { createAccess, isPrivate } from "../src/access"
import { resolveHome } from "../src/home"
import { createRouter } from "../src/router"

describe("access from the home network", () => {
  const cleanup: (() => Promise<unknown>)[] = []
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((stop) => stop()))
  })

  async function start(input: { listening?: string } = {}) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "bunker-access-"))
    cleanup.push(() => rm(dir, { recursive: true, force: true }))
    const home = resolveHome(dir)
    const restarted: string[] = []
    const make = (listening?: string) => {
      const router = createRouter("/api/bunker")
      createAccess({
        home,
        router,
        source: path.resolve(import.meta.dir, "../../.."),
        listening,
        port: 4096,
        restart: (script) => restarted.push(script),
        interfaces: () =>
          ({
            lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
            en0: [
              { address: "192.168.1.23", family: "IPv4", internal: false },
              { address: "fe80::1", family: "IPv6", internal: false },
            ],
            // A public address, as on a phone hotspot or a direct line: never offered.
            en5: [{ address: "81.2.69.160", family: "IPv4", internal: false }],
          }) as never,
      })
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
    return { home, restarted, make, call: make(input.listening) }
  }

  test("it is off until switched on, and switching it on takes a restart", async () => {
    const { call, home, make } = await start()
    expect((await call<AccessInfo>("GET", "/settings/access")).body).toEqual({
      lan: false,
      active: false,
      restartNeeded: false,
      canRestart: true,
      addresses: ["192.168.1.23"],
      port: 4096,
    })
    const on = await call<AccessInfo>("PUT", "/settings/access", { lan: true })
    expect(on.body).toMatchObject({ lan: true, active: false, restartNeeded: true })
    // The launcher reads this file; nobody else needs to.
    expect((await stat(path.join(home.state, "listen"))).mode & 0o777).toBe(0o600)

    // After the restart the server listens on the network, and nothing is pending.
    const after = make("0.0.0.0")
    expect((await after<AccessInfo>("GET", "/settings/access")).body).toMatchObject({
      lan: true,
      active: true,
      restartNeeded: false,
    })
    expect((await after<AccessInfo>("PUT", "/settings/access", { lan: false })).body).toMatchObject({
      lan: false,
      active: true,
      restartNeeded: true,
    })
    expect((await call<unknown>("PUT", "/settings/access", { lan: "yes" })).status).toBe(400)
  })

  test("only a link to this Mac on the home network is drawn as a code", async () => {
    const { call } = await start({ listening: "0.0.0.0" })
    const drawn = await call<{ svg: string }>("POST", "/settings/access/qr", {
      text: "http://192.168.1.23:4096/#pair=abc",
    })
    expect(drawn.status).toBe(200)
    expect(drawn.body.svg).toStartWith("<svg")
    const refuse = async (text: unknown) => (await call<unknown>("POST", "/settings/access/qr", { text })).status
    expect(await refuse("http://example.com/#pair=abc")).toBe(400)
    expect(await refuse("http://81.2.69.160:4096/")).toBe(400)
    expect(await refuse("javascript:alert(1)")).toBe(400)
    expect(await refuse(undefined)).toBe(400)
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
