// "Send later": the times offered for a message that should be worked on by itself, with its answer left in
// the Inbox. Made for slow models: ask at night, read in the morning.

export type LaterChoice = { readonly label: string; readonly at: Date }

const clock = (at: Date) => `${at.getHours()}:${String(at.getMinutes()).padStart(2, "0")}`

/** The next time the clock shows this hour, today or tomorrow. */
function next(now: Date, hour: number) {
  const at = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, 0, 0, 0)
  return at.getTime() > now.getTime() ? at : new Date(at.getFullYear(), at.getMonth(), at.getDate() + 1, hour)
}

export function laterChoices(now = new Date()): LaterChoice[] {
  const soon = new Date(now.getTime() + 60 * 60_000)
  const night = next(now, 1)
  const morning = next(now, 9)
  const today = (at: Date) => at.getDate() === now.getDate()
  return [
    { label: `In an hour, at ${clock(soon)}`, at: soon },
    { label: "Overnight, at 1:00", at: night },
    { label: `${today(morning) ? "This" : "Tomorrow"} morning, at 9:00`, at: morning },
  ]
}

/** A time the way the schedule reader takes it: "2026-12-25 01:00". */
export function whenText(at: Date) {
  const two = (value: number) => String(value).padStart(2, "0")
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`
}

/** What to tell the user once it is queued. */
export function queuedNote(at: Date, now = new Date()) {
  const day =
    at.getDate() === now.getDate() ? "today" : at.getTime() - now.getTime() < 36 * 3_600_000 ? "tomorrow" : "later"
  return `Queued for ${clock(at)} ${day}. Bunker has to be running then. The answer will be in the Inbox.`
}
