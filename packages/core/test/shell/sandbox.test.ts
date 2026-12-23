import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { ShellSandbox } from "../../src/shell/sandbox"

const cleanup: string[] = []
afterEach(async () => {
  for (const folder of cleanup.splice(0)) await rm(folder, { recursive: true, force: true })
})

// A place outside the temporary folders, which every confined command may write to.
async function place() {
  const root = await realpath(await mkdtemp(path.join(import.meta.dir, ".sandbox-test-")))
  cleanup.push(root)
  const folder = path.join(root, "project")
  const secret = path.join(root, "state")
  const elsewhere = path.join(root, "elsewhere")
  await Promise.all([folder, secret, elsewhere].map((item) => mkdir(item, { recursive: true })))
  await writeFile(path.join(secret, "key"), "s3cret")
  await writeFile(path.join(elsewhere, "note.txt"), "hello")
  return { root, folder, secret, elsewhere }
}

const policy = (input: Partial<ShellSandbox.Policy> = {}): ShellSandbox.Policy => ({
  confine: true,
  network: "all",
  write: [],
  hidden: [],
  env: ShellSandbox.SERVER_ONLY,
  ...input,
})

async function run(command: string, options: { roots: string[]; policy: ShellSandbox.Policy; cwd: string }) {
  const wrapped = ShellSandbox.wrap({
    shell: "/bin/sh",
    args: ["-c", command],
    env: { PATH: "/usr/bin:/bin", OPENCODE_PASSWORD: "hunter2", XDG_CONFIG_HOME: "/x", KEEP: "yes" },
    roots: options.roots,
    policy: options.policy,
  })
  const child = Bun.spawn([wrapped.program, ...wrapped.args], {
    cwd: options.cwd,
    env: Object.fromEntries(Object.entries(wrapped.env).filter((entry): entry is [string, string] => !!entry[1])),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { out: out.trim(), err: err.trim(), code }
}

describe("without a policy", () => {
  test("a command runs as it always did", () => {
    const wrapped = ShellSandbox.wrap({
      shell: "/bin/zsh",
      args: ["-c", "ls"],
      env: { OPENCODE_PASSWORD: "x" },
      roots: ["/tmp"],
      policy: ShellSandbox.load(""),
    })
    expect(wrapped).toEqual({ program: "/bin/zsh", args: ["-c", "ls"], env: { OPENCODE_PASSWORD: "x" } })
  })
})

describe("the policy file", () => {
  test("is read each time, and a broken one is the strictest policy", async () => {
    const { root } = await place()
    const file = path.join(root, "state", "sandbox.json")
    await writeFile(
      file,
      JSON.stringify({ confine: false, network: "all", write: ["/a"], hidden: ["/b"], env: ["MY_KEY"] }),
    )
    const loaded = ShellSandbox.load(file)
    expect(loaded).toMatchObject({ confine: false, network: "all", write: ["/a"] })
    // The folder the policy lives in is always hidden, and the server's own variables are always removed.
    expect(loaded?.hidden).toEqual([path.join(root, "state"), "/b"])
    expect(loaded?.env).toContain("OPENCODE_PASSWORD")
    expect(loaded?.env).toContain("MY_KEY")
    await writeFile(file, "{ not json")
    expect(ShellSandbox.load(file)).toMatchObject({
      confine: true,
      network: "local",
      hidden: [path.join(root, "state")],
    })
    expect(ShellSandbox.load(path.join(root, "missing.json"))).toMatchObject({ confine: true, network: "local" })
  })

  test("with confinement off the environment is still cleaned", () => {
    const wrapped = ShellSandbox.wrap({
      shell: "/bin/sh",
      args: ["-c", "true"],
      env: { OPENCODE_PASSWORD: "x", KEEP: "y" },
      roots: [],
      policy: policy({ confine: false }),
    })
    expect(wrapped).toEqual({ program: "/bin/sh", args: ["-c", "true"], env: { KEEP: "y" } })
  })
})

describe.skipIf(process.platform !== "darwin")("a confined command", () => {
  test("writes in its folder and in temporary folders, and nowhere else", async () => {
    const at = await place()
    const options = { roots: [at.folder], policy: policy(), cwd: at.folder }
    expect((await run("echo made > inside.txt && cat inside.txt", options)).out).toBe("made")
    expect((await run('f="$(mktemp)" && echo ok > "$f" && cat "$f" && rm "$f"', options)).out).toBe("ok")
    const outside = await run(`echo no > ${JSON.stringify(path.join(at.elsewhere, "new.txt"))}`, options)
    expect(outside.code).not.toBe(0)
    expect(outside.err).toContain("Operation not permitted")
    const overwrite = await run(`echo changed >> ${JSON.stringify(path.join(at.elsewhere, "note.txt"))}`, options)
    expect(overwrite.code).not.toBe(0)
    expect(await readFile(path.join(at.elsewhere, "note.txt"), "utf8")).toBe("hello")
    // Reading elsewhere is still allowed.
    expect((await run(`cat ${JSON.stringify(path.join(at.elsewhere, "note.txt"))}`, options)).out).toBe("hello")
    expect((await run("echo hi > /dev/null && echo fine", options)).out).toBe("fine")
  })

  test("extra folders from the policy are writable", async () => {
    const at = await place()
    const options = { roots: [at.folder], policy: policy({ write: [at.elsewhere] }), cwd: at.folder }
    expect((await run(`echo cache > ${JSON.stringify(path.join(at.elsewhere, "c"))} && echo ok`, options)).out).toBe(
      "ok",
    )
  })

  test("hidden folders cannot be read or written, even inside the folder it works in", async () => {
    const at = await place()
    const options = { roots: [at.root], policy: policy({ hidden: [at.secret] }), cwd: at.root }
    const read = await run("cat state/key", options)
    expect(read.out).toBe("")
    expect(read.err).toContain("Operation not permitted")
    expect((await run("echo x > state/key", options)).code).not.toBe(0)
    expect((await run("ls state", options)).code).not.toBe(0)
    expect(await readFile(path.join(at.secret, "key"), "utf8")).toBe("s3cret")
    expect((await run("echo fine > elsewhere/ok.txt && cat elsewhere/ok.txt", options)).out).toBe("fine")
  })

  test("the server's own variables never reach the command", async () => {
    const at = await place()
    const seen = await run('echo "[$OPENCODE_PASSWORD][$XDG_CONFIG_HOME][$KEEP]"', {
      roots: [at.folder],
      policy: policy(),
      cwd: at.folder,
    })
    expect(seen.out).toBe("[][][yes]")
  })

  test("with the network limited to this Mac, other addresses are refused at once", async () => {
    const at = await place()
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("local ok") })
    const options = { roots: [at.folder], policy: policy({ network: "local" }), cwd: at.folder }
    const local = await run(`/usr/bin/curl -s -m 5 http://127.0.0.1:${server.port}/`, options)
    server.stop(true)
    expect(local.out).toBe("local ok")
    // 192.0.2.1 is a documentation address that answers nobody; the sandbox refuses before any packet leaves.
    const began = Date.now()
    const remote = await run("/usr/bin/nc -z -G 3 192.0.2.1 80", options)
    expect(remote.code).not.toBe(0)
    expect(Date.now() - began).toBeLessThan(2000)
  })
})
