import { afterAll, describe, expect, test } from "bun:test"
import { createHub, HubError } from "../src/hf"
import { bytes, fakeHub, sha256 } from "./fixture/hub"

const weights = bytes(7, 4096)
const server = fakeHub([
  {
    id: "mlx-community/Tiny-MLX-4bit",
    tags: ["mlx", "safetensors"],
    library: "mlx",
    pipeline: "text-generation",
    license: "apache-2.0",
    downloads: 300,
    likes: 9,
    sha: "32f3e8ecf65426fc3306969496342d504bfa13f3",
    files: [
      { path: "config.json", bytes: bytes(1, 120) },
      { path: "model.safetensors", bytes: weights, lfs: true },
    ],
  },
  { id: "acme/Tiny-GGUF", tags: ["gguf"], gated: "manual", downloads: 900, likes: 2, files: [] },
  { id: "acme/Other", downloads: 100, likes: 50, files: [] },
])
const hub = createHub({ endpoint: server.endpoint })

afterAll(() => server.stop())

describe("search", () => {
  test("maps hub records to summaries, most downloaded first", async () => {
    const found = await hub.search({ query: "tiny" })
    expect(found.map((repo) => repo.id)).toEqual(["acme/Tiny-GGUF", "mlx-community/Tiny-MLX-4bit"])
    expect(found[1]).toEqual({
      id: "mlx-community/Tiny-MLX-4bit",
      author: "mlx-community",
      downloads: 300,
      likes: 9,
      lastModified: "2026-03-02T15:00:30.000Z",
      tags: ["mlx", "safetensors", "license:apache-2.0"],
      pipeline: "text-generation",
      library: "mlx",
      gated: false,
    })
  })

  test("a gated repository reports its approval mode, which becomes a flag", async () => {
    const found = await hub.search({ query: "gguf" })
    expect(found).toHaveLength(1)
    expect(found[0].gated).toBe(true)
    expect(found[0].pipeline).toBeUndefined()
  })

  test("sends the query, limit, sort, author and filter", async () => {
    const found = await hub.search({ query: "tiny", limit: 5, author: "mlx-community", filter: "mlx", sort: "likes" })
    expect(found.map((repo) => repo.id)).toEqual(["mlx-community/Tiny-MLX-4bit"])
    const params = server.api.at(-1)?.url.searchParams
    expect(params?.get("search")).toBe("tiny")
    expect(params?.get("limit")).toBe("5")
    expect(params?.get("sort")).toBe("likes")
    expect(params?.get("direction")).toBe("-1")
    expect(params?.get("author")).toBe("mlx-community")
    expect(params?.get("filter")).toBe("mlx")
  })

  test("defaults to 20 results sorted by downloads", async () => {
    await hub.search({ query: "" })
    const params = server.api.at(-1)?.url.searchParams
    expect(params?.get("limit")).toBe("20")
    expect(params?.get("sort")).toBe("downloads")
    expect(params?.has("author")).toBe(false)
  })
})

describe("info", () => {
  test("lists files with their real size and hash", async () => {
    const info = await hub.info("mlx-community/Tiny-MLX-4bit")
    expect(info.id).toBe("mlx-community/Tiny-MLX-4bit")
    expect(info.author).toBe("mlx-community")
    expect(info.license).toBe("apache-2.0")
    expect(info.sha).toBe("32f3e8ecf65426fc3306969496342d504bfa13f3")
    expect(info.library).toBe("mlx")
    expect(info.files).toEqual([
      { path: ".gitattributes", size: 1570, sha256: undefined },
      { path: "config.json", size: 120, sha256: undefined },
      { path: "model.safetensors", size: 4096, sha256: sha256(weights) },
    ])
    expect(server.api.at(-1)?.url.searchParams.get("blobs")).toBe("true")
  })

  test("asks for a specific revision when one is given", async () => {
    await hub.info("mlx-community/Tiny-MLX-4bit", "32f3e8ecf65426fc3306969496342d504bfa13f3")
    expect(server.api.at(-1)?.url.pathname).toBe(
      "/api/models/mlx-community/Tiny-MLX-4bit/revision/32f3e8ecf65426fc3306969496342d504bfa13f3",
    )
  })

  test("the size on the LFS record wins over the pointer size", async () => {
    const pointer = createHub({
      endpoint: "http://hub.invalid",
      fetch: Object.assign(
        async () =>
          Response.json({
            id: "acme/pointer",
            siblings: [{ rfilename: "a.gguf", size: 135, lfs: { sha256: "ab", size: 5_000_000_000 } }, { size: 1 }],
          }),
        { preconnect: fetch.preconnect },
      ),
    })
    expect((await pointer.info("acme/pointer")).files).toEqual([{ path: "a.gguf", size: 5_000_000_000, sha256: "ab" }])
  })
})

describe("errors", () => {
  test("an unknown repository is refused the way the hub refuses it", async () => {
    const error = await hub.info("acme/missing").catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(HubError)
    expect(error).toMatchObject({ status: 401 })
    expect((error as HubError).message).toContain("login or licence acceptance, or it does not exist")
  })

  test("a missing revision is a 404", async () => {
    const error = await hub.info("acme/Other", "nope").catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(HubError)
    expect(error).toMatchObject({ status: 404, message: "acme/Other at revision nope was not found on Hugging Face" })
  })

  test("server errors keep their status", async () => {
    const broken = createHub({
      endpoint: "http://hub.invalid",
      fetch: Object.assign(async () => new Response("oops", { status: 503 }), { preconnect: fetch.preconnect }),
    })
    const error = await broken.search({ query: "x" }).catch((cause: unknown) => cause)
    expect(error).toMatchObject({ status: 503, message: "Hugging Face answered HTTP 503 for the model search" })
  })

  test("an unreachable hub is a HubError with status 0", async () => {
    const offline = createHub({
      endpoint: "http://hub.invalid",
      fetch: Object.assign(
        async (): Promise<Response> => {
          throw new Error("no route to host")
        },
        { preconnect: fetch.preconnect },
      ),
    })
    const error = await offline.info("acme/Other").catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(HubError)
    expect(error).toMatchObject({ status: 0, message: "Could not reach Hugging Face: no route to host" })
  })
})

describe("url and token", () => {
  test("builds the resolve URL, defaulting to main", () => {
    expect(hub.url("acme/Tiny-GGUF", "Q4_K_M/model 1.gguf")).toBe(
      `${server.endpoint}/acme/Tiny-GGUF/resolve/main/Q4_K_M/model%201.gguf`,
    )
    expect(hub.url("acme/Tiny-GGUF", "a.gguf", "refs/pr/1")).toBe(
      `${server.endpoint}/acme/Tiny-GGUF/resolve/refs%2Fpr%2F1/a.gguf`,
    )
    expect(createHub().url("acme/x", "a.gguf")).toBe("https://huggingface.co/acme/x/resolve/main/a.gguf")
  })

  test("a token is sent as a bearer header", async () => {
    await createHub({ endpoint: server.endpoint, token: "hf_test" }).info("acme/Other")
    expect(server.api.at(-1)?.authorization).toBe("Bearer hf_test")
    await hub.info("acme/Other")
    expect(server.api.at(-1)?.authorization).toBeNull()
  })
})
