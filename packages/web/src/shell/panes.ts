// The panes of the app, in rail order.

import type { SessionInfo } from "@opencode/client"
import type { IconName } from "./icons"
import type { PaneID, SessionPane } from "./route"

export type PaneInfo = {
  readonly id: PaneID
  readonly label: string
  readonly icon: IconName
  /** One line for tooltips and empty states. */
  readonly summary: string
  readonly group: "talk" | "make" | "manage"
}

export const panes: readonly PaneInfo[] = [
  { id: "chat", label: "Chat", icon: "chat", summary: "Talk things through. No access to your files.", group: "talk" },
  {
    id: "work",
    label: "Work",
    icon: "work",
    summary: "Hand over a folder of documents, notes or data.",
    group: "talk",
  },
  { id: "code", label: "Code", icon: "code", summary: "Build and change software in a project folder.", group: "talk" },
  { id: "images", label: "Images", icon: "images", summary: "Generate and edit pictures.", group: "make" },
  { id: "swarms", label: "Swarms", icon: "swarms", summary: "Many small agents on one job.", group: "make" },
  {
    id: "arena",
    label: "Arena",
    icon: "columns",
    summary: "One question, several models, side by side.",
    group: "make",
  },
  { id: "browser", label: "Browser", icon: "browser", summary: "An agent that uses the web for you.", group: "make" },
  {
    id: "knowledge",
    label: "Knowledge",
    icon: "brain",
    summary: "Your folders and old conversations, searchable. What Bunker remembers.",
    group: "manage",
  },
  {
    id: "automations",
    label: "Automations",
    icon: "automations",
    summary: "Scheduled tasks and reminders.",
    group: "manage",
  },
  { id: "inbox", label: "Inbox", icon: "inbox", summary: "Results from tasks that ran without you.", group: "manage" },
  {
    id: "maintain",
    label: "Maintain",
    icon: "wrench",
    summary: "Ask Bunker to add a model or change itself.",
    group: "manage",
  },
  { id: "library", label: "Models", icon: "library", summary: "Download, tune and remove models.", group: "manage" },
  {
    id: "settings",
    label: "Settings",
    icon: "settings",
    summary: "Appearance, privacy and this Mac.",
    group: "manage",
  },
]

export const paneInfo = (id: PaneID) => panes.find((pane) => pane.id === id) ?? panes[0]

/** The agent each session pane starts new sessions with. */
export const paneAgent: Record<SessionPane, string> = { chat: "chat", work: "work", code: "code", maintain: "maintain" }

/** Agents whose sessions belong to other panes, or to no list at all. */
const hiddenAgents = new Set(["swarm", "browser", "automation", "explore", "title", "summary", "compaction"])

/** Which session pane a session shows under, if any. */
export function sessionPane(session: SessionInfo): SessionPane | undefined {
  if (session.parentID) return undefined
  if (session.agent === "chat") return "chat"
  if (session.agent === "work") return "work"
  if (session.agent === "maintain") return "maintain"
  if (session.agent && hiddenAgents.has(session.agent)) return undefined
  return "code"
}

export const newLabel: Record<SessionPane, string> = {
  chat: "New chat",
  work: "New task",
  code: "New session",
  maintain: "New request",
}
