import { PermissionPolicy } from "@opencode/core/permission/policy"
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { bunkerAgents, webRules } from "../src/agents"
import type { PrivacyInfo } from "../src/api"
import { createHub } from "../src/hub"

type Rule = { action: string; resource: string; effect: "allow" | "ask" | "deny" }
type Config = {
  websearch: false | { provider: string }
  experimental: { todo: boolean }
  agents: Record<string, { system: string; permissions: Rule[] }>
}

// Decided the way the harness decides: the last rule that matches both the tool and what it is used on.
const effect = (rules: Parameters<typeof PermissionPolicy.fromRules>[0], action: string) =>
  PermissionPolicy.evaluate(PermissionPolicy.fromRules(rules), action, "anything").effect

describe("web rules for agents", () => {
  test("off gives no web tool to anyone", () => {
    expect(webRules("off")).toEqual([])
    const agents = bunkerAgents("off")
    expect(effect(agents.chat.permissions, "websearch")).toBe("deny")
    expect(effect(agents.code.permissions, "webfetch")).toBe("deny")
    expect(agents.chat.system).toContain("Nothing leaves the machine.")
    expect(agents.chat.system).not.toContain("websearch")
    // No real pictures either: the only picture tool named is the one that makes them on this Mac.
    expect(effect(agents.chat.permissions, "bunker_image_search")).toBe("deny")
    expect(effect(agents.work.permissions, "bunker_image_search")).not.toBe("allow")
    expect(agents.chat.system).not.toContain("bunker_image_search")
    expect(agents.chat.system).toContain("bunker_image_generate")
  })

  test("the default lets agents search and asks before a page is opened", () => {
    const { explore, ...agents } = bunkerAgents("search")
    Object.values(agents).forEach((agent) => {
      expect(effect(agent.permissions, "websearch")).toBe("allow")
      expect(effect(agent.permissions, "webfetch")).toBe("ask")
      expect(agent.system).toContain("websearch")
      expect(agent.system).not.toContain("Nothing leaves the machine.")
      // Real pictures are found like a search: a few words out, pictures back.
      expect(effect(agent.permissions, "bunker_image_search")).toBe("allow")
      expect(agent.system).toContain("bunker_image_search")
      expect(effect(agent.permissions, "bunker_research")).toBe("allow")
      expect(agent.system).toContain("bunker_research")
    })
    expect(agents.chat.system).toContain("mermaid")
    expect(agents.chat.system).toContain("```chart\n{")
    expect(agents.work.system).toContain("```chart\n{")
  })

  test("the explorer that swarms use can only look: no web, no changes, no commands", () => {
    const explore = bunkerAgents("allow").explore
    expect(effect(explore.permissions, "read")).toBe("allow")
    expect(effect(explore.permissions, "grep")).toBe("allow")
    ;[
      "edit",
      "write",
      "shell",
      "websearch",
      "webfetch",
      "bunker_browser",
      "bunker_image_generate",
      "bunker_image_search",
      "bunker_research",
      "bunker_agenda",
    ].forEach((action) => expect(effect(explore.permissions, action)).toBe("deny"))
  })

  test("the maintainer exists only when Bunker's source folder is known, and asks before it installs or changes", () => {
    expect(Object.keys(bunkerAgents("search"))).not.toContain("maintain")
    const maintain = bunkerAgents("search", "/src/bunker").maintain
    expect(maintain?.system).toContain("/src/bunker")
    const rules = maintain?.permissions ?? []
    expect(effect(rules, "bunker_models_find")).toBe("allow")
    expect(effect(rules, "bunker_check")).toBe("allow")
    expect(effect(rules, "bunker_models_install")).toBe("ask")
    expect(effect(rules, "edit")).toBe("ask")
    expect(effect(rules, "shell")).toBe("ask")
    // No other agent is offered the maintainer's tools.
    expect(effect(bunkerAgents("search", "/src/bunker").code.permissions, "bunker_models_install")).toBe("deny")
  })

  test("ask asks for each web tool, allow asks for none", () => {
    expect(webRules("ask").map((rule) => rule.effect)).toEqual(["ask", "ask", "ask", "ask"])
    expect(webRules("allow").map((rule) => rule.effect)).toEqual(["allow", "allow", "allow", "allow"])
    expect(effect(bunkerAgents("ask").chat.permissions, "bunker_image_search")).toBe("ask")
    // Research opens the pages its searches find, so under "ask" the run itself is asked about first.
    expect(effect(bunkerAgents("ask").chat.permissions, "bunker_research")).toBe("ask")
    expect(effect(bunkerAgents("search").chat.permissions, "bunker_research")).toBe("allow")
    expect(effect(bunkerAgents("off").chat.permissions, "bunker_research")).toBe("deny")
    expect(bunkerAgents("off").chat.system).not.toContain("bunker_research")
  })

  test("the calendar and reminders are read on this Mac, so the web setting does not close them", () => {
    const agents = bunkerAgents("off")
    expect(effect(agents.chat.permissions, "bunker_agenda")).toBe("allow")
    expect(effect(agents.work.permissions, "bunker_agenda")).toBe("allow")
    expect(agents.chat.system).toContain("bunker_agenda")
  })

  test("the web setting never loosens what an agent may do to files", () => {
    const agents = bunkerAgents("allow")
    expect(effect(agents.chat.permissions, "shell")).toBe("deny")
    expect(effect(agents.chat.permissions, "read")).toBe("deny")
    expect(effect(agents.work.permissions, "edit")).toBe("ask")
    expect(effect(agents.code.permissions, "shell")).toBe("ask")
    expect(effect(agents.code.permissions, "todowrite")).toBe("allow")
  })
})

describe("privacy settings in a hub", () => {
  const cleanup: (() => Promise<unknown>)[] = []
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((stop) => stop()))
  })

  async function start() {
    const dir = await mkdtemp(path.join(os.tmpdir(), "bunker-privacy-"))
    const hub = await createHub({ home: dir, fake: true, sampleEveryMs: 60_000 })
    cleanup.push(async () => {
      await hub.close()
      await rm(dir, { recursive: true, force: true })
    })
    const call = async <T>(method: string, route: string, body?: unknown) => {
      const response = await hub.fetch(
        new Request(`http://bunker.test/api/bunker${route}`, {
          method,
          headers: { "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      )
      return { status: response.status, body: (await response.json()) as T }
    }
    const config = async () => JSON.parse(await readFile(hub.configPath, "utf8")) as Config
    return { call, config }
  }

  test("starts online, searching with the service that needs no account", async () => {
    const { call, config } = await start()
    const info = (await call<PrivacyInfo>("GET", "/settings/privacy")).body
    expect(info).toMatchObject({ offline: false, web: "search", search: "duckduckgo" })
    expect(info.services.map((service) => service.id)).toContain("duckduckgo")
    const written = await config()
    expect(written.websearch).toEqual({ provider: "duckduckgo" })
    expect(written.experimental.todo).toBe(true)
    expect(effect(written.agents.chat.permissions, "websearch")).toBe("allow")
  })

  test("the offline lock takes the web tools away and keeps the web choice for later", async () => {
    const { call, config } = await start()
    expect((await call<PrivacyInfo>("PUT", "/settings/privacy", { offline: true })).body).toMatchObject({
      offline: true,
      web: "search",
    })
    const locked = await config()
    expect(locked.websearch).toBe(false)
    expect(effect(locked.agents.work.permissions, "websearch")).toBe("deny")
    expect(effect(locked.agents.work.permissions, "webfetch")).toBe("deny")
    expect(locked.agents.chat.system).toContain("Nothing leaves the machine.")

    await call("PUT", "/settings/privacy", { offline: false })
    expect(effect((await config()).agents.work.permissions, "websearch")).toBe("allow")
  })

  test("the web choice and the search service reach the harness config", async () => {
    const { call, config } = await start()
    await call("PUT", "/settings/privacy", { web: "ask", search: "exa" })
    const written = await config()
    expect(written.websearch).toEqual({ provider: "exa" })
    expect(effect(written.agents.code.permissions, "websearch")).toBe("ask")
  })

  test("a value that is not a choice is refused and changes nothing", async () => {
    const { call } = await start()
    const bad = await call<{ error: { message: string } }>("PUT", "/settings/privacy", { web: "sometimes" })
    expect(bad.status).toBe(400)
    expect(bad.body.error.message).toContain("web must be one of")
    expect((await call("PUT", "/settings/privacy", { search: "somewhere" })).status).toBe(400)
    expect((await call("PUT", "/settings/privacy", { offline: "yes" })).status).toBe(400)
    expect((await call<PrivacyInfo>("GET", "/settings/privacy")).body).toMatchObject({ offline: false, web: "search" })
  })
})
