// Data analysis: code a model writes, run on the user's tables without asking.
//
// Running without asking is safe because of where the code runs, not because of what it says. Each run is a
// fresh Python process inside the macOS sandbox: it can read the one folder it was given, write only into that
// folder's `analysis` subfolder, and reach no network. The folder itself must be one the user already works in.
// Python and its libraries live in Bunker's own environment (`tools/analysis`), never the system's.

import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readdir, realpath, rm, rmdir, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { AnalysisInfo, AnalysisRun } from "./api"
import type { Home } from "./home"
import { HttpError, invalid, type createRouter } from "./router"
import type { HubTool } from "./tools/server"

export type AnalysisOptions = {
  readonly home: Home
  readonly router: ReturnType<typeof createRouter>
  /** The real path of a file or folder inside the user's home folder, or a refusal. */
  readonly inside: (target: string) => Promise<string>
  /** Folders the user has chosen to work in. Code runs only in these and in folders inside them. */
  readonly roots: () => Promise<readonly string[]>
  /** Wraps a command so it can read and write only what is named (`sandbox.strict`). */
  readonly strict: (
    command: readonly string[],
    rules: { read: readonly string[]; write: readonly string[] },
  ) => string[]
  /** The Python of the analysis environment, when it is not in the tools folder. */
  readonly python?: string
}

/** The subfolder of the data folder that results are written to. */
export const OUTPUT = "analysis"

const tables = /\.(csv|tsv|txt|xlsx|xlsm|xls|json|jsonl|ndjson)$/i
const MOST_OUTPUT = 12_000
const MOST_ERROR = 3_000
const DEFAULT_SECONDS = 120
const MOST_SECONDS = 600

const text = (value: unknown) => (typeof value === "string" ? value : "")
const kilobytes = (bytes: number) =>
  bytes < 1024 ? `${bytes} bytes` : `${Math.round(bytes / 1024).toLocaleString("en")} KB`

/** Long output keeps its start and its end; the middle is what a reader misses least. */
export function clip(value: string, most: number) {
  if (value.length <= most) return value
  const head = Math.floor(most * 0.6)
  const tail = most - head
  const dropped = value.length - most
  return `${value.slice(0, head)}\n... (${dropped.toLocaleString("en")} characters left out) ...\n${value.slice(-tail)}`
}

async function snapshot(folder: string): Promise<Map<string, string>> {
  const names = await readdir(folder, { recursive: true }).catch(() => [] as string[])
  const entries = await Promise.all(
    names.map(async (name) => {
      const info = await stat(path.join(folder, name)).catch(() => undefined)
      return info?.isFile() ? ([[name, `${info.size}:${info.mtimeMs}`]] as const) : []
    }),
  )
  return new Map(entries.flat())
}

export function createAnalysis(options: AnalysisOptions) {
  const python = options.python ?? path.join(options.home.tools, "analysis", "bin", "python")
  const environment = path.dirname(path.dirname(python))
  const scripts = path.join(import.meta.dir, "analysis")
  const cache = path.join(environment, "cache")
  const ready = () => existsSync(python)

  /** Everything Python itself needs to read: its environment, the interpreter the environment points at, our scripts. */
  async function runtime() {
    const real = await realpath(python).catch(() => python)
    return [environment, path.dirname(path.dirname(real)), scripts]
  }

  function need() {
    if (!ready())
      throw new HttpError(
        409,
        "Data analysis is not set up on this Mac yet. Run `bin/bunker-setup analysis` in Bunker's folder.",
        "not_ready",
      )
  }

  /** A folder the user works in, or one inside such a folder. */
  async function allowed(target: string) {
    const resolved = await options.inside(target)
    const folder = (await stat(resolved)).isDirectory() ? resolved : path.dirname(resolved)
    const roots = await Promise.all(
      [options.home.files, ...(await options.roots())].map((root) => realpath(root).catch(() => undefined)),
    )
    const within = roots.some((root) => root && (folder === root || folder.startsWith(root + path.sep)))
    if (!within)
      throw new HttpError(
        403,
        "Code runs only in a folder you have opened in Work or Code. Open that folder there first.",
        "outside_work",
      )
    return { resolved, folder }
  }

  async function spawn(
    command: readonly string[],
    rules: { folder: string; write: readonly string[]; scratch: string; seconds: number },
  ) {
    const wrapped = options.strict(command, {
      read: [rules.folder, ...(await runtime()), rules.scratch],
      write: [...rules.write, rules.scratch, cache],
    })
    const child = Bun.spawn(wrapped, {
      cwd: rules.folder,
      // Nothing of the server's environment reaches the code.
      env: {
        PATH: "/usr/bin:/bin",
        HOME: rules.scratch,
        TMPDIR: rules.scratch,
        MPLCONFIGDIR: path.join(cache, "matplotlib"),
        LANG: "en_US.UTF-8",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: rules.seconds * 1000,
      killSignal: "SIGKILL",
    })
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { out, err, code, timedOut: child.signalCode === "SIGKILL" }
  }

  /** Runs code in a folder. Results the code saves land in the folder's `analysis` subfolder. */
  async function run(input: { folder?: string; code?: string; seconds?: number }): Promise<AnalysisRun> {
    need()
    const code = text(input.code)
    if (!code.trim()) invalid("Give the Python code to run.")
    if (!text(input.folder).trim()) invalid("Give the folder the data files are in.")
    const { folder } = await allowed(text(input.folder).trim())
    const seconds = Math.min(MOST_SECONDS, Math.max(1, Math.round(input.seconds ?? DEFAULT_SECONDS)))
    const output = path.join(folder, OUTPUT)
    const existed = existsSync(output)
    await mkdir(output, { recursive: true })
    await mkdir(path.join(cache, "matplotlib"), { recursive: true })
    const scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), "bunker-analysis-")))
    const file = path.join(scratch, "analysis.py")
    await writeFile(file, code)
    const before = await snapshot(output)
    const began = Date.now()
    const result = await spawn([python, "-I", "-B", "-X", "utf8", path.join(scripts, "run.py"), file, output], {
      folder,
      write: [output],
      scratch,
      seconds,
    }).finally(() => rm(scratch, { recursive: true, force: true }))
    const after = await snapshot(output)
    const files = await Promise.all(
      [...after]
        .filter(([name, stamp]) => before.get(name) !== stamp)
        .map(async ([name]) => {
          const full = path.join(output, name)
          return { path: full, name, bytes: (await stat(full)).size }
        }),
    )
    // A run that saved nothing leaves no empty folder behind.
    if (!existed && after.size === 0) await rmdir(output).catch(() => undefined)
    const error = result.timedOut
      ? `The code was stopped after ${seconds} seconds. Work on fewer rows, or do less in one run.`
      : result.code === 0
        ? undefined
        : clip(result.err.trim() || `Python stopped with code ${result.code}.`, MOST_ERROR)
    return {
      ok: !error,
      output: clip(result.out.trimEnd(), MOST_OUTPUT),
      ...(error ? { error } : {}),
      files: files.toSorted((a, b) => a.name.localeCompare(b.name)),
      folder,
      ms: Date.now() - began,
    }
  }

  /** What a table file holds: its columns, their types, the first rows, and the line that reads it. */
  async function look(input: { path?: string; sheet?: string }) {
    need()
    if (!text(input.path).trim()) invalid("Give the path of the table file.")
    const { resolved, folder } = await allowed(text(input.path).trim())
    if (!(await stat(resolved)).isFile() || !tables.test(resolved))
      invalid("That is not a table file. Bunker reads CSV, TSV, Excel and JSON files.")
    const scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), "bunker-analysis-")))
    const began = Date.now()
    const result = await spawn(
      [python, "-I", "-B", "-X", "utf8", path.join(scripts, "look.py"), resolved, text(input.sheet)],
      { folder, write: [], scratch, seconds: 90 },
    ).finally(() => rm(scratch, { recursive: true, force: true }))
    const failed = result.code !== 0
    const said = result.out.trim()
    const problem = result.timedOut
      ? "Reading the file took too long."
      : (result.err.trim().split("\n").at(-1) ?? "The file could not be read.")
    return {
      ok: !failed,
      text: clip(failed ? [said, problem].filter(Boolean).join("\n") : said, MOST_OUTPUT),
      folder,
      ms: Date.now() - began,
    }
  }

  const info = (): AnalysisInfo => ({ ready: ready(), output: OUTPUT })

  options.router.get("/analysis", info)
  options.router.post("/analysis/run", async ({ body }) => run(await body()))
  options.router.post("/analysis/look", async ({ body }) => look(await body()))

  function report(result: AnalysisRun) {
    const saved =
      result.files.length > 0
        ? `Saved for the user:\n${result.files.map((file) => `- ${file.path} (${kilobytes(file.bytes)})`).join("\n")}`
        : ""
    if (result.ok) return [result.output || "(the code printed nothing)", saved].filter(Boolean).join("\n\n")
    return [result.output, `The code failed:\n${result.error}`, saved].filter(Boolean).join("\n\n")
  }

  const tools: HubTool[] = [
    {
      name: "table",
      description:
        "Look at a table file (CSV, TSV, Excel, JSON) before working with it: its size, every column with type, gaps and examples, the first rows, and the exact pandas line that reads it. Always call this before bunker_python.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "The full path of the file." },
          sheet: { type: "string", description: "For Excel: the sheet to describe. Leave out for the first one." },
        },
        required: ["path"],
      },
      async run(args) {
        const result = await look({ path: text(args.path), sheet: text(args.sheet) })
        return result.ok ? result.text : { text: result.text, failed: true }
      },
    },
    {
      name: "python",
      description: `Run Python on the data files in a folder, to calculate, clean, combine or chart them. pandas is pd, numpy is np, matplotlib is plt; scipy is installed. Read files by their names. Print what you want to see; the value of the last line is printed too. Charts you draw are saved for the user automatically: do not call plt.show(). To keep another file, save it under a plain name, like df.to_csv("clean.csv"); it goes into the folder's "${OUTPUT}" subfolder (also the variable OUT). The code cannot use the internet or change existing files, and each run starts fresh, so load the data again every time.`,
      parameters: {
        type: "object",
        properties: {
          folder: { type: "string", description: "The full path of the folder the data files are in." },
          code: { type: "string", description: "The Python code." },
        },
        required: ["folder", "code"],
      },
      async run(args) {
        const result = await run({ folder: text(args.folder), code: text(args.code) })
        return result.ok ? report(result) : { text: report(result), failed: true }
      },
    },
  ]

  return { info, run, look, tools, ready }
}
