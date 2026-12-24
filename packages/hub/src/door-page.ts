// The page a phone or tablet opens once, before its first visit: it hands out Bunker's certificate and says how to
// make the device trust it. Served over plain HTTP on the home network, because a device cannot make a trusted
// HTTPS connection before it has the certificate. Everything on it is public; the fingerprint is there so that
// what arrived on the device can be compared with what this Mac shows.

export const CERTIFICATE_PATH = "/bunker-certificate.crt"

const escape = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)

export type SetupPage = {
  /** What the certificate is called on the device, e.g. "Bunker on kitchen-mac". */
  readonly label: string
  readonly fingerprint: string
  /** The certificate file's text. */
  readonly authority: string
  /** Where Bunker is, once the certificate is trusted. */
  readonly link: string
}

export function setupHtml(page: SetupPage) {
  const label = escape(page.label)
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Trust Bunker on this device</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 17px/1.5 -apple-system, system-ui, sans-serif; margin: 0 auto; max-width: 34rem; padding: 1.5rem 1.25rem 3rem; }
  h1 { font-size: 1.5rem; margin: 0 0 .5rem; }
  h2 { font-size: 1.1rem; margin: 2rem 0 .5rem; }
  ol { padding-left: 1.3rem; }
  li { margin: .5rem 0; }
  .button { display: block; text-align: center; padding: .85rem 1rem; border-radius: .75rem; background: #2f6feb; color: #fff; text-decoration: none; font-weight: 600; margin: 1.25rem 0; }
  .print { font: 14px/1.6 ui-monospace, Menlo, monospace; word-spacing: .2em; padding: .75rem; border: 1px solid #8884; border-radius: .5rem; }
  .faint { opacity: .7; font-size: .9rem; }
</style>
</head>
<body>
<h1>Trust Bunker on this device</h1>
<p>Do this once. Afterwards this device talks to Bunker over an encrypted connection that nobody else on the Wi-Fi can read.</p>
<a class="button" href="${CERTIFICATE_PATH}">Download the certificate</a>

<h2>iPhone or iPad</h2>
<ol>
  <li>Use Safari. Tap the button above and choose <b>Allow</b>.</li>
  <li>Open <b>Settings</b>. Tap <b>Profile Downloaded</b> near the top, then <b>Install</b>.</li>
  <li>Go to <b>Settings › General › About › Certificate Trust Settings</b> and switch on <b>${label}</b>.</li>
</ol>

<h2>Android</h2>
<ol>
  <li>Use Chrome. Tap the button above to download the file.</li>
  <li>Open <b>Settings</b> and search for <b>CA certificate</b>. Choose <b>Install a certificate › CA certificate</b> and pick the downloaded file.</li>
</ol>

<h2>Check it is the right one</h2>
<p>The certificate is called <b>${label}</b>. Its SHA-256 fingerprint is shown on the Mac, in Bunker's Settings under Other devices. It should read:</p>
<p class="print">${escape(page.fingerprint)}</p>
<p class="faint">This certificate can only vouch for this Mac on your home network. It cannot be used for any site on the internet.</p>

<h2>Then</h2>
<p>On the Mac, show a pairing code in Bunker's Settings and scan it with this device. Or open Bunker here and sign in with your Bunker password:</p>
<a class="button" href="${escape(page.link)}">Open Bunker</a>
</body>
</html>
`
}

/** Answers the certificate page's two addresses and nothing else. */
export function setupHandler(page: () => SetupPage | undefined) {
  return (request: Request) => {
    const current = page()
    const pathname = new URL(request.url).pathname
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("", { status: 405 })
    if (!current) return new Response("Not ready yet.", { status: 503 })
    const common = { "cache-control": "no-store", "x-content-type-options": "nosniff" }
    // This type is what makes a phone offer to install the file as a certificate.
    if (pathname === CERTIFICATE_PATH)
      return new Response(current.authority, { headers: { ...common, "content-type": "application/x-x509-ca-cert" } })
    if (pathname === "/")
      return new Response(setupHtml(current), {
        headers: {
          ...common,
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
        },
      })
    return new Response("Not found.", { status: 404 })
  }
}
