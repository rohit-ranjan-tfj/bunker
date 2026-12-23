// How the Usage section says its numbers.

import type { UsageRow } from "@bunker/hub/api"

/** 95 s, 12 min, 3 h 10 min. */
export function duration(ms: number) {
  const seconds = Math.round(ms / 1000)
  if (seconds < 100) return `${seconds} s`
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`
  return `${Math.floor(seconds / 3600)} h ${Math.round((seconds % 3600) / 60)} min`
}

/** 24 Dec. */
export function shortDay(day: string) {
  const [year, month, date] = day.split("-").map(Number)
  return new Date(year, month - 1, date).toLocaleDateString([], { day: "numeric", month: "short" })
}

/** Tokens written per second of model time. A rough overall pace, not a benchmark. */
export function pace(row: UsageRow) {
  if (row.busyMs < 1000 || row.completionTokens === 0) return undefined
  const value = row.completionTokens / (row.busyMs / 1000)
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} tok/s`
}
