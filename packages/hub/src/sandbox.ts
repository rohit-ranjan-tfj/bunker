// What an agent's commands may touch on this Mac.
//
// The harness confines every shell command with the macOS sandbox (packages/core/src/shell/sandbox.ts). This is the
// hub's half: it keeps the policy file that module reads, from one switch in Settings and the web setting, and it
// offers the same confinement to the hub's own runners (data analysis).

import { ShellSandbox } from "@opencode/core/shell/sandbox"
import { chmod, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { SandboxInfo, WebAccess } from "./api"
import type { Db } from "./db"
import type { Home } from "./home"
import { HttpError, type createRouter } from "./router"

/**
 * Download caches of common tools. A command may write here although it is outside its folder, so that installing
 * a project's packages works. Folders that hold programs (`~/.cargo/bin`, `~/.bun/bin`) are deliberately not here.
 */
export const caches = (user = os.homedir()) =>
  [
    "Library/Caches",
    ".cache",
    ".npm",
    ".bun/install/cache",
    ".pnpm-store",
    "Library/pnpm/store",
    ".yarn/berry/cache",
    ".cargo/registry",
    ".cargo/git",
    "go/pkg",
    ".gradle/caches",
    ".m2/repository",
    ".swiftpm",
    "Library/Developer/Xcode/DerivedData",
  ].map((folder) => path.join(user, folder))

export function createSandbox(options: {
  home: Home
  db: Db
  router: ReturnType<typeof createRouter>
  web: () => WebAccess
  /** Called after the switch changes, so what agents are told can follow. */
  changed?: () => Promise<void>
  platform?: NodeJS.Platform
}) {
  const stored = options.db.setting<{ confine: boolean }>("sandbox", { confine: true })
  const file = path.join(options.home.state, "sandbox.json")
  const available = (options.platform ?? process.platform) === "darwin"

  /** Bunker's own keys and databases: never readable by a command, whatever folder it works in. */
  const hidden = [options.home.state, options.home.db]

  const policy = (): ShellSandbox.Policy => ({
    confine: stored.get().confine,
    // With the web switched off for agents, their commands do not reach it either.
    network: options.web() === "off" ? "local" : "all",
    write: caches(),
    hidden,
    env: ShellSandbox.SERVER_ONLY,
  })

  /** Writes the policy where the harness reads it. Called at start and whenever a setting it depends on changes. */
  async function write() {
    await writeFile(file, `${JSON.stringify(policy(), null, 2)}\n`, { mode: 0o600 })
    await chmod(file, 0o600)
  }

  const info = (): SandboxInfo => ({
    confine: stored.get().confine,
    available,
    network: policy().network,
  })

  options.router.get("/settings/sandbox", info)
  options.router.put("/settings/sandbox", async ({ body }) => {
    const patch = await body<{ confine?: unknown }>()
    if (typeof patch.confine !== "boolean") throw new HttpError(400, "confine must be true or false.", "setting")
    stored.set({ confine: patch.confine })
    await write()
    await options.changed?.()
    return info()
  })

  /**
   * A command of the hub's own, confined more tightly than an agent's: it may read only `read` (and the system),
   * write only `write` and temporary folders, and reach nothing on the network. Used where code a model wrote is
   * run without asking.
   */
  function strict(command: readonly string[], rules: { read: readonly string[]; write: readonly string[] }) {
    if (!available) return [...command]
    const base = ShellSandbox.profile({ confine: true, network: "local", write: [], hidden, env: [] }, rules.write)
    const user = ShellSandbox.real(os.homedir())
    const readable = [...rules.read, ...rules.write].map((folder) => `(subpath "${ShellSandbox.real(folder)}")`)
    const profile = [
      base,
      // Nothing of the user's is readable except what was named. The system stays readable, or nothing runs.
      `(deny file-read* (subpath "${user}") (subpath "/Volumes"))`,
      `(allow file-read* ${readable.join(" ")})`,
      // Programs look at each folder on the way to their files.
      `(allow file-read-metadata (subpath "${user}"))`,
      ...hidden.map((folder) => `(deny file-read* file-write* (subpath "${ShellSandbox.real(folder)}"))`),
      "(deny network*)",
    ].join("\n")
    return ["/usr/bin/sandbox-exec", "-p", profile, ...command]
  }

  return { write, info, policy, strict, file, available }
}
