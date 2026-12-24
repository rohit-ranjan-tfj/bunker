// Certificates for reaching Bunker from other devices over HTTPS.
//
// Bunker makes its own certificate authority on this Mac, once, and uses it to sign a certificate for this Mac's
// network name and home-network addresses. A device that is told to trust the authority (one install per device)
// then sees Bunker as a secure site, and nobody else on the Wi-Fi can read or change what passes between them.
//
// Trusting an authority is a large thing to ask of a phone, so this one is made narrow: it is only allowed to vouch
// for names ending in `.local` and for private network addresses. Even with its key, nobody can pass themselves off
// to the phone as a site on the internet. The key stays in the state folder and is readable by this user only.

import { X509Certificate } from "node:crypto"
import { existsSync } from "node:fs"
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"

const DAY = 24 * 60 * 60 * 1000
/** Ten years. The authority is installed on devices by hand, so it should outlast them. */
const AUTHORITY_DAYS = 3650
/** Apple refuses server certificates that are valid for more than 825 days. This one is renewed long before. */
const SERVER_DAYS = 397
/** A certificate with less than this left is made again. */
const RENEW_BEFORE = 30 * DAY

/** What the authority may vouch for: `.local` names, this computer, and the address ranges home networks use. */
const PERMITTED = [
  "permitted;DNS:local",
  "permitted;DNS:localhost",
  "permitted;IP:10.0.0.0/255.0.0.0",
  "permitted;IP:172.16.0.0/255.240.0.0",
  "permitted;IP:192.168.0.0/255.255.0.0",
  "permitted;IP:127.0.0.0/255.0.0.0",
]

export type Certificates = {
  /** The authority's certificate file, the one a device installs. Holds nothing secret. */
  readonly authorityFile: string
  readonly authority: string
  /** The server certificate and its key, as PEM text. */
  readonly certificate: string
  readonly key: string
  /** The authority's SHA-256 fingerprint, as devices show it: pairs of hex digits. */
  readonly fingerprint: string
  /** What the authority is called on a device: the name it was given when it was made. */
  readonly label: string
  readonly names: readonly string[]
  readonly addresses: readonly string[]
  /** When the server certificate stops being valid, in ms. */
  readonly expires: number
}

export type CertificateOptions = {
  /** The folder the files are kept in. */
  readonly folder: string
  /** What the authority is called on a device, e.g. "Bunker on Kitchen Mac". */
  readonly label: string
  /** Names this Mac answers to, e.g. `kitchen-mac.local`. The first is the certificate's main name. */
  readonly names: readonly string[]
  /** This Mac's addresses on the home network. */
  readonly addresses: readonly string[]
  readonly now?: () => number
  /** The openssl program. Default: the one that comes with macOS. */
  readonly openssl?: string
}

/** Named for the person who has to pick it out of a folder to send it to a phone. */
const AUTHORITY_FILE = "bunker-certificate.crt"

const DEFAULT_OPENSSL = existsSync("/usr/bin/openssl") ? "/usr/bin/openssl" : "openssl"

/** What a certificate says it is for, as sorted `DNS:name` and `IP:address` entries. */
export function coverage(certificate: X509Certificate) {
  return (certificate.subjectAltName ?? "")
    .split(",")
    .map((entry) => entry.trim().replace(/^IP Address:/, "IP:"))
    .filter(Boolean)
    .sort()
}

const wanted = (names: readonly string[], addresses: readonly string[]) =>
  [...names.map((name) => `DNS:${name}`), ...addresses.map((address) => `IP:${address}`)].sort()

/** Only letters, digits, spaces and a few marks reach the certificate's name, whatever the computer is called. */
const plain = (text: string) => text.replace(/[^A-Za-z0-9 ._-]/g, "").trim() || "this Mac"

export async function ensureCertificates(options: CertificateOptions): Promise<Certificates> {
  const now = options.now ?? Date.now
  const openssl = options.openssl ?? DEFAULT_OPENSSL
  const file = (name: string) => path.join(options.folder, name)
  await mkdir(options.folder, { recursive: true })
  await chmod(options.folder, 0o700)

  async function run(args: readonly string[]) {
    const child = Bun.spawn([openssl, ...args], { cwd: options.folder, stdout: "pipe", stderr: "pipe" })
    const [code, errors] = await Promise.all([child.exited, new Response(child.stderr).text()])
    if (code !== 0) throw new Error(`Making the certificate failed (openssl ${args[0]}): ${errors.trim().slice(-300)}`)
  }

  const read = async (name: string) => {
    const text = await readFile(file(name), "utf8").catch(() => undefined)
    if (!text) return undefined
    try {
      return { text, parsed: new X509Certificate(text) }
    } catch {
      return undefined
    }
  }
  const fresh = (certificate: X509Certificate) => Date.parse(certificate.validTo) - now() > RENEW_BEFORE
  const secret = async (name: string) => {
    if (existsSync(file(name))) await chmod(file(name), 0o600)
  }
  const newKey = async (name: string) => {
    await run(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", name])
    await secret(name)
  }

  async function authority() {
    const kept = await read(AUTHORITY_FILE)
    if (kept && existsSync(file("authority.key")) && fresh(kept.parsed)) return kept
    await writeFile(
      file("authority.cnf"),
      [
        "[req]",
        "distinguished_name = dn",
        "x509_extensions = ext",
        "prompt = no",
        "[dn]",
        `CN = ${plain(options.label)}`,
        "O = Bunker, private to this Mac",
        "[ext]",
        "basicConstraints = critical, CA:TRUE, pathlen:0",
        "keyUsage = critical, keyCertSign, cRLSign",
        "subjectKeyIdentifier = hash",
        `nameConstraints = critical, ${PERMITTED.join(", ")}`,
        "",
      ].join("\n"),
    )
    await newKey("authority.key")
    await run([
      "req",
      "-new",
      "-x509",
      "-sha256",
      "-key",
      "authority.key",
      "-days",
      String(AUTHORITY_DAYS),
      "-config",
      "authority.cnf",
      "-out",
      AUTHORITY_FILE,
    ])
    // Whatever the old authority signed is of no use under the new one.
    await rm(file("server.crt"), { force: true })
    const made = await read(AUTHORITY_FILE)
    if (!made) throw new Error("Making the certificate authority produced no certificate.")
    return made
  }

  async function server(issuer: X509Certificate) {
    const kept = await read("server.crt")
    const key = await readFile(file("server.key"), "utf8").catch(() => undefined)
    const target = wanted(options.names, options.addresses)
    const usable =
      kept !== undefined &&
      key !== undefined &&
      fresh(kept.parsed) &&
      kept.parsed.verify(issuer.publicKey) &&
      coverage(kept.parsed).join() === target.join()
    if (usable) return { text: kept.text, parsed: kept.parsed, key }
    await writeFile(
      file("server.cnf"),
      [
        "[req]",
        "distinguished_name = dn",
        "prompt = no",
        "[dn]",
        `CN = ${plain(options.names[0] ?? "bunker.local")}`,
        "[ext]",
        "basicConstraints = critical, CA:FALSE",
        "keyUsage = critical, digitalSignature",
        "extendedKeyUsage = serverAuth",
        "subjectKeyIdentifier = hash",
        "authorityKeyIdentifier = keyid",
        `subjectAltName = ${target.join(", ")}`,
        "",
      ].join("\n"),
    )
    await newKey("server.key")
    await run(["req", "-new", "-sha256", "-key", "server.key", "-config", "server.cnf", "-out", "server.csr"])
    await run([
      "x509",
      "-req",
      "-sha256",
      "-in",
      "server.csr",
      "-CA",
      AUTHORITY_FILE,
      "-CAkey",
      "authority.key",
      "-CAcreateserial",
      "-days",
      String(SERVER_DAYS),
      "-extfile",
      "server.cnf",
      "-extensions",
      "ext",
      "-out",
      "server.crt",
    ])
    await rm(file("server.csr"), { force: true })
    const made = await read("server.crt")
    if (!made) throw new Error("Making the server certificate produced no certificate.")
    return { text: made.text, parsed: made.parsed, key: await readFile(file("server.key"), "utf8") }
  }

  if (options.names.length + options.addresses.length === 0)
    throw new Error("This Mac has no network name or home-network address to make a certificate for.")
  const root = await authority()
  const leaf = await server(root.parsed)
  return {
    authorityFile: file(AUTHORITY_FILE),
    authority: root.text,
    certificate: leaf.text,
    key: leaf.key,
    fingerprint: root.parsed.fingerprint256.replaceAll(":", " "),
    label: /^CN=(.+)$/m.exec(root.parsed.subject)?.[1] ?? plain(options.label),
    names: options.names,
    addresses: options.addresses,
    expires: Date.parse(leaf.parsed.validTo),
  }
}
