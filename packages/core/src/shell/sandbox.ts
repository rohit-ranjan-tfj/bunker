export * as ShellSandbox from "./sandbox.js"

// Bunker: confines an agent's shell command with the macOS sandbox and takes the server's own secrets out of its
// environment.
//
// The policy is a small JSON file that Bunker's hub writes, and rewrites when a setting changes. It is read for every
// command, so a change applies to the next one. The file is named by BUNKER_SANDBOX_FILE; without that variable
// commands run exactly as upstream runs them. A file that is named but cannot be read gives the strictest policy,
// so a broken setup fails closed.

import { readFileSync, realpathSync } from "fs"
import path from "path"

export type Policy = {
  /** Run commands inside the sandbox. Off leaves only the environment cleaning. */
  readonly confine: boolean
  /** "local" lets commands reach this Mac only. */
  readonly network: "all" | "local"
  /** Folders a command may write to besides its own folder and the temporary folders. */
  readonly write: readonly string[]
  /** Folders a command may neither read nor write, whatever else is allowed. */
  readonly hidden: readonly string[]
  /** Environment variables taken away before a command starts. */
  readonly env: readonly string[]
}

const SANDBOX_EXEC = "/usr/bin/sandbox-exec"

/** Variables that carry the server's own secrets or point tools at its private folders. */
export const SERVER_ONLY = [
  "OPENCODE_PASSWORD",
  "OPENCODE_SERVER_PASSWORD",
  "BUNKER_SANDBOX_FILE",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
] as const

const strict = (file: string): Policy => ({
  confine: true,
  network: "local",
  write: [],
  hidden: [path.dirname(file)],
  env: SERVER_ONLY,
})

const strings = (value: unknown) =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []

/** The policy in force right now, or nothing when Bunker has not asked for one. */
export function load(file = process.env.BUNKER_SANDBOX_FILE): Policy | undefined {
  if (!file) return undefined
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>
    return {
      confine: raw.confine !== false,
      network: raw.network === "all" ? "all" : "local",
      write: strings(raw.write),
      hidden: [...new Set([path.dirname(file), ...strings(raw.hidden)])],
      env: [...new Set([...SERVER_ONLY, ...strings(raw.env)])],
    }
  } catch {
    return strict(file)
  }
}

/** A path as the sandbox sees it: symlinks followed as far as the path exists (`/tmp` is `/private/tmp`). */
export function real(target: string): string {
  const absolute = path.resolve(target)
  try {
    return realpathSync(absolute)
  } catch {
    const parent = path.dirname(absolute)
    return parent === absolute ? absolute : path.join(real(parent), path.basename(absolute))
  }
}

const quote = (value: string) => `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
const subpaths = (folders: readonly string[]) => folders.map((folder) => `(subpath ${quote(real(folder))})`).join(" ")

/**
 * The sandbox rules for one command. Everything is allowed except: writing outside `roots`, the policy's own
 * extra folders and the temporary folders; touching a hidden folder; and, when the network is "local", reaching
 * anything but this Mac. Later rules win, so the hidden folders stay closed even inside a root.
 */
export function profile(policy: Policy, roots: readonly string[]) {
  const writable = [...new Set([...roots, ...policy.write, "/private/tmp", "/private/var/tmp", "/private/var/folders"])]
  return [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    `(allow file-write* ${subpaths(writable)})`,
    // What a command line needs to write to: the null device, its own terminal and standard streams.
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/dtracehelper") (literal "/dev/ptmx") (regex #"^/dev/ttys[0-9]+$") (regex #"^/dev/fd/[0-9]+$"))',
    ...(policy.hidden.length > 0 ? [`(deny file-read* file-write* ${subpaths(policy.hidden)})`] : []),
    ...(policy.network === "local"
      ? [
          "(deny network*)",
          '(allow network-outbound (remote ip "localhost:*"))',
          '(allow network-inbound network-bind (local ip "localhost:*"))',
          // Name lookups and local services talk over sockets in the file system.
          "(allow network-outbound (remote unix-socket))",
          "(allow network-inbound network-bind (local unix-socket))",
        ]
      : []),
  ].join("\n")
}

export type Wrapped = {
  /** The program to start: the sandbox, or the shell itself when nothing is confined. */
  readonly program: string
  readonly args: readonly string[]
  readonly env: Record<string, string | undefined>
}

/** What to actually start for a shell command, given the folders it may write to. */
export function wrap(input: {
  readonly shell: string
  readonly args: readonly string[]
  readonly env: Record<string, string | undefined>
  readonly roots: readonly string[]
  readonly policy?: Policy
  readonly platform?: NodeJS.Platform
}): Wrapped {
  const policy = input.policy ?? load()
  if (!policy) return { program: input.shell, args: input.args, env: input.env }
  const env = Object.fromEntries(Object.entries(input.env).filter(([name]) => !policy.env.includes(name)))
  if (!policy.confine || (input.platform ?? process.platform) !== "darwin")
    return { program: input.shell, args: input.args, env }
  return {
    program: SANDBOX_EXEC,
    args: ["-p", profile(policy, input.roots), input.shell, ...input.args],
    env,
  }
}
