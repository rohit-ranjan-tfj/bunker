import { afterEach, describe, expect, test } from "bun:test"
import { X509Certificate } from "node:crypto"
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { coverage, ensureCertificates } from "../src/certificates"

const DAY = 24 * 60 * 60 * 1000

describe("certificates for other devices", () => {
  const cleanup: string[] = []
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  async function start() {
    const folder = await mkdtemp(path.join(os.tmpdir(), "bunker-certificates-"))
    cleanup.push(folder)
    const issue = (addresses: readonly string[], now?: () => number) =>
      ensureCertificates({ folder, label: "Bunker on Test's Mac", names: ["test-mac.local"], addresses, now })
    const openssl = async (...args: string[]) => {
      const child = Bun.spawn(["/usr/bin/openssl", ...args], { cwd: folder, stdout: "pipe", stderr: "pipe" })
      const [code, out, errors] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      return { code, text: out + errors }
    }
    return { folder, issue, openssl }
  }

  test("the authority is made once; the server certificate names this Mac and is renewed when that changes", async () => {
    const { folder, issue } = await start()
    const first = await issue(["192.168.1.57"])
    const authority = new X509Certificate(first.authority)
    const server = new X509Certificate(first.certificate)
    expect(authority.ca).toBe(true)
    // Only letters, digits and a few marks of the computer's name reach the certificate.
    expect(authority.subject).toContain("CN=Bunker on Tests Mac")
    expect(first.label).toBe("Bunker on Tests Mac")
    expect(server.ca).toBe(false)
    expect(server.verify(authority.publicKey)).toBe(true)
    expect(coverage(server)).toEqual(["DNS:test-mac.local", "IP:192.168.1.57"])
    // Devices refuse server certificates that are valid for too long.
    expect((first.expires - Date.now()) / DAY).toBeLessThan(400)
    expect(first.fingerprint).toMatch(/^([0-9A-F]{2} ){31}[0-9A-F]{2}$/)
    expect((await stat(path.join(folder, "authority.key"))).mode & 0o777).toBe(0o600)
    expect((await stat(path.join(folder, "server.key"))).mode & 0o777).toBe(0o600)

    const again = await issue(["192.168.1.57"])
    expect(again.certificate).toBe(first.certificate)
    expect(again.key).toBe(first.key)

    const moved = await issue(["10.0.0.8"])
    expect(moved.authority).toBe(first.authority)
    expect(moved.fingerprint).toBe(first.fingerprint)
    expect(coverage(new X509Certificate(moved.certificate))).toEqual(["DNS:test-mac.local", "IP:10.0.0.8"])
  })

  test("a server certificate near its end is made again; the authority devices trust is kept", async () => {
    const { issue } = await start()
    const first = await issue(["192.168.1.57"])
    const later = await issue(["192.168.1.57"], () => Date.now() + 380 * DAY)
    expect(later.certificate).not.toBe(first.certificate)
    expect(later.authority).toBe(first.authority)
  })

  test("the authority cannot vouch for a site on the internet, even with its key", async () => {
    const { folder, issue, openssl } = await start()
    await issue(["192.168.1.57"])
    expect((await openssl("verify", "-CAfile", "bunker-certificate.crt", "server.crt")).code).toBe(0)
    await writeFile(
      path.join(folder, "forged.cnf"),
      [
        "[req]",
        "distinguished_name = dn",
        "prompt = no",
        "[dn]",
        "CN = example.com",
        "[ext]",
        "basicConstraints = critical, CA:FALSE",
        "extendedKeyUsage = serverAuth",
        "subjectAltName = DNS:example.com",
        "",
      ].join("\n"),
    )
    await openssl("ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", "forged.key")
    await openssl("req", "-new", "-sha256", "-key", "forged.key", "-config", "forged.cnf", "-out", "forged.csr")
    const signed = await openssl(
      ...["x509", "-req", "-sha256", "-in", "forged.csr", "-CA", "bunker-certificate.crt", "-CAkey", "authority.key"],
      ...["-CAcreateserial", "-days", "30", "-extfile", "forged.cnf", "-extensions", "ext", "-out", "forged.crt"],
    )
    expect(signed.code).toBe(0)
    const verdict = await openssl("verify", "-CAfile", "bunker-certificate.crt", "forged.crt")
    expect(verdict.code).not.toBe(0)
    expect(verdict.text).toContain("permitted subtree violation")
  })

  test("with no name and no address there is nothing to make a certificate for", async () => {
    const { folder } = await start()
    expect(ensureCertificates({ folder, label: "Bunker", names: [], addresses: [] })).rejects.toThrow(
      "no network name or home-network address",
    )
  })
})
