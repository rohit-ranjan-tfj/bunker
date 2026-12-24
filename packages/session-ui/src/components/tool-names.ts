// What Bunker's own tools are called in a conversation.
//
// They reach an agent as `bunker_<name>`. A reader should see "Reminder", not the name a program uses.

const NAMES: Record<string, string> = {
  remind: "Reminder",
  image_generate: "Picture",
  image_search: "Web pictures",
  knowledge: "Your knowledge",
  remember: "Memory",
  browser: "Browser",
  reference: "Reference library",
  transcribe: "Transcription",
  table: "Table",
  python: "Python",
  check: "Check",
  restart: "Restart",
  research: "Web research",
  agenda: "Calendar and reminders",
}

/** The title for one of Bunker's tools, or undefined for a tool from somewhere else. */
export function toolTitle(tool: string) {
  if (!tool.startsWith("bunker_")) return undefined
  const name = tool.slice("bunker_".length)
  const words = name.replaceAll("_", " ")
  return NAMES[name] ?? words.charAt(0).toUpperCase() + words.slice(1)
}
