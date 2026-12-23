// Where Bunker keeps everything it owns. One folder, so backing up or deleting Bunker is one action.

import { mkdirSync } from "node:fs"
import os from "node:os"
import path from "node:path"

export type Home = ReturnType<typeof resolveHome>

export function resolveHome(root = process.env.BUNKER_HOME ?? path.join(os.homedir(), "Bunker")) {
  const home = {
    root,
    /** Model weights: `mlx/`, `gguf/`, `image/`, `other/`, each holding `<org>/<name>`. */
    models: path.join(root, "models"),
    /** Bunker's own database. */
    db: path.join(root, "db"),
    /** Generated images, attachments, exports. */
    files: path.join(root, "files"),
    /** Where Chat sessions live. Kept empty of project files, so a chat carries no project instructions. */
    chat: path.join(root, "files", "chat"),
    /** The default folder for Work sessions until the user picks one. */
    work: path.join(root, "files", "work"),
    /** Offline reference collections (ZIM files) the user puts here. */
    reference: path.join(root, "reference"),
    logs: path.join(root, "logs"),
    /** The server's state and the files Bunker generates for it. */
    state: path.join(root, "state"),
    /** Engines and their private runtimes. */
    tools: path.join(root, "tools"),
  }
  Object.values(home).forEach((folder) => mkdirSync(folder, { recursive: true }))
  return home
}
