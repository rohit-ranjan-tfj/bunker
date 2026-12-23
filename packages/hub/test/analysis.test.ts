import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import os, { tmpdir } from "node:os"
import path from "node:path"
import { clip, createAnalysis } from "../src/analysis"
import { createDb } from "../src/db"
import { resolveHome } from "../src/home"
import { createRouter, HttpError } from "../src/router"
import { createSandbox } from "../src/sandbox"

// These run real Python inside the real sandbox, so they need Bunker's analysis environment and a Mac.
const python = path.join(os.homedir(), "Bunker", "tools", "analysis", "bin", "python")
const can = process.platform === "darwin" && existsSync(python)

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const stop of cleanup.splice(0).toReversed()) await stop()
})

const sales = [
  "date;region;amount;paid",
  "2026-01-03;North;120.5;yes",
  "2026-01-17;South;80;no",
  "2026-02-02;North;200;yes",
  "2026-02-20;South;;yes",
  "2026-03-08;North;99.5;no",
].join("\n")

async function start() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "bunker-hub-analysis-")))
  const home = resolveHome(path.join(root, "Bunker"))
  const db = createDb(home.db)
  const router = createRouter("/api/bunker")
  const data = path.join(root, "data")
  const other = path.join(root, "other")
  await mkdir(data)
  await mkdir(other)
  await writeFile(path.join(data, "sales.csv"), sales)
  await writeFile(path.join(other, "secret.txt"), "not for the code")
  const sandbox = createSandbox({ home, db, router, web: () => "search" })
  const analysis = createAnalysis({
    home,
    router,
    inside: async (target) => {
      const resolved = await realpath(path.resolve(target)).catch(() => undefined)
      if (!resolved) throw new HttpError(404, "That folder does not exist.", "not_found")
      return resolved
    },
    roots: async () => [data],
    strict: sandbox.strict,
    python,
  })
  cleanup.push(
    () => db.close(),
    () => rm(root, { recursive: true, force: true }),
  )
  return { root, data, other, analysis }
}

test("long output keeps its start and end", () => {
  const clipped = clip(`${"a".repeat(500)}${"b".repeat(500)}`, 100)
  expect(clipped.startsWith("a".repeat(60))).toBe(true)
  expect(clipped.endsWith("b".repeat(40))).toBe(true)
  expect(clipped).toContain("900 characters left out")
  expect(clip("short", 100)).toBe("short")
})

describe.skipIf(!can)("looking at a table", () => {
  test("says what is in it and how to read it, separator included", async () => {
    const hub = await start()
    const seen = await hub.analysis.look({ path: path.join(hub.data, "sales.csv") })
    expect(seen.ok).toBe(true)
    expect(seen.text).toContain("File: sales.csv")
    expect(seen.text).toContain("Rows: 5   Columns: 4")
    expect(seen.text).toContain("'amount' | number | 1 | 4 | min 80 · mean 125 · max 200")
    expect(seen.text).toContain("'date' | date stored as text | 0 | 5")
    expect(seen.text).toContain("'region' | text | 0 | 2 | 'North' in 3 rows, 'South' in 2 rows")
    expect(seen.text).toContain("Read it with: df = pd.read_csv('sales.csv', sep=';', parse_dates=['date'])")
  }, 60_000)

  test("refuses what is not a table, and folders the user has not opened", async () => {
    const hub = await start()
    await writeFile(path.join(hub.data, "notes.md"), "# hi")
    expect(hub.analysis.look({ path: path.join(hub.data, "notes.md") })).rejects.toThrow("not a table file")
    await writeFile(path.join(hub.other, "t.csv"), "a,b\n1,2")
    expect(hub.analysis.look({ path: path.join(hub.other, "t.csv") })).rejects.toThrow("opened in Work or Code")
    expect(hub.analysis.run({ folder: hub.other, code: "print(1)" })).rejects.toThrow("opened in Work or Code")
  })
})

describe.skipIf(!can)("running code", () => {
  test("prints, shows the last value, saves charts and kept files into the analysis folder", async () => {
    const hub = await start()
    const result = await hub.analysis.run({
      folder: hub.data,
      code: [
        "df = pd.read_csv('sales.csv', sep=';')",
        "by = df.groupby('region')['amount'].sum()",
        "print('rows', len(df))",
        "by.plot(kind='bar', title='Sales by region')",
        "df.dropna().to_csv('clean.csv', index=False)",
        "by.to_dict()",
      ].join("\n"),
    })
    expect(result.error).toBeUndefined()
    expect(result.ok).toBe(true)
    expect(result.output).toBe("rows 5\n{'North': 420.0, 'South': 80.0}")
    expect(result.files.map((file) => file.name)).toEqual(["clean.csv", "sales-by-region.png"])
    expect(result.files.every((file) => file.path.startsWith(path.join(hub.data, "analysis")))).toBe(true)
    expect(await readFile(path.join(hub.data, "analysis", "clean.csv"), "utf8")).toContain("2026-01-03,North,120.5,yes")
    const png = await readFile(path.join(hub.data, "analysis", "sales-by-region.png"))
    expect(png.subarray(1, 4).toString()).toBe("PNG")
    // The agent's view of the same run, through the tool.
    const said = String(
      await hub.analysis.tools[1].run({ folder: hub.data, code: "print(pd.read_csv('sales.csv', sep=';').shape)" }),
    )
    expect(said).toBe("(5, 4)")
  }, 90_000)

  test("cannot change the data, read elsewhere, or reach any network", async () => {
    const hub = await start()
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("reached") })
    cleanup.push(() => server.stop(true))
    const attempt = (code: string) => hub.analysis.run({ folder: hub.data, code })

    const overwrite = await attempt("open('sales.csv', 'w').write('gone')")
    expect(overwrite.ok).toBe(false)
    expect(overwrite.error).toContain("PermissionError")
    expect(overwrite.error).toContain("Hint: files can only be saved into OUT")
    expect(await readFile(path.join(hub.data, "sales.csv"), "utf8")).toBe(sales)

    const beside = await attempt("open('new.txt', 'w').write('x')")
    expect(beside.ok).toBe(false)
    expect(existsSync(path.join(hub.data, "new.txt"))).toBe(false)

    const elsewhere = await attempt(`print(open(${JSON.stringify(path.join(hub.other, "secret.txt"))}).read())`)
    expect(elsewhere.ok).toBe(false)
    expect(elsewhere.output).not.toContain("not for the code")

    const mine = await attempt(`import os\nprint(sorted(os.listdir(${JSON.stringify(os.homedir())}))[:3])`)
    expect(mine.ok).toBe(false)

    const net = await attempt(
      `import urllib.request\nprint(urllib.request.urlopen('http://127.0.0.1:${server.port}/', timeout=3).read())`,
    )
    expect(net.ok).toBe(false)
    expect(net.output).not.toContain("reached")
    // Nothing was saved, so no empty folder was left behind.
    expect(existsSync(path.join(hub.data, "analysis"))).toBe(false)
  }, 90_000)

  test("mistakes come back short, with the line and a hint", async () => {
    const hub = await start()
    const wrong = await hub.analysis.run({
      folder: hub.data,
      code: "df = pd.read_csv('sales.csv', sep=';')\nprint(df['revenue'].sum())",
    })
    expect(wrong.ok).toBe(false)
    expect(wrong.error).toContain('File "analysis.py", line 2')
    expect(wrong.error).toContain("KeyError: 'revenue'")
    expect(wrong.error).toContain("Hint: check the exact column names")
    expect(wrong.error).not.toContain("site-packages")
    const missing = await hub.analysis.run({ folder: hub.data, code: "pd.read_csv('sale.csv')" })
    expect(missing.error).toContain("Hint: the files in this folder are: sales.csv")
    const syntax = await hub.analysis.run({ folder: hub.data, code: "print('a'" })
    expect(syntax.error).toContain("SyntaxError")
    const tool = await hub.analysis.tools[1].run({ folder: hub.data, code: "1/0" })
    expect(tool).toMatchObject({ failed: true })
  }, 90_000)

  test("code that never ends is stopped", async () => {
    const hub = await start()
    const stuck = await hub.analysis.run({ folder: hub.data, code: "while True:\n    pass", seconds: 2 })
    expect(stuck.ok).toBe(false)
    expect(stuck.error).toContain("stopped after 2 seconds")
  }, 30_000)

  test("an Excel file made by one run can be looked at in the next", async () => {
    const hub = await start()
    const made = await hub.analysis.run({
      folder: hub.data,
      code: "pd.read_csv('sales.csv', sep=';').to_excel('book.xlsx', sheet_name='Q1', index=False)",
    })
    expect(made.files.map((file) => file.name)).toEqual(["book.xlsx"])
    const seen = await hub.analysis.look({ path: path.join(hub.data, "analysis", "book.xlsx") })
    expect(seen.text).toContain("Sheets: 'Q1'")
    expect(seen.text).toContain("Read it with: df = pd.read_excel('book.xlsx', sheet_name='Q1', parse_dates=['date'])")
  }, 90_000)
})
