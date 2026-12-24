// The encrypted door: how other devices on the home network reach Bunker.
//
// The server itself listens only on this Mac. The door listens on the network with TLS and passes what it decrypts,
// byte for byte, to the server. Pages, streams and terminal connections all go through unchanged, and nothing
// unencrypted leaves this Mac. Beside the door a small plain page hands out the certificate a device has to trust
// and says how to install it. That page holds nothing secret and has no way into Bunker.

import net from "node:net"
import tls from "node:tls"

export type Door = {
  /** The HTTPS port devices open. */
  readonly port: number
  /** The port of the plain page that hands out the certificate. */
  readonly setupPort: number
  /** Puts a new certificate in use for connections made from now on. */
  replace(certificate: string, key: string): void
  close(): Promise<void>
}

export type DoorOptions = {
  readonly certificate: string
  readonly key: string
  /** 0 picks a free port. */
  readonly port: number
  readonly setupPort: number
  /** The server on this Mac that the door leads to. */
  readonly target: { readonly port: number; readonly host?: string }
  /** What to listen on. Default: every network this Mac is on. */
  readonly hostname?: string
  /** Answers the certificate page. */
  readonly setup: (request: Request) => Response | Promise<Response>
}

export async function openDoor(options: DoorOptions): Promise<Door> {
  const hostname = options.hostname ?? "0.0.0.0"
  const open = new Set<net.Socket>()

  const server = tls.createServer({ cert: options.certificate, key: options.key, minVersion: "TLSv1.2" }, (socket) => {
    const inner = net.connect({ host: options.target.host ?? "127.0.0.1", port: options.target.port })
    const pair = [socket, inner]
    pair.forEach((item) => open.add(item))
    const end = () =>
      pair.forEach((item) => {
        open.delete(item)
        item.destroy()
      })
    pair.forEach((item) => {
      item.setNoDelay(true)
      item.on("error", end)
      item.on("close", end)
    })
    // A phone that went to sleep or left the Wi-Fi is noticed and its connection let go.
    socket.setKeepAlive(true, 30_000)
    socket.pipe(inner)
    inner.pipe(socket)
  })
  // A device that does not trust the certificate yet, or something that is not TLS at all: nothing to do.
  server.on("tlsClientError", () => undefined)

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(options.port, hostname, () => {
      server.off("error", reject)
      resolve()
    })
  })
  server.on("error", () => undefined)

  const page = await Promise.resolve()
    .then(() => Bun.serve({ hostname, port: options.setupPort, fetch: options.setup }))
    .catch(async (cause: unknown) => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      throw cause
    })

  const address = server.address()
  return {
    port: typeof address === "object" && address !== null ? address.port : options.port,
    setupPort: page.port ?? options.setupPort,
    replace(certificate, key) {
      server.setSecureContext({ cert: certificate, key, minVersion: "TLSv1.2" })
    },
    async close() {
      await page.stop(true)
      const closed = new Promise<void>((resolve) => server.close(() => resolve()))
      ;[...open].forEach((item) => item.destroy())
      open.clear()
      await closed
    },
  }
}
