// A tool for the maintainer agent: check Bunker's own source after a change.
//
// One call runs the right commands for whatever was touched and returns a short verdict. A small model drives
// one clear tool far more reliably than it composes type-check, test and build commands itself.

import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import type { HubTool } from "./server"

export type Run = (
  command: readonly string[],
  cwd: string,
  timeoutMs: number,
) => Promise<{ readonly code: number; readonly output: string }>

/** Runs a command and collects what it printed. */
export const run: Run = async (command, cwd, timeoutMs) => {
  const child = Bun.spawn([...command], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore" })
  const timer = setTimeout(() => child.kill(), timeoutMs)
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  clearTimeout(timer)
  return { code, output: `${out}\n${err}`.trim() }
}

/** Packages whose change shows in the app only after the web app is built again. */
const WEB = new Set(["web", "kit", "session-ui"])
/** Upstream packages with test suites too long to run after a small change; their types are still checked. */
const TYPES_ONLY = new Set(["core", "server", "protocol", "client", "cli", "plugin", "schema", "ai", "util"])

const tail = (output: string, lines = 25) => output.split("\n").slice(-lines).join("\n")

/** Folder names under packages/ that have uncommitted changes, from `git status --porcelain` output. */
export function changedPackages(status: string) {
  return [
    ...new Set(
      status
        .split("\n")
        .map((line) => line.slice(3).split(" -> ").at(-1) ?? "")
        .map((file) => file.replace(/^"|"$/g, ""))
        // Build caches change with every type check and say nothing about the code.
        .filter((file) => !file.endsWith(".tsbuildinfo"))
        .flatMap((file) => {
          const match = /^packages\/([^/]+)\//.exec(file)
          return match ? [match[1]] : []
        }),
    ),
  ].toSorted()
}

/** How long the reply has to reach the agent before the server goes away. */
const RESTART_AFTER_MS = 1_500

/**
 * Runs the launcher's restart on its own, so it outlives the server it stops. It inherits this server's
 * settings, so the new server starts the same way.
 */
export function restartLater(script: string, cwd: string) {
  setTimeout(() => spawn(script, ["restart"], { cwd, detached: true, stdio: "ignore" }).unref(), RESTART_AFTER_MS)
}

export function selfTools(options: {
  readonly root: string
  readonly run?: Run
  readonly restart?: (script: string) => void
}): HubTool[] {
  const exec = options.run ?? run
  const launcher = path.join(options.root, "bin", "bunker")
  return [
    {
      name: "check",
      description:
        "Check Bunker's own source after you changed it: type-checks and tests every package with changes, and rebuilds the app when its code changed. Call it after every change and fix what it reports.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      async run() {
        const status = await exec(["git", "status", "--porcelain"], options.root, 30_000)
        if (status.code !== 0) return { text: `Could not read what changed:\n${tail(status.output, 8)}`, failed: true }
        const packages = changedPackages(status.output).filter((name) =>
          existsSync(path.join(options.root, "packages", name, "package.json")),
        )
        if (packages.length === 0) return "Nothing under packages/ has changed, so there is nothing to check."

        const steps = packages.flatMap((name) => {
          const cwd = path.join(options.root, "packages", name)
          const tests = !TYPES_ONLY.has(name) && existsSync(path.join(cwd, "test"))
          return [
            { label: `${name}: types`, command: ["bun", "run", "typecheck"], cwd },
            ...(tests ? [{ label: `${name}: tests`, command: ["bun", "test"], cwd }] : []),
          ]
        })
        const build = packages.some((name) => WEB.has(name))
          ? [{ label: "web: build", command: ["bun", "run", "build"], cwd: path.join(options.root, "packages", "web") }]
          : []

        // One at a time: these are heavy, and a model may be sitting in memory.
        const results = await [...steps, ...build].reduce(
          async (earlier, step) => {
            const done = await earlier
            // A build of code that does not type-check says nothing new.
            if (step.label === "web: build" && done.some((item) => !item.ok)) return done
            const result = await exec(step.command, step.cwd, 300_000)
            return [...done, { label: step.label, ok: result.code === 0, output: result.output }]
          },
          Promise.resolve([] as { label: string; ok: boolean; output: string }[]),
        )

        const failed = results.filter((item) => !item.ok)
        const lines = results.map((item) => `- ${item.label}: ${item.ok ? "passed" : "FAILED"}`)
        if (failed.length === 0) {
          const how = build.length
            ? "The app was rebuilt: reload the page to see it."
            : "The server must be restarted to load the change: call bunker_restart."
          return [`All checks passed for ${packages.join(", ")}.`, ...lines, how].join("\n")
        }
        return {
          text: [
            `${failed.length} of ${results.length} checks failed. Fix these and call check again.`,
            ...lines,
            ...failed.map((item) => `\n${item.label} said:\n${tail(item.output)}`),
          ].join("\n"),
          failed: true,
        }
      },
    },
    {
      name: "restart",
      description:
        "Restart Bunker so a change to its server code takes effect. Call it only after bunker_check passed and said a restart is needed. Whatever else is running in Bunker is stopped. The app reconnects by itself.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      async run() {
        if (!existsSync(launcher))
          return { text: `Bunker's launcher was not found at ${launcher}, so it cannot restart itself.`, failed: true }
        const restart = options.restart ?? ((script: string) => restartLater(script, options.root))
        restart(launcher)
        return "Bunker is restarting. This is your last step: the page reconnects by itself in a few seconds, and the change is live then."
      },
    },
  ]
}
