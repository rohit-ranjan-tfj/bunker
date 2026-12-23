import { afterEach, describe, expect, test } from "bun:test"
import { PermissionPolicy } from "@opencode/core/permission/policy"
import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { bunkerAgents, hiddenRules } from "../src/agents"
import type { SandboxInfo } from "../src/api"
import { createDb } from "../src/db"
import { resolveHome } from "../src/home"
import { createRouter } from "../src/router"
import { caches, createSandbox } from "../src/sandbox"

const prefix = "/api/bunker"
const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const stop of cleanup.splice(0).toReversed()) await stop()
})

async function start(input: { web?: "off" | "search" } = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "bunker-hub-sandbox-")))
  const home = resolveHome(path.join(root, "Bunker"))
  const db = createDb(home.db)
  const router = createRouter(prefix)
  const state = { web: input.web ?? "search", changed: 0 }
  const sandbox = createSandbox({
    home,
    db,
    router,
    web: () => state.web,
    changed: async () => void (state.changed += 1),
    platform: "darwin",
  })
  cleanup.push(
    () => db.close(),
    () => rm(root, { recursive: true, force: true }),
  )
  const call = (method: string, route: string, body?: unknown) =>
    router.fetch(
      new Request(`http://localhost${prefix}${route}`, {
        method,
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    )
  return { root, home, sandbox, call, state }
}

describe("the policy file", () => {
  test("is private, hides Bunker's keys and databases, and follows the web setting", async () => {
    const hub = await start()
    await hub.sandbox.write()
    const written = JSON.parse(await readFile(hub.sandbox.file, "utf8")) as Record<string, unknown>
    expect(written).toMatchObject({ confine: true, network: "all", hidden: [hub.home.state, hub.home.db] })
    expect(written.write).toEqual(caches())
    expect(written.env).toContain("OPENCODE_PASSWORD")
    expect((await stat(hub.sandbox.file)).mode & 0o777).toBe(0o600)
    hub.state.web = "off"
    await hub.sandbox.write()
    expect(JSON.parse(await readFile(hub.sandbox.file, "utf8"))).toMatchObject({ network: "local" })
  })

  test("the switch is saved, written at once, and tells the agents", async () => {
    const hub = await start()
    expect((await (await hub.call("GET", "/settings/sandbox")).json()) as SandboxInfo).toEqual({
      confine: true,
      available: true,
      network: "all",
    })
    const off = (await (await hub.call("PUT", "/settings/sandbox", { confine: false })).json()) as SandboxInfo
    expect(off.confine).toBe(false)
    expect(JSON.parse(await readFile(hub.sandbox.file, "utf8"))).toMatchObject({ confine: false })
    expect(hub.state.changed).toBe(1)
    expect((await hub.call("PUT", "/settings/sandbox", { confine: "no" })).status).toBe(400)
  })

  test("download caches are writable, folders of programs are not", () => {
    const folders = caches("/Users/someone")
    expect(folders).toContain("/Users/someone/.npm")
    expect(folders).toContain("/Users/someone/.cargo/registry")
    expect(folders.some((folder) => folder.endsWith("/bin") || folder === "/Users/someone/.cargo")).toBe(false)
  })
})

describe("the hub's own runners", () => {
  test("are wrapped so that only the named folders can be read or written", async () => {
    const hub = await start()
    const wrapped = hub.sandbox.strict(["/usr/bin/true"], { read: ["/data/in"], write: ["/data/out"] })
    expect(wrapped.slice(0, 2)).toEqual(["/usr/bin/sandbox-exec", "-p"])
    expect(wrapped.at(-1)).toBe("/usr/bin/true")
    expect(wrapped[2]).toContain('(allow file-read* (subpath "/data/in") (subpath "/data/out"))')
    expect(wrapped[2]).toContain('(allow file-write* (subpath "/data/out") (literal "/dev/null")')
    expect(wrapped[2]).toContain('(deny file-read* (subpath "/Users")')
    expect(wrapped[2]).toContain("(deny network*)")
    expect(wrapped[2].trimEnd().endsWith("(deny network*)")).toBe(true)
  })
})

describe("agents and Bunker's own folders", () => {
  const guard = {
    confined: true,
    hidden: ["/Users/someone/Bunker/state", "/Users/someone/Bunker/db"],
    user: "/Users/someone",
  }
  const agents = bunkerAgents("search", "/src/bunker", { knowledge: true, memories: [] }, guard)
  const effect = (agent: keyof typeof agents, action: string, resource: string) =>
    PermissionPolicy.evaluate(PermissionPolicy.fromRules(agents[agent]!.permissions), action, resource).effect

  test("no tool of any agent may enter them, by full path or from the home folder", () => {
    for (const agent of ["work", "code", "maintain", "explore"] as const) {
      expect(effect(agent, "external_directory", "/Users/someone/Bunker/state/*")).toBe("deny")
      expect(effect(agent, "external_directory", "/Users/someone/Bunker/state/config/*")).toBe("deny")
      expect(effect(agent, "read", "/Users/someone/Bunker/state/dev-password")).toBe("deny")
      expect(effect(agent, "read", "Bunker/state/dev-password")).toBe("deny")
      expect(effect(agent, "read", "Bunker/db/bunker.db")).toBe("deny")
      // Everything else is as it was.
      expect(effect(agent, "read", "notes/plan.md")).toBe("allow")
      expect(effect(agent, "read", "/Users/someone/Bunker/files/work/a.txt")).toBe("allow")
    }
    expect(effect("work", "edit", "notes/plan.md")).toBe("ask")
    expect(effect("work", "shell", "ls")).toBe("ask")
  })

  test("agents that run commands are told they are confined, and only when they are", () => {
    expect(agents.work.system).toContain("Operation not permitted")
    expect(agents.code.system).toContain("Operation not permitted")
    expect(agents.chat.system).not.toContain("Operation not permitted")
    const open = bunkerAgents("search", "/src/bunker", undefined, { ...guard, confined: false })
    expect(open.work.system).not.toContain("Operation not permitted")
    expect(hiddenRules(undefined)).toEqual([])
  })
})
