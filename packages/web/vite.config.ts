import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import tailwindcss from "@tailwindcss/vite"
import { defineConfig } from "vite"
import solidPlugin from "vite-plugin-solid"

// The API server a dev session talks to. In a build the app is served by that server and uses its own origin.
const server = process.env.BUNKER_SERVER ?? "http://127.0.0.1:4096"

export default defineConfig({
  plugins: [
    {
      // The server's content security policy allows exactly one inline script, found by this id and hashed.
      name: "bunker:theme-preload",
      transformIndexHtml: (html) =>
        html.replace(
          '<script id="oc-theme-preload-script" src="/theme-preload.js"></script>',
          `<script id="oc-theme-preload-script">${readFileSync(fileURLToPath(new URL("./public/theme-preload.js", import.meta.url)), "utf8")}</script>`,
        ),
    },
    tailwindcss(),
    solidPlugin(),
  ],
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  worker: { format: "es" },
  server: {
    // Loopback only: this app is private to the machine it runs on.
    host: "127.0.0.1",
    port: 4444,
    strictPort: true,
    proxy: {
      "/api": { target: server, ws: true },
      "/auth": { target: server },
    },
  },
  build: {
    target: "esnext",
    sourcemap: false,
    chunkSizeWarningLimit: 4000,
  },
})
