import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import tls from "node:tls"
import { ensureCertificates } from "../src/certificates"
import { openDoor } from "../src/door"

describe("the encrypted door", () => {
  const cleanup: (() => Promise<unknown> | unknown)[] = []
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((stop) => stop()))
  })

  async function start() {
    const folder = await mkdtemp(path.join(os.tmpdir(), "bunker-door-"))
    cleanup.push(() => rm(folder, { recursive: true, force: true }))
    const issue = (addresses: readonly string[]) =>
      ensureCertificates({ folder, label: "Bunker on Test Mac", names: ["localhost"], addresses })
    const made = await issue(["127.0.0.1"])
    // The server the door leads to: plain HTTP, on this computer only.
    const inner = Bun.serve<undefined>({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request, server) {
        const url = new URL(request.url)
        if (url.pathname === "/ws") return server.upgrade(request) ? undefined : new Response("", { status: 400 })
        if (url.pathname === "/hello") return new Response(`hello ${request.headers.get("host")}`)
        if (url.pathname === "/big") return new Response("x".repeat(3_000_000))
        if (url.pathname === "/echo") return new Response(request.body)
        if (url.pathname === "/stream")
          return new Response(
            new ReadableStream({
              async start(controller) {
                for (const part of ["one\n", "two\n", "three\n"]) {
                  controller.enqueue(new TextEncoder().encode(part))
                  await Bun.sleep(60)
                }
                controller.close()
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          )
        return new Response("", { status: 404 })
      },
      websocket: { message: (socket, message) => void socket.send(`echo ${String(message)}`) },
    })
    cleanup.push(() => inner.stop(true))
    const door = await openDoor({
      certificate: made.certificate,
      key: made.key,
      port: 0,
      setupPort: 0,
      hostname: "127.0.0.1",
      target: { port: inner.port ?? 0 },
      setup: () => new Response("the certificate page"),
    })
    cleanup.push(() => door.close())
    const get = (route: string, init: RequestInit = {}) =>
      fetch(`https://127.0.0.1:${door.port}${route}`, { ...init, tls: { ca: made.authority } } as RequestInit)
    return { door, made, get, issue }
  }

  /** The certificate a new connection is shown. */
  const shown = (port: number, ca: string) =>
    new Promise<string>((resolve, reject) => {
      const socket = tls.connect({ host: "127.0.0.1", port, ca }, () => {
        resolve(socket.getPeerCertificate().fingerprint256)
        socket.end()
      })
      socket.on("error", reject)
    })

  test("a device that trusts the authority gets through, and one that does not is refused", async () => {
    const { door, get } = await start()
    const answer = await get("/hello")
    expect(await answer.text()).toBe(`hello 127.0.0.1:${door.port}`)
    expect(fetch(`https://127.0.0.1:${door.port}/hello`)).rejects.toThrow()
    // What is sent to the door without TLS reaches nothing.
    expect(fetch(`http://127.0.0.1:${door.port}/hello`)).rejects.toThrow()
  })

  test("large answers, uploads and streams pass through whole and in order", async () => {
    const { get } = await start()
    expect((await (await get("/big")).text()).length).toBe(3_000_000)
    const sent = "y".repeat(1_500_000)
    expect(await (await get("/echo", { method: "POST", body: sent })).text()).toBe(sent)
    const reader = (await get("/stream")).body!.getReader()
    const first = await reader.read()
    expect(new TextDecoder().decode(first.value)).toStartWith("one\n")
    const rest: string[] = []
    for (let part = await reader.read(); !part.done; part = await reader.read())
      rest.push(new TextDecoder().decode(part.value))
    expect(rest.join("")).toEndWith("three\n")
  })

  test("a terminal-style connection (WebSocket) works through the door", async () => {
    const { door, made } = await start()
    const socket = new WebSocket(`wss://127.0.0.1:${door.port}/ws`, { tls: { ca: made.authority } } as never)
    const reply = await new Promise<string>((resolve, reject) => {
      socket.onopen = () => socket.send("ping")
      socket.onmessage = (event) => resolve(String(event.data))
      socket.onerror = () => reject(new Error("the connection failed"))
    })
    socket.close()
    expect(reply).toBe("echo ping")
  })

  test("a new certificate is shown to connections made after it is put in", async () => {
    const { door, made, issue, get } = await start()
    const before = await shown(door.port, made.authority)
    const next = await issue(["127.0.0.1", "192.168.7.7"])
    expect(next.authority).toBe(made.authority)
    door.replace(next.certificate, next.key)
    expect(await shown(door.port, made.authority)).not.toBe(before)
    expect((await get("/hello")).status).toBe(200)
  })

  test("the certificate page is plain, and closing the door closes both", async () => {
    const { door, get } = await start()
    expect(await (await fetch(`http://127.0.0.1:${door.setupPort}/`)).text()).toBe("the certificate page")
    await door.close()
    expect(get("/hello")).rejects.toThrow()
    expect(fetch(`http://127.0.0.1:${door.setupPort}/`)).rejects.toThrow()
  })
})
