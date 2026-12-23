// A small coding check for local models, run against a live Bunker server.
//
// Each task in ./tasks is a folder of files, a request in plain words and a shell command that decides whether
// the result is right. The runner copies the files to a fresh folder under ~/Bunker/files/code/eval, starts a
// Code session there, approves every permission request, waits for the agent to finish and runs the check.
//
//   bun eval/run.ts --model mlx/mlx-community/Qwen3.5-4B-MLX-4bit --label on
//   bun eval/run.ts --model <id> --label off --small off --only fix-two-bugs,off-by-one
//
// It measures the agent as a user meets it: same server, same agent profile, same gateway. Nine tasks are far
// too few for a benchmark score; the point is to compare two settings on the same tasks on this Mac.

import { cp, mkdir, readdir, rm } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"

type Task = { name: string; prompt: string; check: string; minutes: number }
type Result = {
  task: string
  pass: boolean
  seconds: number
  timedOut: boolean
  toolCalls: number
  requests: number
  promptTokens: number
  completionTokens: number
  /** Time the engine spent on this task's requests, and its mean generation speed, to tell a slow model from a slow Mac. */
  modelSeconds: number
  tokensPerSecond: number
  notes: Record<string, number>
  reply: string
}

const flag = (name: string) => {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? undefined : process.argv[index + 1]
}

const model = flag("model")
if (!model) throw new Error("Give --model <model id>.")
const label = flag("label") ?? "run"
const agent = flag("agent") ?? "code"
const only = flag("only")?.split(",")
const base = `http://127.0.0.1:${process.env.PORT ?? 4096}`
const home = process.env.BUNKER_HOME ?? path.join(homedir(), "Bunker")
const password = (await Bun.file(path.join(home, "state", "dev-password")).text()).trim()
const authorization = `Basic ${btoa(`opencode:${password}`)}`

async function call<T>(method: string, route: string, body?: unknown): Promise<T | undefined> {
  const response = await fetch(base + route, {
    method,
    headers: { authorization, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`${method} ${route} answered ${response.status}: ${text.slice(0, 200)}`)
  return text ? (JSON.parse(text) as T) : undefined
}

const data = <T>(value: { data: T } | undefined) => value?.data

async function loadTasks(): Promise<Task[]> {
  const root = path.join(import.meta.dir, "tasks")
  const names = (await readdir(root)).toSorted().filter((name) => !only || only.includes(name))
  return Promise.all(
    names.map(async (name) => ({ name, ...(await Bun.file(path.join(root, name, "task.json")).json()) })),
  )
}

async function sh(command: string, cwd: string, env: Record<string, string> = {}) {
  const child = Bun.spawn(["sh", "-c", command], {
    cwd,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [code, out] = await Promise.all([child.exited, new Response(child.stdout).text()])
  return { ok: code === 0, out: out.trim() }
}

type Part = { type?: string; text?: string; name?: string }
type Entry = { type?: string; content?: Part[] }
type UsageRow = {
  sessionID?: string
  promptTokens: number
  completionTokens: number
  totalMs: number
  tokensPerSecond?: number
  notes?: Record<string, unknown>
  at: number
}

async function runTask(task: Task): Promise<Result> {
  const directory = path.join(home, "files", "code", "eval", label, task.name)
  await rm(directory, { recursive: true, force: true })
  await mkdir(directory, { recursive: true })
  await cp(path.join(import.meta.dir, "tasks", task.name, "files"), directory, { recursive: true })
  const first = (await readdir(directory)).toSorted()[0]
  const sha = (await sh(`shasum "${first}" | cut -d' ' -f1`, directory)).out

  const session = data(
    await call<{ data: { id: string } }>("POST", "/api/session", {
      agent,
      location: { directory },
      model: { providerID: "bunker", id: model },
    }),
  )
  if (!session) throw new Error("The server did not create a session.")
  const started = Date.now()
  await call("POST", `/api/session/${session.id}/prompt`, { text: task.prompt })
  const deadline = started + task.minutes * 60_000
  const answered = new Set<string>()
  const usage = new Map<number, UsageRow>()
  const state = { entries: [] as Entry[], timedOut: false }
  for (;;) {
    await Bun.sleep(1000)
    const pending = data(await call<{ data: { id: string }[] }>("GET", `/api/session/${session.id}/permission`)) ?? []
    for (const request of pending.filter((item) => !answered.has(item.id))) {
      answered.add(request.id)
      await call("POST", `/api/session/${session.id}/permission/${request.id}/reply`, { decision: "once" })
    }
    // The hub keeps only the latest requests, so collect this session's as they pass.
    const recent = (await call<{ recent: UsageRow[] }>("GET", "/api/bunker/engines"))?.recent ?? []
    recent.filter((row) => row.sessionID === session.id).forEach((row) => usage.set(row.at, row))
    state.entries = data(await call<{ data: Entry[] }>("GET", `/api/session/${session.id}/context`)) ?? []
    if (state.entries.length > 1 && state.entries.at(-1)?.type === "idle") break
    if (Date.now() < deadline) continue
    state.timedOut = true
    await call("POST", `/api/session/${session.id}/interrupt`).catch(() => undefined)
    break
  }
  const seconds = Math.round((Date.now() - started) / 100) / 10
  const parts = state.entries.filter((entry) => entry.type === "assistant").flatMap((entry) => entry.content ?? [])
  const reply = parts.findLast((part) => part.type === "text" && (part.text ?? "").trim() !== "")?.text?.trim() ?? ""
  const check = await sh(task.check, directory, { REPLY: reply, ORIGINAL_SHA: sha })
  const rows = [...usage.values()]
  const speeds = rows.flatMap((row) => (row.tokensPerSecond && row.completionTokens >= 32 ? [row.tokensPerSecond] : []))
  const notes = rows.reduce<Record<string, number>>((sum, row) => {
    Object.entries(row.notes ?? {}).forEach(([key, value]) => {
      sum[key] = (sum[key] ?? 0) + (typeof value === "number" ? value : value ? 1 : 0)
    })
    return sum
  }, {})
  return {
    task: task.name,
    pass: check.ok,
    seconds,
    timedOut: state.timedOut,
    toolCalls: parts.filter((part) => part.type === "tool").length,
    requests: rows.length,
    promptTokens: rows.reduce((sum, row) => sum + row.promptTokens, 0),
    completionTokens: rows.reduce((sum, row) => sum + row.completionTokens, 0),
    modelSeconds: Math.round(rows.reduce((sum, row) => sum + row.totalMs, 0) / 100) / 10,
    tokensPerSecond: Math.round((speeds.reduce((sum, value) => sum + value, 0) / Math.max(speeds.length, 1)) * 10) / 10,
    notes,
    reply: reply.slice(0, 300),
  }
}

// --small on|off|auto sets the model's small-model mode for this run.
const small = flag("small")
if (small) await call("PUT", "/api/bunker/models/settings", { id: model, smallModel: small })

const tasks = await loadTasks()
const results: Result[] = []
for (const task of tasks) {
  const result = await runTask(task).catch(
    (cause: unknown): Result => ({
      task: task.name,
      pass: false,
      seconds: 0,
      timedOut: false,
      toolCalls: 0,
      requests: 0,
      promptTokens: 0,
      completionTokens: 0,
      modelSeconds: 0,
      tokensPerSecond: 0,
      notes: {},
      reply: `runner error: ${cause instanceof Error ? cause.message : String(cause)}`,
    }),
  )
  results.push(result)
  const { savedChars: _saved, ...events } = result.notes
  console.log(
    `${result.pass ? "PASS" : "FAIL"}  ${result.task.padEnd(18)} ${String(result.seconds).padStart(6)} s  ${String(result.toolCalls).padStart(2)} calls  ` +
      `${String(result.promptTokens).padStart(6)} in  ${String(result.completionTokens).padStart(5)} out` +
      `${result.timedOut ? "  timed out" : ""}${Object.keys(events).length > 0 ? `  ${JSON.stringify(events)}` : ""}`,
  )
}
const passed = results.filter((result) => result.pass).length
const total = (pick: (result: Result) => number) => results.reduce((sum, result) => sum + pick(result), 0)
console.log(
  `\n${label}: ${passed}/${results.length} passed, ${Math.round(total((result) => result.seconds))} s, ` +
    `${total((result) => result.promptTokens)} tokens read, ${total((result) => result.completionTokens)} written, ${total((result) => result.toolCalls)} tool calls`,
)
const out = path.join(home, "logs", "eval", `${new Date().toISOString().replace(/[:.]/g, "-")}-${label}.json`)
await Bun.write(out, JSON.stringify({ label, model, agent, at: new Date().toISOString(), results }, null, 2))
console.log(`saved ${out}`)
