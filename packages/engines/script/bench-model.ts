// Measures one installed model through the whole local stack: supervisor, driver, gateway.
// Usage: bun script/bench-model.ts --format gguf|mlx --path <file or folder> [--id name] [--context 8192]
//        [--slots 4] [--cache 16] [--levels 1,2,4] [--max-tokens 200] [--long 6000] [--out report.json]

import os from "node:os"
import path from "node:path"
import { runBench, summarize } from "../src/bench/measure"
import { startGateway, type Usage } from "../src/gateway"
import { createLlamaCpp } from "../src/llamacpp"
import { createOmlx } from "../src/omlx"
import { createSupervisor } from "../src/supervisor"
import type { ModelRef, RunShape } from "../src/types"

const flags = new Map<string, string>()
for (let index = 2; index < process.argv.length; index += 2)
  flags.set(process.argv[index].replace(/^--/, ""), process.argv[index + 1] ?? "")
const flag = (name: string, fallback?: string) => flags.get(name) ?? fallback

const format = flag("format", "gguf") as ModelRef["format"]
const file = flag("path")
if (!file) {
  console.error("usage: bun script/bench-model.ts --format gguf|mlx --path <file or folder>")
  process.exit(2)
}
const home = process.env.BUNKER_HOME ?? path.join(os.homedir(), "Bunker")
const model: ModelRef = { id: flag("id", path.basename(file))!, format, path: file, bytes: 0 }
const shape: RunShape = {
  contextTokens: Number(flag("context", "8192")),
  slots: Number(flag("slots", "4")),
  cacheBits: Number(flag("cache", "16")) as RunShape["cacheBits"],
}
const usage: Usage[] = []
const supervisor = createSupervisor({
  drivers: [
    createLlamaCpp({ logPath: path.join(home, "logs", "llamacpp.log") }),
    createOmlx({
      home,
      logPath: path.join(home, "logs", "omlx.log"),
      memoryCeilingBytes: Number(flag("ceiling-gb", "12.7")) * 1024 ** 3,
    }),
  ],
  resolve: (id) => (id === model.id ? model : undefined),
  shape: () => shape,
  onChange: (state) => state.loading && console.error(`  [${state.loading.engine}] ${state.loading.stage}`),
})
const gateway = startGateway({ supervisor, models: () => [{ id: model.id }], onUsage: (item) => usage.push(item) })

const loadStarted = performance.now()
const lease = await supervisor.acquire(model.id)
lease.release()
const loadSeconds = (performance.now() - loadStarted) / 1000
console.error(`loaded in ${loadSeconds.toFixed(1)} s on ${supervisor.state().loaded?.engine}`)

const report = await runBench(
  {
    baseURL: gateway.url,
    model: model.id,
    apiKey: gateway.key,
    label: `${model.id} (${supervisor.state().loaded?.engine})`,
  },
  {
    concurrency: flag("levels", "1,2,4")!.split(",").map(Number),
    maxTokens: Number(flag("max-tokens", "200")),
    longPromptTokens: Number(flag("long", "6000")),
  },
)
console.log(summarize(report))
const speeds = usage.flatMap((item) => (item.tokensPerSecond ? [item.tokensPerSecond] : []))
console.log(
  `  gateway saw ${usage.length} requests, mean ${Math.round((speeds.reduce((a, b) => a + b, 0) / Math.max(speeds.length, 1)) * 10) / 10} tok/s per stream`,
)
const out = flag("out")
if (out)
  await Bun.write(
    out,
    JSON.stringify({ ...report, shape, loadSeconds, engine: supervisor.state().loaded?.engine }, null, 2),
  )
gateway.stop()
await supervisor.close()
