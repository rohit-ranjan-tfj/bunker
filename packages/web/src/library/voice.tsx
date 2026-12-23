// Models, "Your voice": teach a copy of a small model to write the way the user does, from a folder of their
// own writing. The training runs on this Mac and takes the whole memory while it lasts.

import type { PersonalInfo, PersonalJob } from "@bunker/hub/api"
import { createSignal, For, Show } from "solid-js"
import { useHub } from "@/hub/store"
import { bytes, describeError, tildePath } from "@/lib/format"
import { FolderPicker } from "@/session/folder-picker"
import { Icon } from "@/shell/icons"

const stages: Record<PersonalJob["stage"], string> = {
  reading: "Reading your writing",
  answers: "Collecting ordinary answers, so it still answers plain questions plainly",
  training: "Training",
  saving: "Saving the new model",
  done: "Done",
  failed: "It did not work",
  stopped: "Stopped",
}

export function VoiceSection() {
  const hub = useHub()
  const [info, setInfo] = createSignal<PersonalInfo>()
  const [name, setName] = createSignal("")
  const [folder, setFolder] = createSignal("")
  const [base, setBase] = createSignal("")
  const [picking, setPicking] = createSignal(false)
  const [problem, setProblem] = createSignal<string>()
  const load = () =>
    hub.api
      .get<PersonalInfo>("/personal")
      .then(setInfo)
      .catch(() => undefined)
  void load()
  hub.on((event) => {
    if (event.type === "personal.updated" || event.type === "models.updated") void load()
  })

  const home = () => hub.status.home.replace(/\/Bunker$/, "")
  const job = () => info()?.job
  const busy = () => {
    const stage = job()?.stage
    return stage === "reading" || stage === "answers" || stage === "training" || stage === "saving"
  }
  const chosen = () => base() || info()?.bases[0]?.id || ""
  const ready = () => name().trim() !== "" && folder() !== "" && chosen() !== "" && !busy()
  const part = () => {
    const current = job()
    if (!current?.steps) return 0
    return Math.round(((current.step ?? 0) / current.steps) * 100)
  }
  const attempt = (work: Promise<PersonalInfo>) => {
    setProblem(undefined)
    void work.then(setInfo, (cause: unknown) => setProblem(describeError(cause)))
  }

  return (
    <section class="bk-voice" aria-labelledby="voice-title">
      <div class="bk-section-head">
        <h2 id="voice-title">Your voice</h2>
      </div>
      <p class="bk-setting-lead">
        Teach a copy of a small model to write the way you do, from a folder of your own writing: letters, notes or
        posts as plain text or Markdown, at least {info()?.fewest ?? 20} passages. Nothing leaves this Mac. It takes
        about 5 to 20 minutes, and no other model can run meanwhile.
      </p>
      <Show
        when={info()?.ready ?? true}
        fallback={<p class="bk-note">The training tools are not installed. Run bin/bunker setup engine.</p>}
      >
        <Show
          when={(info()?.bases.length ?? 0) > 0}
          fallback={<p class="bk-note">Install an MLX chat model first; a 4B model is a good one to teach.</p>}
        >
          <form
            class="bk-backup"
            onSubmit={(event) => {
              event.preventDefault()
              if (!ready()) return
              attempt(
                hub.api.post<PersonalInfo>("/personal", { name: name().trim(), folder: folder(), base: chosen() }),
              )
            }}
          >
            <div class="bk-backup-pair">
              <label class="bk-field">
                <span>Name</span>
                <input
                  type="text"
                  placeholder="My letters"
                  value={name()}
                  disabled={busy()}
                  onInput={(event) => setName(event.currentTarget.value)}
                />
              </label>
              <label class="bk-field">
                <span>Model to teach</span>
                <select value={chosen()} disabled={busy()} onChange={(event) => setBase(event.currentTarget.value)}>
                  <For each={info()?.bases}>
                    {(item) => (
                      <option value={item.id}>
                        {item.name} ({bytes(item.bytes)})
                      </option>
                    )}
                  </For>
                </select>
              </label>
            </div>
            <div class="bk-voice-folder">
              <button
                type="button"
                class="bk-button"
                data-variant="quiet"
                disabled={busy()}
                onClick={() => setPicking(true)}
              >
                <Icon name="folder" size={13} /> {folder() ? "Change folder" : "Choose the folder of your writing"}
              </button>
              <Show when={folder()}>
                <span class="bk-faint">{tildePath(folder(), home())}</span>
              </Show>
            </div>
            <Show when={problem()}>
              <div class="bk-error" role="alert">
                <span>{problem()}</span>
              </div>
            </Show>
            <div class="bk-backup-foot">
              <Show
                when={busy()}
                fallback={
                  <button type="submit" class="bk-button" disabled={!ready()}>
                    Start teaching
                  </button>
                }
              >
                <button
                  type="button"
                  class="bk-button"
                  onClick={() => attempt(hub.api.delete<PersonalInfo>("/personal/job"))}
                >
                  Stop
                </button>
              </Show>
              <span class="bk-faint">The new model is a full copy, the same size as the one it is made from.</span>
            </div>
          </form>
          <Show when={job()}>
            {(current) => (
              <div class="bk-voice-job" role="status" data-stage={current().stage}>
                <div class="bk-voice-line">
                  <strong>{current().name}</strong>
                  <span>
                    {stages[current().stage]}
                    <Show when={current().stage === "training" && current().steps}>
                      {" "}
                      · step {current().step ?? 0} of {current().steps}
                    </Show>
                  </span>
                </div>
                <Show when={current().stage === "training" || current().stage === "saving"}>
                  <div class="bk-progress">
                    <span style={{ width: `${current().stage === "saving" ? 100 : part()}%` }} />
                  </div>
                </Show>
                <Show when={current().loss !== undefined}>
                  <p class="bk-faint">
                    {current().examples} examples. Error on what it is learning from: {current().loss?.toFixed(2)}
                    <Show when={current().check !== undefined}>
                      ; on writing held back to check: {current().check?.toFixed(2)}
                    </Show>
                    . Lower is closer to your writing.
                  </p>
                </Show>
                <Show when={current().stage === "done"}>
                  <p>
                    It is in the list above and in every model menu. Start a request with <q>{info()?.ask}</q> and say
                    what to write about; for other questions it answers as the model it was made from.
                  </p>
                </Show>
                <Show when={current().error}>
                  <p class="bk-voice-error">{current().error}</p>
                </Show>
                <Show when={!busy()}>
                  <div>
                    <button
                      type="button"
                      class="bk-link"
                      onClick={() => attempt(hub.api.delete<PersonalInfo>("/personal/job"))}
                    >
                      Dismiss
                    </button>
                  </div>
                </Show>
              </div>
            )}
          </Show>
        </Show>
      </Show>
      <Show when={picking()}>
        <FolderPicker
          current={folder() || home()}
          onPick={(picked) => {
            setFolder(picked)
            setPicking(false)
          }}
          onClose={() => setPicking(false)}
        />
      </Show>
    </section>
  )
}
