// Measuring a model on this Mac, from the Models pane.
//
// A run loads the model with its current settings and measures what a user feels: how long the first word
// takes, how fast words come, how the speed holds when several agents share the model, and how fast it reads a
// long document. One run at a time; the result is kept per model until the next run.

import { runBench } from "@bunker/engines/bench/measure"
import type { Benchmark, BenchmarkProgress, BenchmarksInfo, HubEvent } from "./api"
import type { Db } from "./db"
import type { Engines } from "./engines"
import type { Models } from "./models"
import { HttpError, invalid, notFound, type createRouter } from "./router"

export type BenchOptions = {
  readonly db: Db
  readonly models: Models
  readonly engines: Engines
  readonly emit: (event: HubEvent) => void
  readonly router: ReturnType<typeof createRouter>
  readonly sample: () => Promise<{ readonly thermal: Benchmark["thermal"]; readonly speedLimit: number }>
}

const GB = 1e9

export function createBenchmarks(options: BenchOptions) {
  const results = options.db.records<Benchmark>("benchmarks")
  const state: { running?: BenchmarkProgress; stop?: AbortController } = {}

  function info(): BenchmarksInfo {
    return { running: state.running, results: results.list() }
  }

  const publish = () => options.emit({ type: "benchmarks.updated", info: info() })

  async function run(id: string) {
    const model = await options.models.get(id)
    if (!model) return
    const stop = new AbortController()
    state.stop = stop
    const slots = model.shape.slots
    // One request, then the model's full width; a step in between when the gap is wide.
    const levels = [...new Set([1, ...(slots >= 4 ? [2] : []), slots])]
    const report = await runBench(
      {
        baseURL: options.engines.gateway.url,
        apiKey: options.engines.gateway.key,
        model: id,
        // Thinking off, so the first word measures the model and not how long it chose to think.
        extraBody: { chat_template_kwargs: { enable_thinking: false } },
      },
      {
        concurrency: levels,
        maxTokens: 160,
        longPromptTokens: Math.max(1000, Math.min(6000, Math.floor(model.shape.contextTokens * 0.6))),
        signal: stop.signal,
        onProgress(step, steps, label) {
          state.running = { id, step, steps, label, since: state.running?.since ?? Date.now() }
          publish()
        },
      },
    ).catch((cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause))))
    const reading = await options.sample()
    state.running = undefined
    state.stop = undefined
    if (report instanceof Error || stop.signal.aborted) return publish()
    const failed = report.levels.every((level) => level.streams.every((stream) => !stream.ok))
    const benchmark: Benchmark = {
      id,
      at: Date.now(),
      shape: model.shape,
      quant: model.quant,
      levels: report.levels.map((level) => ({
        concurrency: level.concurrency,
        firstTokenMs: level.meanTtftMs,
        tokensPerSecond: level.meanStreamTokensPerSecond,
        totalTokensPerSecond: level.aggregateTokensPerSecond,
        failures: level.failures,
        peakUsedBytes: Math.round(level.peakUsedGB * GB),
        // Swap already in use before the test belongs to other apps, so only the growth is reported.
        peakSwapBytes: Math.round(Math.max(0, level.peakSwapGB - report.baseline.swapUsedGB) * 1024 ** 3),
      })),
      longPrompt: report.longPrompt.ok
        ? {
            promptTokens: report.longPrompt.promptTokens,
            firstTokenMs: report.longPrompt.ttftMs,
            promptTokensPerSecond: report.longPrompt.promptTokensPerSecond,
          }
        : undefined,
      thermal: reading.thermal,
      speedLimit: reading.speedLimit,
      problem: failed ? (report.levels[0]?.streams[0]?.error ?? "The model did not answer.") : undefined,
    }
    results.put(id, benchmark)
    publish()
  }

  const router = options.router
  router.get("/benchmarks", info)
  router.post("/benchmarks", async ({ body }) => {
    const { id } = await body<{ id?: string }>()
    if (!id) invalid("Give the id of the model to measure.")
    const model = await options.models.get(id)
    if (!model) notFound("That model")
    if (model.role !== "chat" || model.engine === "none") invalid("Only chat models with an engine can be measured.")
    if (state.running) throw new HttpError(409, "A measurement is already running.", "busy")
    state.running = { id, step: 0, steps: 1, label: "Starting", since: Date.now() }
    publish()
    void run(id)
    return info()
  })
  router.post("/benchmarks/stop", () => {
    state.stop?.abort()
    return info()
  })

  return {
    info,
    forget(id: string) {
      results.remove(id)
    },
    close() {
      state.stop?.abort()
    },
  }
}
