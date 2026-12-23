// Starting, watching and stopping engine programs.

import { createServer } from "node:net"
import { appendFile } from "node:fs/promises"
import { track } from "./children"

export type Managed = {
  readonly pid: number
  readonly exited: Promise<number>
  readonly alive: () => boolean
  stop(graceMs?: number): Promise<void>
}

/** Starts a program with its output appended to a log file. */
export function launch(input: {
  readonly command: readonly string[]
  readonly logPath: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly cwd?: string
}): Managed {
  void appendFile(input.logPath, `\n--- ${new Date().toISOString()} ${input.command.join(" ")}\n`).catch(
    () => undefined,
  )
  const log = Bun.file(input.logPath)
  const child = Bun.spawn([...input.command], {
    cwd: input.cwd,
    env: { ...process.env, ...input.env },
    stdin: "ignore",
    stdout: log,
    stderr: log,
  })
  // Never left running after this process is gone (see children.ts).
  void track(child, input.command[0] ?? "")
  const state = { alive: true }
  const exited = child.exited.then((code) => {
    state.alive = false
    return code
  })
  return {
    pid: child.pid,
    exited,
    alive: () => state.alive,
    async stop(graceMs = 5_000) {
      if (!state.alive) return
      child.kill("SIGTERM")
      const quit = await Promise.race([exited.then(() => true), Bun.sleep(graceMs).then(() => false)])
      if (quit) return
      child.kill("SIGKILL")
      await exited
    },
  }
}

/** Asks the system for a free loopback port. */
export function freePort() {
  return new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      server.close(() => (port ? resolve(port) : reject(new Error("No free port"))))
    })
  })
}

/**
 * Polls `url` until it answers 2xx. Gives up when the program exits or the time runs out, and says which.
 */
export async function waitHealthy(input: {
  readonly url: string
  readonly process: Managed
  readonly timeoutMs: number
  readonly headers?: Readonly<Record<string, string>>
  readonly everyMs?: number
}) {
  const deadline = Date.now() + input.timeoutMs
  while (Date.now() < deadline) {
    if (!input.process.alive()) return { ok: false as const, reason: "The engine exited while starting." }
    const response = await fetch(input.url, { headers: input.headers, signal: AbortSignal.timeout(2_000) }).catch(
      () => undefined,
    )
    if (response?.ok) return { ok: true as const }
    await Bun.sleep(input.everyMs ?? 250)
  }
  return { ok: false as const, reason: `The engine did not become ready in ${Math.round(input.timeoutMs / 1000)} s.` }
}

/** The last lines of a log file, for error messages. */
export async function tail(logPath: string, lines = 12) {
  const text = await Bun.file(logPath)
    .text()
    .catch(() => "")
  return text.trimEnd().split("\n").slice(-lines).join("\n")
}
