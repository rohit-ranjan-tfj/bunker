// How the browser proves itself to the local server.
//
// The server always requires a password, sent as HTTP Basic with the fixed user name "opencode". The app never
// asks for that password in normal use: the launcher opens the app with a one-time pairing code in the URL
// fragment, the app trades the code for a session token, and the token is kept in this browser's local storage.
// A fragment is used because it is never sent to a server or written to its logs.

const storageKey = "bunker.authorization"
const user = "opencode"

export type AuthState =
  | { readonly status: "ready"; readonly authorization: string }
  | { readonly status: "missing"; readonly reason?: string }

export function basic(secret: string) {
  return `Basic ${btoa(`${user}:${secret}`)}`
}

export function remember(authorization: string) {
  localStorage.setItem(storageKey, authorization)
}

export function forget() {
  localStorage.removeItem(storageKey)
}

async function accepted(baseUrl: string, authorization: string) {
  const response = await fetch(`${baseUrl}/api/info`, { headers: { authorization } }).catch(() => undefined)
  return response?.ok === true
}

async function redeem(baseUrl: string, code: string) {
  const response = await fetch(`${baseUrl}/auth/connect/${encodeURIComponent(code)}`, {
    headers: { accept: "application/json" },
  }).catch(() => undefined)
  if (!response?.ok) return undefined
  const body: unknown = await response.json().catch(() => undefined)
  if (!body || typeof body !== "object" || !("token" in body) || typeof body.token !== "string") return undefined
  return basic(body.token)
}

function takePairingCode() {
  const match = /(?:^#|&)pair=([^&]+)/.exec(location.hash)
  if (!match) return undefined
  // Remove the code from the address bar and history so it cannot be copied or replayed.
  history.replaceState(null, "", location.pathname + location.search)
  return decodeURIComponent(match[1])
}

/** Finds a working credential: a pairing code in the URL, then a build-time dev credential, then the stored one. */
export async function resolveAuth(baseUrl: string): Promise<AuthState> {
  const code = takePairingCode()
  if (code) {
    const authorization = await redeem(baseUrl, code)
    if (authorization && (await accepted(baseUrl, authorization))) {
      remember(authorization)
      return { status: "ready", authorization }
    }
  }
  const candidates = [import.meta.env.VITE_BUNKER_AUTH, localStorage.getItem(storageKey)].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  )
  for (const authorization of candidates) {
    if (await accepted(baseUrl, authorization)) return { status: "ready", authorization }
  }
  return {
    status: "missing",
    reason: code
      ? "That link has expired or was already used."
      : candidates.length
        ? "The saved sign-in no longer works."
        : undefined,
  }
}

/** Signs in with the server password typed by the user. Returns the credential when the server accepts it. */
export async function signIn(baseUrl: string, password: string) {
  const authorization = basic(password)
  if (!(await accepted(baseUrl, authorization))) return undefined
  remember(authorization)
  return authorization
}
