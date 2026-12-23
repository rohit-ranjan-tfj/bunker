// Live readings from this Mac: memory, swap, heat and disk. Everything the governor decides is checked against these.

import { statfs } from "node:fs/promises"

export type Pressure = "normal" | "warn" | "critical" | "unknown"
export type Thermal = "nominal" | "throttled" | "unknown"

export type SystemFacts = {
  readonly chip: string
  readonly memoryBytes: number
  readonly performanceCores: number
  readonly efficiencyCores: number
  readonly os: string
}

export type SystemSample = {
  /** App memory + wired + compressed, as Activity Monitor's "Memory Used". */
  readonly usedBytes: number
  readonly swapUsedBytes: number
  readonly pressure: Pressure
  readonly thermal: Thermal
  /** Percentage of full CPU speed macOS allows right now; under 100 means the Mac is hot. */
  readonly speedLimit: number
  readonly at: number
}

export type DiskUsage = { readonly freeBytes: number; readonly totalBytes: number }

async function run(command: readonly string[]) {
  const child = Bun.spawn([...command], { stdout: "pipe", stderr: "ignore" })
  const text = await new Response(child.stdout).text()
  await child.exited
  return text
}

const number = (text: string) => Number(text.trim()) || 0

export async function facts(): Promise<SystemFacts> {
  const [chip, memory, performance, efficiency, os] = await Promise.all([
    run(["sysctl", "-n", "machdep.cpu.brand_string"]),
    run(["sysctl", "-n", "hw.memsize"]),
    run(["sysctl", "-n", "hw.perflevel0.physicalcpu"]),
    run(["sysctl", "-n", "hw.perflevel1.physicalcpu"]),
    run(["sw_vers", "-productVersion"]),
  ])
  return {
    chip: chip.trim(),
    memoryBytes: number(memory),
    performanceCores: number(performance),
    efficiencyCores: number(efficiency),
    os: `macOS ${os.trim()}`,
  }
}

export async function sample(): Promise<SystemSample> {
  const [vm, swap, level, therm] = await Promise.all([
    run(["vm_stat"]),
    run(["sysctl", "-n", "vm.swapusage"]),
    run(["sysctl", "-n", "kern.memorystatus_vm_pressure_level"]),
    run(["pmset", "-g", "therm"]),
  ])
  const pageSize = Number(/page size of (\d+) bytes/.exec(vm)?.[1] ?? 16384)
  const pages = (name: string) => Number(new RegExp(`${name}:\\s+(\\d+)`).exec(vm)?.[1] ?? 0)
  const used =
    (pages("Pages active") +
      pages("Pages wired down") +
      pages("Pages occupied by compressor") -
      pages("Pages purgeable")) *
    pageSize
  const swapUsedMB = Number(/used = ([\d.]+)M/.exec(swap)?.[1] ?? 0)
  const pressures: Record<string, Pressure> = { "1": "normal", "2": "warn", "4": "critical" }
  const limit = /CPU_Speed_Limit\s*=\s*(\d+)/.exec(therm)?.[1]
  const speedLimit = limit === undefined ? 100 : Number(limit)
  return {
    usedBytes: Math.max(0, used),
    swapUsedBytes: Math.round(swapUsedMB * 1024 * 1024),
    pressure: pressures[level.trim()] ?? "unknown",
    thermal: therm.trim() === "" ? "unknown" : speedLimit < 100 ? "throttled" : "nominal",
    speedLimit,
    at: Date.now(),
  }
}

export async function disk(path: string): Promise<DiskUsage> {
  const stats = await statfs(path)
  return { freeBytes: stats.bavail * stats.bsize, totalBytes: stats.blocks * stats.bsize }
}
