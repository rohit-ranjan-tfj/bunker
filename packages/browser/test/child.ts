// Run by lifecycle.test.ts as a separate process: opens a browser on the given profile folder and then either
// exits without closing it or waits to be killed. The test checks that no Chromium outlives this process.

import { createBrowser } from "../src/browser"

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: () =>
    new Response("<!doctype html><title>Child</title><h1>Hello</h1>", { headers: { "content-type": "text/html" } }),
})
const browser = createBrowser({
  policy: { mode: "open", allow: [`127.0.0.1:${server.port}`], block: [] },
  approve: async () => true,
  offline: () => false,
  userDataDir: process.argv[2],
})
const session = await browser.open()
const result = await session.goto(`http://127.0.0.1:${server.port}/`)
console.log(result.ok ? `ready ${session.title()}` : `failed ${result.message}`)
if (process.argv[3] === "exit") process.exit(0)
// The server keeps this process alive until the test kills it.
