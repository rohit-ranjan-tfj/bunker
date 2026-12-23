// Settings, "Backup": one encrypted file with conversations, memories, settings and files. The passphrase is
// typed here each time and kept nowhere.

import type { BackupInfo } from "@bunker/hub/api"
import { createSignal, Show } from "solid-js"
import { useHub } from "@/hub/store"
import { bytes, describeError } from "@/lib/format"

export function BackupSection() {
  const hub = useHub()
  const [info, setInfo] = createSignal<BackupInfo>()
  const [folder, setFolder] = createSignal("")
  const [passphrase, setPassphrase] = createSignal("")
  const [again, setAgain] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [problem, setProblem] = createSignal<string>()
  const [done, setDone] = createSignal(false)
  void hub.api
    .get<BackupInfo>("/backup")
    .then((loaded) => {
      setInfo(loaded)
      setFolder(loaded.folder)
    })
    .catch(() => undefined)

  const shortest = () => info()?.shortest ?? 8
  const hint = () => {
    if (!passphrase()) return undefined
    if (passphrase().length < shortest()) return `At least ${shortest()} characters.`
    if (again() && again() !== passphrase()) return "The two do not match."
    return undefined
  }
  const ready = () => passphrase().length >= shortest() && again() === passphrase() && folder().trim() !== "" && !busy()

  async function make(event: SubmitEvent) {
    event.preventDefault()
    if (!ready()) return
    setBusy(true)
    setProblem(undefined)
    setDone(false)
    await hub.api
      .post<BackupInfo>("/backup", { folder: folder().trim(), passphrase: passphrase() })
      .then((made) => {
        setInfo(made)
        setPassphrase("")
        setAgain("")
        setDone(true)
      })
      .catch((cause: unknown) => setProblem(describeError(cause)))
    setBusy(false)
  }

  return (
    <section class="bk-setting-group" aria-labelledby="set-backup">
      <h2 id="set-backup">Backup</h2>
      <p class="bk-setting-lead">
        One encrypted file with your conversations, memories, knowledge index, settings, schedules and the files in
        Bunker's folders. Models and tools are left out: they can be downloaded again. Keep the file on another disk.
      </p>
      <form class="bk-backup" onSubmit={make}>
        <label class="bk-field">
          <span>Folder for the backup</span>
          <input
            type="text"
            value={folder()}
            spellcheck={false}
            autocomplete="off"
            onInput={(event) => setFolder(event.currentTarget.value)}
          />
        </label>
        <div class="bk-backup-pair">
          <label class="bk-field">
            <span>Passphrase</span>
            <input
              type="password"
              autocomplete="new-password"
              value={passphrase()}
              onInput={(event) => {
                setPassphrase(event.currentTarget.value)
                setDone(false)
              }}
            />
          </label>
          <label class="bk-field">
            <span>The same again</span>
            <input
              type="password"
              autocomplete="new-password"
              value={again()}
              onInput={(event) => setAgain(event.currentTarget.value)}
            />
          </label>
        </div>
        <p class="bk-field-help">
          Bunker does not keep the passphrase. Without it the backup cannot be opened by anyone, you included.
        </p>
        <Show when={hint()}>
          <p class="bk-field-help bk-backup-hint">{hint()}</p>
        </Show>
        <Show when={problem()}>
          <div class="bk-error" role="alert">
            <span>{problem()}</span>
          </div>
        </Show>
        <div class="bk-backup-foot">
          <button type="submit" class="bk-button" disabled={!ready()}>
            {busy() ? "Backing up…" : "Back up now"}
          </button>
          <Show when={info()?.last}>
            {(last) => (
              <span class="bk-faint" role="status">
                {done() ? "Done. " : "Last backup: "}
                {new Date(last().at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })},{" "}
                {bytes(last().bytes)}, at <span class="bk-backup-path">{last().path}</span>
              </span>
            )}
          </Show>
        </div>
      </form>
      <p class="bk-field-help">
        To put a backup back, stop Bunker and run <code>bin/bunker restore</code> with the file. What is there at that
        moment is moved aside first, not deleted.
      </p>
    </section>
  )
}
