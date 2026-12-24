// Engine benchmark: measures what matters for agents on this machine.
// Works against any OpenAI-compatible chat endpoint (omlx, llama-server, mlx_lm.server).
//
// For each concurrency level it reports time to first token, per-stream and aggregate
// generation speed, and prompt-processing speed on a long uncached prompt. While requests
// run it samples system memory and swap so a run that starts swapping is visible.

export interface BenchTarget {
  readonly baseURL: string
  readonly model: string
  readonly apiKey?: string
  readonly label?: string
  /** Extra body fields merged into every request, e.g. chat_template_kwargs to turn thinking off. */
  readonly extraBody?: Record<string, unknown>
}

export interface BenchOptions {
  readonly concurrency: ReadonlyArray<number>
  readonly maxTokens: number
  /** Approximate size of the long prompt, in tokens, used to measure prompt processing. */
  readonly longPromptTokens: number
  readonly sampleIntervalMs: number
  /** Called before each step with its number, the count of steps and what it measures. */
  readonly onProgress?: (step: number, steps: number, label: string) => void
  /** Stops the run: requests in flight are dropped and the report covers what finished. */
  readonly signal?: AbortSignal
}

export interface StreamResult {
  readonly ok: boolean
  readonly error?: string
  readonly ttftMs: number
  readonly totalMs: number
  readonly promptTokens: number
  readonly completionTokens: number
  /** Tokens per second after the first token arrived. */
  readonly genTokensPerSecond: number
}

export interface MemorySample {
  readonly usedGB: number
  readonly swapUsedGB: number
  readonly pressure: "normal" | "warn" | "critical" | "unknown"
}

export interface LevelResult {
  readonly concurrency: number
  readonly wallMs: number
  readonly streams: ReadonlyArray<StreamResult>
  readonly meanTtftMs: number
  readonly meanStreamTokensPerSecond: number
  readonly aggregateTokensPerSecond: number
  readonly failures: number
  readonly peakUsedGB: number
  readonly peakSwapGB: number
}

export interface BenchReport {
  readonly target: BenchTarget
  readonly startedAt: string
  readonly machine: { readonly memoryGB: number; readonly chip: string }
  readonly baseline: MemorySample
  readonly levels: ReadonlyArray<LevelResult>
  readonly longPrompt: {
    readonly promptTokens: number
    readonly ttftMs: number
    readonly promptTokensPerSecond: number
    readonly ok: boolean
    readonly error?: string
  }
}

const DEFAULTS: BenchOptions = {
  concurrency: [1, 2, 4, 8],
  maxTokens: 200,
  longPromptTokens: 6000,
  sampleIntervalMs: 500,
}

const TOPICS = [
  "how a bicycle derailleur shifts gears",
  "why bread dough needs to rest",
  "how tides are caused by the moon",
  "how a refrigerator moves heat",
  "why leaves change colour in autumn",
  "how a suspension bridge carries load",
  "how vaccines train the immune system",
  "why the sky is blue at noon and red at dusk",
]

function shortPrompt(index: number) {
  // A distinct prefix per stream keeps one request from reusing another's cached prefix.
  const topic = TOPICS[index % TOPICS.length]
  return `Request ${index}-${Math.random().toString(36).slice(2, 8)}. Explain ${topic} in about 150 words.`
}

function longPrompt(tokens: number) {
  // Roughly four characters per token for English prose. The nonce makes the prefix uncacheable.
  const nonce = Math.random().toString(36).slice(2)
  const sentence =
    "The quarterly maintenance report lists each pump, valve and sensor with its last inspection date, measured pressure and any fault recorded by the operator on shift. "
  const repeats = Math.ceil((tokens * 4) / sentence.length)
  return `Document ${nonce}.\n${sentence.repeat(repeats)}\nIn one sentence, say what kind of document this is.`
}

/** What a command prints, or nothing on a machine that does not have it. */
async function sh(cmd: ReadonlyArray<string>) {
  if (!Bun.which(cmd[0])) return ""
  const proc = Bun.spawn([...cmd], { stdout: "pipe", stderr: "ignore" })
  const out = await new Response(proc.stdout).text()
  await proc.exited
  return out
}

export async function sampleMemory(): Promise<MemorySample> {
  const [vm, swap, pressure] = await Promise.all([
    sh(["vm_stat"]),
    sh(["sysctl", "-n", "vm.swapusage"]),
    sh(["sysctl", "-n", "kern.memorystatus_vm_pressure_level"]),
  ])
  const pageSize = Number(/page size of (\d+) bytes/.exec(vm)?.[1] ?? 16384)
  const pages = (name: string) => Number(new RegExp(`${name}:\\s+(\\d+)`).exec(vm)?.[1] ?? 0)
  // "Used" as Activity Monitor shows it: app memory + wired + compressed.
  const used =
    (pages("Pages active") +
      pages("Pages wired down") +
      pages("Pages occupied by compressor") -
      pages("Pages purgeable")) *
    pageSize
  const swapUsedMB = Number(/used = ([\d.]+)M/.exec(swap)?.[1] ?? 0)
  const level = pressure.trim()
  return {
    usedGB: round(used / 1e9, 2),
    swapUsedGB: round(swapUsedMB / 1024, 2),
    pressure: level === "1" ? "normal" : level === "2" ? "warn" : level === "4" ? "critical" : "unknown",
  }
}

function round(value: number, digits: number) {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

async function streamOnce(
  target: BenchTarget,
  prompt: string,
  maxTokens: number,
  signal?: AbortSignal,
): Promise<StreamResult> {
  const started = performance.now()
  const failed = (error: string): StreamResult => ({
    ok: false,
    error,
    ttftMs: 0,
    totalMs: round(performance.now() - started, 0),
    promptTokens: 0,
    completionTokens: 0,
    genTokensPerSecond: 0,
  })
  const response = await fetch(`${target.baseURL.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(target.apiKey ? { authorization: `Bearer ${target.apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: target.model,
      messages: [{ role: "user", content: prompt }],
      max_tokens: maxTokens,
      temperature: 0.7,
      stream: true,
      stream_options: { include_usage: true },
      ...target.extraBody,
    }),
    signal,
  }).catch((cause: unknown) => cause)
  if (!(response instanceof Response)) return failed(String(response))
  if (!response.ok || !response.body) return failed(`HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`)

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let firstTokenAt = 0
  let chunks = 0
  let promptTokens = 0
  let completionTokens = 0
  for (;;) {
    const { done, value } = await reader.read().catch(() => ({ done: true as const, value: undefined }))
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split("\n")
    buffer = lines.pop() ?? ""
    for (const line of lines) {
      if (!line.startsWith("data:")) continue
      const data = line.slice(5).trim()
      if (data === "" || data === "[DONE]") continue
      const event = parse(data)
      if (!event) continue
      const delta = event.choices?.[0]?.delta
      const text = delta?.content ?? delta?.reasoning_content ?? delta?.reasoning
      if (typeof text === "string" && text.length > 0) {
        if (firstTokenAt === 0) firstTokenAt = performance.now()
        chunks += 1
      }
      if (event.usage) {
        promptTokens = event.usage.prompt_tokens ?? promptTokens
        completionTokens = event.usage.completion_tokens ?? completionTokens
      }
    }
  }
  const finished = performance.now()
  if (firstTokenAt === 0) return failed("no tokens received")
  // Servers that omit usage still stream roughly one token per chunk.
  const tokens = completionTokens > 0 ? completionTokens : chunks
  const genSeconds = Math.max((finished - firstTokenAt) / 1000, 0.001)
  return {
    ok: true,
    ttftMs: round(firstTokenAt - started, 0),
    totalMs: round(finished - started, 0),
    promptTokens,
    completionTokens: tokens,
    genTokensPerSecond: round(Math.max(tokens - 1, 1) / genSeconds, 1),
  }
}

interface ChatChunk {
  readonly choices?: ReadonlyArray<{
    readonly delta?: { readonly content?: string; readonly reasoning_content?: string; readonly reasoning?: string }
  }>
  readonly usage?: { readonly prompt_tokens?: number; readonly completion_tokens?: number }
}

function parse(data: string): ChatChunk | undefined {
  try {
    return JSON.parse(data) as ChatChunk
  } catch {
    return undefined
  }
}

async function withSampling<T>(intervalMs: number, work: () => Promise<T>) {
  let peakUsedGB = 0
  let peakSwapGB = 0
  let running = true
  const sampler = (async () => {
    while (running) {
      const sample = await sampleMemory()
      peakUsedGB = Math.max(peakUsedGB, sample.usedGB)
      peakSwapGB = Math.max(peakSwapGB, sample.swapUsedGB)
      await Bun.sleep(intervalMs)
    }
  })()
  const value = await work()
  running = false
  await sampler
  return { value, peakUsedGB, peakSwapGB }
}

function mean(values: ReadonlyArray<number>) {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length
}

export async function runBench(target: BenchTarget, overrides: Partial<BenchOptions> = {}): Promise<BenchReport> {
  const options = { ...DEFAULTS, ...overrides }
  const startedAt = new Date().toISOString()
  const memoryGB = round(Number((await sh(["sysctl", "-n", "hw.memsize"])).trim()) / 1024 ** 3, 0)
  const chip = (await sh(["sysctl", "-n", "machdep.cpu.brand_string"])).trim()

  const steps = options.concurrency.length + 2
  // One short request first so model load time is not charged to the first level.
  options.onProgress?.(1, steps, "Loading the model")
  await streamOnce(target, "Say ready.", 8, options.signal)
  const baseline = await sampleMemory()

  const levels: Array<LevelResult> = []
  for (const [index, concurrency] of options.concurrency.entries()) {
    if (options.signal?.aborted) break
    options.onProgress?.(index + 2, steps, concurrency === 1 ? "One request" : `${concurrency} requests at once`)
    const began = performance.now()
    const sampled = await withSampling(options.sampleIntervalMs, () =>
      Promise.all(
        Array.from({ length: concurrency }, (_, index) =>
          streamOnce(target, shortPrompt(index), options.maxTokens, options.signal),
        ),
      ),
    )
    const wallMs = performance.now() - began
    const good = sampled.value.filter((stream) => stream.ok)
    levels.push({
      concurrency,
      wallMs: round(wallMs, 0),
      streams: sampled.value,
      meanTtftMs: round(mean(good.map((stream) => stream.ttftMs)), 0),
      meanStreamTokensPerSecond: round(mean(good.map((stream) => stream.genTokensPerSecond)), 1),
      aggregateTokensPerSecond: round(
        good.reduce((sum, stream) => sum + stream.completionTokens, 0) / (wallMs / 1000),
        1,
      ),
      failures: sampled.value.length - good.length,
      peakUsedGB: sampled.peakUsedGB,
      peakSwapGB: sampled.peakSwapGB,
    })
  }

  options.onProgress?.(steps, steps, "Reading a long document")
  const long = options.signal?.aborted
    ? await Promise.resolve<StreamResult>({
        ok: false,
        error: "stopped",
        ttftMs: 0,
        totalMs: 0,
        promptTokens: 0,
        completionTokens: 0,
        genTokensPerSecond: 0,
      })
    : await streamOnce(target, longPrompt(options.longPromptTokens), 24, options.signal)
  return {
    target,
    startedAt,
    machine: { memoryGB, chip },
    baseline,
    levels,
    longPrompt: {
      ok: long.ok,
      error: long.error,
      promptTokens: long.promptTokens,
      ttftMs: long.ttftMs,
      promptTokensPerSecond: long.ok && long.promptTokens > 0 ? round(long.promptTokens / (long.ttftMs / 1000), 0) : 0,
    },
  }
}

export function summarize(report: BenchReport) {
  const rows = report.levels.map(
    (level) =>
      `  x${level.concurrency}: ttft ${level.meanTtftMs} ms | per stream ${level.meanStreamTokensPerSecond} tok/s | total ${level.aggregateTokensPerSecond} tok/s | peak mem ${level.peakUsedGB} GB | swap ${level.peakSwapGB} GB | failed ${level.failures}`,
  )
  const long = report.longPrompt.ok
    ? `  long prompt: ${report.longPrompt.promptTokens} tokens in ${report.longPrompt.ttftMs} ms = ${report.longPrompt.promptTokensPerSecond} tok/s`
    : `  long prompt: failed (${report.longPrompt.error})`
  return [
    `${report.target.label ?? report.target.model} @ ${report.target.baseURL}`,
    `  baseline mem ${report.baseline.usedGB} GB, swap ${report.baseline.swapUsedGB} GB, pressure ${report.baseline.pressure}`,
    ...rows,
    long,
  ].join("\n")
}

if (import.meta.main) {
  const args = new Map<string, string>()
  for (let index = 2; index < process.argv.length; index += 2) {
    args.set(process.argv[index].replace(/^--/, ""), process.argv[index + 1] ?? "")
  }
  const baseURL = args.get("url")
  const model = args.get("model")
  if (!baseURL || !model) {
    console.error(
      "usage: bun measure.ts --url http://127.0.0.1:8000/v1 --model <id> [--label x] [--key k] [--levels 1,2,4,8] [--max-tokens 200] [--long 6000] [--extra '{...}'] [--out file.json]",
    )
    process.exit(2)
  }
  const report = await runBench(
    {
      baseURL,
      model,
      apiKey: args.get("key"),
      label: args.get("label"),
      extraBody: args.has("extra") ? (JSON.parse(args.get("extra") ?? "{}") as Record<string, unknown>) : undefined,
    },
    {
      ...(args.has("levels") ? { concurrency: (args.get("levels") ?? "").split(",").map(Number) } : {}),
      ...(args.has("max-tokens") ? { maxTokens: Number(args.get("max-tokens")) } : {}),
      ...(args.has("long") ? { longPromptTokens: Number(args.get("long")) } : {}),
    },
  )
  console.log(summarize(report))
  const out = args.get("out")
  if (out) await Bun.write(out, JSON.stringify(report, null, 2))
}
