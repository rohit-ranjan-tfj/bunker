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
   * A command of the hub's own, confined far more tightly than an agent's: it may read only `read` and the
   * system, write only `write`, and reach nothing on the network, not even this Mac. Used where code a model
   * wrote is run without asking. Later rules win, which is why the order below matters.
   */
  function strict(command: readonly string[], rules: { read: readonly string[]; write: readonly string[] }) {
    if (!available) return [...command]
    const paths = (folders: readonly string[]) =>
      folders.map((folder) => `(subpath ${JSON.stringify(ShellSandbox.real(folder))})`).join(" ")
    // Where people's files are, and the temporary folders other programs use.
    const private_ = ["/Users", "/Volumes", "/private/tmp", "/private/var/tmp", "/private/var/folders"]
    const profile = [
      "(version 1)",
      "(allow default)",
      "(deny file-write*)",
      `(allow file-write* ${paths(rules.write)} (literal "/dev/null") (literal "/dev/stdout") (literal "/dev/stderr"))`,
      `(deny file-read* ${paths(private_)})`,
      // Programs look at each folder on the way to their files.
      `(allow file-read-metadata ${paths(private_)})`,
      `(allow file-read* ${paths([...rules.read, ...rules.write])})`,
      `(deny file-read* file-write* ${paths(hidden)})`,
      "(deny network*)",
    ].join("\n")
    return ["/usr/bin/sandbox-exec", "-p", profile, ...command]
  }

  return { write, info, policy, strict, file, available }
}
