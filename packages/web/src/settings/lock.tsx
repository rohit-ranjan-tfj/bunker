// Settings, "Sign-in": signing this browser out, and choosing a password of one's own. Changing the password is
// also how every other browser and device is signed out, because each sign-in is tied to the password.

import { createSignal, Show } from "solid-js"
import { useHub } from "@/hub/store"
import { describeError } from "@/lib/format"
import { forget } from "@/server/auth"

const SHORTEST = 8

export function LockSection() {
  const hub = useHub()
  const [password, setPassword] = createSignal("")
  const [again, setAgain] = createSignal("")
  const [problem, setProblem] = createSignal<string>()
  const [saved, setSaved] = createSignal<{ canRestart: boolean }>()
  const [restarting, setRestarting] = createSignal(false)

  const hint = () => {
    if (!password()) return undefined
    if (password().length < SHORTEST) return `At least ${SHORTEST} characters.`
    if (again() && again() !== password()) return "The two do not match."
    return undefined
  }
  const ready = () => password().length >= SHORTEST && again() === password()

  function lock() {
    forget()
    location.reload()
  }

  async function change(event: SubmitEvent) {
    event.preventDefault()
    if (!ready()) return
    setProblem(undefined)
    await hub.api
      .put<{ canRestart: boolean }>("/settings/password", { password: password() })
      .then((done) => {
        setSaved(done)
        setPassword("")
        setAgain("")
      })
      .catch((cause: unknown) => setProblem(describeError(cause)))
  }

  async function restart() {
    setRestarting(true)
    const sent = await hub.api.post("/restart").then(
      () => true,
      (cause: unknown) => {
        setProblem(describeError(cause))
        return false
      },
    )
    if (!sent) return setRestarting(false)
    // The new server no longer knows this browser, so it goes to the sign-in page.
    await new Promise((resolve) => setTimeout(resolve, 6000))
    lock()
  }

  return (
    <section class="bk-setting-group" aria-labelledby="set-lock">
      <h2 id="set-lock">Sign-in</h2>
      <div class="bk-setting">
        <div>
          <span class="bk-setting-name">Lock this browser</span>
          <span class="bk-setting-help">
            Signs this browser out. To come back, run <code>bin/bunker open</code> on the Mac or type the password. A
            lock keeps other people and other devices out of the app; it does not hide Bunker's files from someone using
            your account on this Mac.
          </span>
        </div>
        <button type="button" class="bk-button" onClick={lock}>
          Lock
        </button>
      </div>
      <form class="bk-backup" onSubmit={change}>
        <div class="bk-backup-pair">
          <label class="bk-field">
            <span>A password of your own</span>
            <input
              type="password"
              autocomplete="new-password"
              value={password()}
              onInput={(event) => {
                setPassword(event.currentTarget.value)
                setSaved(undefined)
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
          Replaces the long password Bunker made for itself. It is kept in a file only your Mac account can read, so do
          not reuse one from somewhere else. Changing it signs out every browser and device, this one included.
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
          <Show
            when={saved()}
            fallback={
              <button type="submit" class="bk-button" disabled={!ready()}>
                Change password
              </button>
            }
          >
            {(done) => (
              <>
                <Show when={done().canRestart}>
                  <button type="button" class="bk-button" disabled={restarting()} onClick={() => void restart()}>
                    {restarting() ? "Restarting…" : "Restart Bunker"}
                  </button>
                </Show>
                <span role="status">
                  Saved. It applies when Bunker restarts
                  {done().canRestart ? "" : " (stop it and run bin/bunker start)"}; then sign in with the new password.
                </span>
              </>
            )}
          </Show>
        </div>
      </form>
    </section>
  )
}
