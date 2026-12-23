import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { bytes, fakeHub } from "../../library/test/fixture/hub"
import { createHub } from "../src/hub"
import { changedPackages, selfTools } from "../src/tools/self"
import { createToolServer } from "../src/tools/server"

describe("the tool server", () => {
  const server = createToolServer({ version: "1.2.3", key: "secret" })
  server.add({
    name: "echo",
    description: "Says it back.",
    parameters: { type: "object", properties: { word: { type: "string" } }, required: ["word"] },
    run: (args) => `You said ${String(args.word)}.`,
  })
  server.add({
    name: "broken",
    description: "Always fails.",
    parameters: { type: "object", properties: {} },
    run: () => {
      throw new Error("It broke.")
    },
  })
  afterAll(() => server.close())

  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(server.url, {
      method: "POST",
      headers: { authorization: "Bearer secret", "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    })
  const rpc = async (method: string, params?: unknown) =>
    (await (await post({ jsonrpc: "2.0", id: 1, method, params })).json()) as {
      result?: Record<string, unknown>
      error?: { code: number; message: string }
    }

  test("introduces itself and agrees on a protocol version it knows", async () => {
    const known = await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {} })
    expect(known.result).toMatchObject({
      protocolVersion: "2025-03-26",
      serverInfo: { name: "bunker", version: "1.2.3" },
      capabilities: { tools: {} },
    })
    const newer = await rpc("initialize", { protocolVersion: "2099-01-01" })
    expect(newer.result?.protocolVersion).toBe("2025-06-18")
  })

  test("lists its tools with their argument schemas", async () => {
    const listed = await rpc("tools/list")
    expect(listed.result?.tools).toEqual([
      {
        name: "echo",
        description: "Says it back.",
        inputSchema: { type: "object", properties: { word: { type: "string" } }, required: ["word"] },
      },
      { name: "broken", description: "Always fails.", inputSchema: { type: "object", properties: {} } },
    ])
  })

  test("runs a tool and returns its text", async () => {
    const called = await rpc("tools/call", { name: "echo", arguments: { word: "hello" } })
    expect(called.result).toEqual({ content: [{ type: "text", text: "You said hello." }], isError: false })
  })

  test("a tool that throws, or does not exist, is a failed result the model can read", async () => {
    expect((await rpc("tools/call", { name: "broken", arguments: {} })).result).toEqual({
      content: [{ type: "text", text: "It broke." }],
      isError: true,
    })
    expect((await rpc("tools/call", { name: "nope" })).result).toMatchObject({ isError: true })
  })

  test("a notification gets no answer, an unknown method an error, a batch one answer each", async () => {
    const notified = await post({ jsonrpc: "2.0", method: "notifications/initialized" })
    expect(notified.status).toBe(202)
    expect((await rpc("resources/list")).error?.code).toBe(-32601)
    const batch = await post([
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "ping" },
    ])
    expect(((await batch.json()) as { id: number }[]).map((item) => item.id)).toEqual([1, 2])
  })

  test("refuses a caller without the key, a browser page, and anything but POST", async () => {
    expect((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { authorization: "Bearer wrong" })).status).toBe(401)
    expect((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { origin: "http://evil.example" })).status).toBe(403)
    expect((await fetch(server.url, { headers: { authorization: "Bearer secret" } })).status).toBe(405)
    expect((await post("not an object")).status).toBe(200)
  })
})

describe("model tools in a hub", () => {
  const site = fakeHub([
    {
      id: "mlx-community/Tiny-MLX-4bit",
      tags: ["mlx", "safetensors"],
      library: "mlx",
      pipeline: "text-generation",
      license: "apache-2.0",
      downloads: 300,
      likes: 9,
      sha: "32f3e8ecf65426fc3306969496342d504bfa13f3",
      files: [
        { path: "config.json", bytes: bytes(1, 120) },
        { path: "model.safetensors", bytes: bytes(7, 4096), lfs: true },
      ],
    },
    { id: "someone/Tiny-GGUF", tags: ["gguf"], downloads: 900, likes: 2, files: [] },
  ])
  afterAll(() => site.stop())

  const cleanup: (() => Promise<unknown>)[] = []
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((stop) => stop()))
  })

  async function start() {
    const dir = await mkdtemp(path.join(os.tmpdir(), "bunker-tools-"))
    const hub = await createHub({
      home: dir,
      fake: true,
      sampleEveryMs: 60_000,
      huggingFace: { endpoint: site.endpoint },
    })
    cleanup.push(async () => {
      await hub.close()
      await rm(dir, { recursive: true, force: true })
    })
    const put = (route: string, body: unknown) =>
      hub.fetch(
        new Request(`http://bunker.test/api/bunker${route}`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      )
    return { hub, put }
  }

  test("the harness config names the tool server with its address and key", async () => {
    const { hub } = await start()
    const config = JSON.parse(await readFile(hub.configPath, "utf8")) as {
      mcp: { servers: Record<string, { type: string; url: string; headers: Record<string, string> }> }
    }
    expect(config.mcp.servers.bunker).toMatchObject({
      type: "remote",
      url: hub.tools.url,
      headers: { Authorization: `Bearer ${hub.tools.key}` },
    })
  })

  test("finding a model names repositories, trusted converters first", async () => {
    const { hub } = await start()
    const found = await hub.tools.call("models_find", { query: "tiny" })
    expect(found.failed).toBeUndefined()
    expect(found.text).toContain("mlx-community/Tiny-MLX-4bit")
    expect(found.text.indexOf("mlx-community/Tiny-MLX-4bit")).toBeLessThan(found.text.indexOf("someone/Tiny-GGUF"))
    expect(found.text).toContain("models_sizes")
  })

  test("sizes show what there is to download and whether it fits", async () => {
    const { hub } = await start()
    const sizes = await hub.tools.call("models_sizes", { repo: "mlx-community/Tiny-MLX-4bit" })
    expect(sizes.text).toContain("variant")
    expect(sizes.text).toContain("fits in memory")
    expect((await hub.tools.call("models_sizes", { repo: "not a repository" })).failed).toBe(true)
  })

  test("installing starts a download that the downloads tool then reports", async () => {
    const { hub } = await start()
    const started = await hub.tools.call("models_install", { repo: "mlx-community/Tiny-MLX-4bit" })
    expect(started.failed).toBeUndefined()
    expect(started.text).toContain("Download started: mlx-community/Tiny-MLX-4bit")
    expect((await hub.tools.call("models_downloads", {})).text).toContain("mlx-community/Tiny-MLX-4bit")
  })

  test("the offline lock stops an agent exactly as it stops the user", async () => {
    const { hub, put } = await start()
    await put("/settings/privacy", { offline: true })
    const found = await hub.tools.call("models_find", { query: "tiny" })
    expect(found).toEqual({
      text: "The offline lock is on. Turn it off in Settings to search or download.",
      failed: true,
    })
    expect((await hub.tools.call("models_install", { repo: "mlx-community/Tiny-MLX-4bit" })).failed).toBe(true)
  })

  test("with nothing installed the list says so", async () => {
    const { hub } = await start()
    expect((await hub.tools.call("models_installed", {})).text).toBe("No models are installed yet.")
  })
})

describe("the self-check tool", () => {
  const status = [
    " M packages/hub/src/catalog.ts",
    "?? packages/web/src/new.tsx",
    " M README.md",
    "R  old.ts -> packages/engines/src/x.ts",
  ].join("\n")

  test("finds the packages with changes, whatever kind of change", () => {
    expect(changedPackages(status)).toEqual(["engines", "hub", "web"])
    expect(changedPackages("")).toEqual([])
  })

  async function tool(answers: (command: readonly string[], cwd: string) => { code: number; output: string }) {
    const root = path.resolve(import.meta.dir, "../../..")
    const ran: string[] = []
    const check = selfTools({
      root,
      run: async (command, cwd) => {
        ran.push(`${path.basename(cwd)}: ${command.join(" ")}`)
        return answers(command, cwd)
      },
    })[0]
    return { ran, result: await Promise.resolve(check.run({})) }
  }

  test("checks types and tests for each changed package, then builds the app", async () => {
    const { ran, result } = await tool((command) =>
      command[0] === "git"
        ? { code: 0, output: " M packages/hub/src/catalog.ts\n M packages/web/src/app.tsx" }
        : { code: 0, output: "ok" },
    )
    expect(ran.slice(1)).toEqual([
      "hub: bun run typecheck",
      "hub: bun test",
      "web: bun run typecheck",
      "web: bun run build",
    ])
    expect(result).toContain("All checks passed for hub, web.")
    expect(result).toContain("reload the page")
  })

  test("a change to the server alone asks for a restart", async () => {
    const { result } = await tool((command) =>
      command[0] === "git" ? { code: 0, output: " M packages/hub/src/catalog.ts" } : { code: 0, output: "ok" },
    )
    expect(result).toContain("call bunker_restart")
  })

  test("a failure is reported with what the command said, and the build is skipped", async () => {
    const { ran, result } = await tool((command, cwd) => {
      if (command[0] === "git") return { code: 0, output: " M packages/web/src/app.tsx" }
      if (cwd.endsWith("web") && command.includes("typecheck"))
        return { code: 1, output: "error TS2304: Cannot find name 'x'." }
      return { code: 0, output: "ok" }
    })
    expect(ran).not.toContain("web: bun run build")
    expect(result).toMatchObject({ failed: true })
    expect(typeof result === "string" ? result : result.text).toContain("Cannot find name 'x'.")
  })

  test("a restart is handed to the launcher, and refused when there is none", async () => {
    const root = path.resolve(import.meta.dir, "../../..")
    const asked: string[] = []
    const restart = selfTools({ root, restart: (script) => asked.push(script) })[1]
    expect(restart.name).toBe("restart")
    expect(await restart.run({})).toContain("restarting")
    expect(asked).toEqual([path.join(root, "bin", "bunker")])

    const nowhere = selfTools({ root: path.join(root, "packages"), restart: (script) => asked.push(script) })[1]
    expect(await nowhere.run({})).toMatchObject({ failed: true })
    expect(asked).toHaveLength(1)
  })

  test("with nothing changed there is nothing to check", async () => {
    const { ran, result } = await tool(() => ({ code: 0, output: "" }))
    expect(ran).toHaveLength(1)
    expect(result).toContain("nothing to check")
  })

  test("a package from upstream has its types checked but not its long test suite", async () => {
    const { ran } = await tool((command) =>
      command[0] === "git"
        ? { code: 0, output: " M packages/core/src/plugin/websearch/duckduckgo.ts" }
        : { code: 0, output: "ok" },
    )
    expect(ran.slice(1)).toEqual(["core: bun run typecheck"])
  })
})
