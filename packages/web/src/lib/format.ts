// Numbers and times as people read them.

/** 3.06 GB, 512 MB. Decimal units, as Finder and model pages show them. */
export function bytes(value: number, digits = 1) {
  if (!Number.isFinite(value) || value <= 0) return "0 MB"
  if (value >= 1e9) return `${(value / 1e9).toFixed(value >= 1e11 ? 0 : digits)} GB`
  if (value >= 1e6) return `${Math.round(value / 1e6)} MB`
  return `${Math.max(1, Math.round(value / 1e3))} KB`
}

/** Memory as macOS counts it: 16 GB means 16 GiB. */
export function memory(value: number, digits = 1) {
  return `${(value / 1024 ** 3).toFixed(digits)} GB`
}

/** 32768 as 32K. */
export function tokens(value: number) {
  if (value >= 1024 && value % 1024 === 0) return `${value / 1024}K`
  if (value >= 10_000) return `${Math.round(value / 1000)}K`
  return value.toLocaleString()
}

export function speed(tokensPerSecond: number | undefined) {
  if (!tokensPerSecond) return undefined
  return `${tokensPerSecond >= 10 ? Math.round(tokensPerSecond) : tokensPerSecond.toFixed(1)} tok/s`
}

export function seconds(ms: number) {
  if (ms < 950) return `${Math.round(ms / 10) * 10} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`
  return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`
}

const dayMs = 86_400_000

function startOfDay(time: number) {
  const date = new Date(time)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

/** The heading a time falls under in a history list. */
export function dayGroup(time: number, now = Date.now()) {
  const days = Math.round((startOfDay(now) - startOfDay(time)) / dayMs)
  if (days <= 0) return "Today"
  if (days === 1) return "Yesterday"
  if (days < 7) return "This week"
  if (days < 31) return "This month"
  return "Older"
}

export function clock(time: number) {
  return new Date(time).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
}

export function shortDate(time: number) {
  return new Date(time).toLocaleDateString([], { month: "short", day: "numeric" })
}

/** `/Users/me/Projects/site` as `~/Projects/site`, given the home folder. */
export function tildePath(path: string, home?: string) {
  if (home && (path === home || path.startsWith(`${home}/`))) return `~${path.slice(home.length)}`
  return path
}

export function folderName(path: string) {
  return path.split("/").filter(Boolean).at(-1) ?? path
}

export function describeError(cause: unknown) {
  if (cause instanceof Error) return cause.message
  if (cause && typeof cause === "object" && "message" in cause && typeof cause.message === "string") return cause.message
  return "The request failed."
}
