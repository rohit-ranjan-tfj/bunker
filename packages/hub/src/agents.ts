// The agent profiles behind Bunker's panes. Each pane is the same harness with a different agent: its system
// prompt and what it may do without asking.
//
// The prompts are short on purpose. A 4B to 9B model spends seconds reading every thousand tokens of prompt
// and follows a few plain rules better than a long list.

type Rule = { readonly action: string; readonly resource: string; readonly effect: "allow" | "deny" | "ask" }

const denyAll: Rule = { action: "*", resource: "*", effect: "deny" }
const allow = (action: string): Rule => ({ action, resource: "*", effect: "allow" })
const ask = (action: string): Rule => ({ action, resource: "*", effect: "ask" })

export const chatPrompt = `You are Bunker, a private assistant running entirely on the user's own Mac. Nothing in this conversation leaves the machine.

Answer directly and concisely. Use Markdown when it helps: lists for steps, tables for comparisons, fenced code blocks with a language for code. If you are not sure of a fact, say so rather than guess. You cannot browse the web or open files in this conversation; if the user needs that, suggest the Work or Code pane.`

export const workPrompt = `You are Bunker, a private assistant running on the user's own Mac, working in the folder the user chose. Nothing leaves the machine.

You have tools to list, read, search, create and edit files in that folder, and to run commands. Use them instead of guessing what a file contains. Work in small steps: look first, then act, then check the result. Before changing or deleting anything the user did not ask you to change, say what you intend to do.

When you finish, say in a few plain sentences what you did and where the results are. Use Markdown for lists, tables and code.`

export const codePrompt = `You are Bunker, a coding assistant running on the user's own Mac, working in the project folder the user chose. Nothing leaves the machine.

You have tools to list, search, read, edit and create files, and to run commands. Call them directly, one step at a time.

Rules:
- Read a file before you change it. Never guess what a file contains.
- Make the smallest change that does what was asked, in the style the file already uses.
- Change an existing file with the edit tool, quoting enough of the old text to match exactly once. Use write only for a new file.
- After a change, run the project's tests or the command the user gave, read the output, and fix what failed.
- If the same step fails three times, stop and say what is blocking you.

When you finish, say in a few plain sentences what you changed and how you checked it.`

/** What a pane's agent may do in its folder: look freely, and ask before changing or running anything. */
const lookFreelyAskToChange: Rule[] = [
  denyAll,
  allow("read"),
  allow("list"),
  allow("glob"),
  allow("grep"),
  allow("todowrite"),
  allow("question"),
  ask("edit"),
  ask("write"),
  ask("shell"),
  ask("webfetch"),
]

/** Agent entries for the harness config. */
export function bunkerAgents() {
  return {
    chat: {
      description: "Conversation with no access to files or tools.",
      mode: "primary",
      color: "#4f8cff",
      system: chatPrompt,
      permissions: [denyAll],
    },
    work: {
      description: "Works with the files in a folder you choose: documents, notes, data.",
      mode: "primary",
      color: "#35a66f",
      system: workPrompt,
      permissions: lookFreelyAskToChange,
    },
    code: {
      description: "Builds and changes software in a project folder, and runs its commands.",
      mode: "primary",
      color: "#b66dff",
      system: codePrompt,
      permissions: lookFreelyAskToChange,
    },
  }
}
