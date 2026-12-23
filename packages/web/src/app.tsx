import { DialogProvider } from "@bunker/kit/context/dialog"
import { FileComponentProvider } from "@bunker/kit/context/file"
import { ThemeProvider } from "@bunker/kit/theme/context"
import { File } from "@bunker/session-ui/file"
import { MetaProvider } from "@solidjs/meta"
import { createResource, createSignal, ErrorBoundary, Match, Show, Switch } from "solid-js"
import { HubProvider, useHub } from "@/hub/store"
import { resolveAuth, signIn } from "@/server/auth"
import { baseUrl, ClientProvider } from "@/server/client"
import { VoiceProvider } from "@/voice/voice"
import { DataProvider } from "@/server/data"
import { Shell } from "@/shell/shell"

export function App() {
  return (
    <MetaProvider>
      <ThemeProvider>
        <ErrorBoundary fallback={(error) => <Fatal error={error} />}>
          <DialogProvider>
            <FileComponentProvider component={File}>
              <Gate />
            </FileComponentProvider>
          </DialogProvider>
        </ErrorBoundary>
      </ThemeProvider>
    </MetaProvider>
  )
}

/** Holds the app back until this browser has a credential the server accepts. */
function Gate() {
  const [auth, { mutate }] = createResource(() => resolveAuth(baseUrl))
  const ready = () => {
    const state = auth()
    return state?.status === "ready" ? state.authorization : undefined
  }
  const reason = () => {
    const state = auth()
    return state?.status === "missing" ? state.reason : undefined
  }
  return (
    <Switch>
      <Match when={auth.loading}>
        <Splash label="Connecting" />
      </Match>
      <Match when={ready()} keyed>
        {(authorization) => (
          <ClientProvider authorization={authorization}>
            <Workspace />
          </ClientProvider>
        )}
      </Match>
      <Match when={true}>
        <SignIn reason={reason()} onSignedIn={(authorization) => mutate({ status: "ready", authorization })} />
      </Match>
    </Switch>
  )
}

/** Loads what the hub knows about this Mac, then mounts the data store and the shell. */
function Workspace() {
  return (
    <HubProvider fallback={<Splash label="Loading" />}>
      <Mounted />
    </HubProvider>
  )
}

// Sessions default to Chat's own folder, which holds no project files or instructions.
function Mounted() {
  const hub = useHub()
  return (
    <DataProvider directory={hub.status.folders.chat}>
      <VoiceProvider>
        <Shell />
      </VoiceProvider>
    </DataProvider>
  )
}

function Splash(props: { label: string }) {
  return (
    <div class="bk-splash" role="status" aria-live="polite">
      <div class="bk-splash-mark" aria-hidden="true" />
      <span>{props.label}</span>
    </div>
  )
}

function SignIn(props: { reason?: string; onSignedIn: (authorization: string) => void }) {
  const [password, setPassword] = createSignal("")
  const [failed, setFailed] = createSignal(false)
  const [busy, setBusy] = createSignal(false)

  async function submit(event: SubmitEvent) {
    event.preventDefault()
    setBusy(true)
    const authorization = await signIn(baseUrl, password())
    setBusy(false)
    if (!authorization) return setFailed(true)
    props.onSignedIn(authorization)
  }

  return (
    <form class="bk-signin" onSubmit={submit}>
      <div class="bk-splash-mark" aria-hidden="true" />
      <h1>Bunker</h1>
      <p>
        {props.reason ?? "This browser is not paired with your Bunker yet."} Open Bunker from its launcher, or enter the
        server password.
      </p>
      <input
        type="password"
        autocomplete="current-password"
        placeholder="Server password"
        aria-label="Server password"
        value={password()}
        onInput={(event) => {
          setPassword(event.currentTarget.value)
          setFailed(false)
        }}
      />
      <Show when={failed()}>
        <p class="bk-signin-error" role="alert">
          The server did not accept that password.
        </p>
      </Show>
      <button type="submit" disabled={busy() || !password()}>
        {busy() ? "Checking" : "Connect"}
      </button>
    </form>
  )
}

function Fatal(props: { error: unknown }) {
  const message = () =>
    props.error instanceof Error ? (props.error.stack ?? props.error.message) : String(props.error)
  return (
    <div class="bk-fatal" role="alert">
      <h1>Bunker hit an error</h1>
      <pre>{message()}</pre>
      <button type="button" onClick={() => location.reload()}>
        Reload
      </button>
    </div>
  )
}
