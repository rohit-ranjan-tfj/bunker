// Backups from the command line, for `bin/bunker backup` and `bin/bunker restore`.
//
//   bun backup-cli.ts backup [folder]    write a backup (Bunker may be running)
//   bun backup-cli.ts restore <file>     put one back (Bunker must be stopped; the launcher checks)
//
// The passphrase is the first line of standard input, so it never appears on a command line.

import path from "node:path"
import { BackupError, restoreBackup, writeBackup } from "./backup"
import { resolveHome } from "./home"
import { version } from "./version"

const [action, target] = process.argv.slice(2)
const passphrase = (await Bun.stdin.text()).split("\n")[0] ?? ""
const home = resolveHome()

const work =
  action === "backup"
    ? writeBackup({
        home,
        folder: path.resolve(target ?? path.join(home.root, "backups")),
        passphrase,
        version,
      }).then((made) => `Backup written: ${made.path} (${(made.bytes / 1e6).toFixed(1)} MB)`)
    : action === "restore" && target
      ? restoreBackup({ home, file: path.resolve(target), passphrase }).then(
          (done) =>
            `Restored the backup made on ${new Date(done.manifest.created).toLocaleString()}.` +
            (done.aside ? `\nWhat was there before is kept in ${done.aside}` : ""),
        )
      : Promise.reject(new BackupError("Use: backup [folder], or restore <file>."))

await work.then(
  (message) => console.log(message),
  (cause: unknown) => {
    console.error(cause instanceof BackupError ? cause.message : cause)
    process.exitCode = 1
  },
)
