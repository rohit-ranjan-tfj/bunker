import { describe, expect, test } from "bun:test"
import type { Message, Part } from "@bunker/compat/v1"
import { formatFound } from "@bunker/hub/found"
import {
  fencedBlocks,
  findArtifacts,
  formulas,
  kindOf,
  madePicture,
  outsideFiles,
  parseTable,
  readPictures,
  researchReport,
  savedPictures,
} from "./artifacts"

const page = `<!doctype html>
<html><head><title>Tip calculator</title></head>
<body><h1>Tips</h1><script>document.body.append("ready")</script></body></html>`

function conversation(text: string, tools: Part[] = []) {
  const messages = [
    { id: "u1", role: "user" },
    { id: "a1", role: "assistant" },
  ] as unknown as Message[]
  const parts = {
    a1: [{ id: "a1:text:0", type: "text", text, messageID: "a1", sessionID: "s" } as unknown as Part, ...tools],
  }
  return { messages, parts }
}

const tool = (name: string, input: Record<string, unknown>, output = "") =>
  ({
    id: `t-${name}-${output.length}`,
    type: "tool",
    tool: name,
    state: { status: "completed", input, output },
  }) as unknown as Part

describe("fenced blocks", () => {
  test("closed and open blocks, with their languages", () => {
    const blocks = fencedBlocks("Here:\n```html\n<p>a</p>\n```\nand\n~~~mermaid\ngraph TD\n~~~\n```svg\n<svg>")
    expect(blocks.map((block) => [block.lang, block.open])).toEqual([
      ["html", false],
      ["mermaid", false],
      ["svg", true],
    ])
    expect(blocks[0].code).toBe("<p>a</p>")
  })

  test("a longer fence holds shorter ones", () => {
    const blocks = fencedBlocks("````markdown\n```js\nx\n```\n````")
    expect(blocks).toHaveLength(1)
    expect(blocks[0].code).toContain("```js")
  })
})

describe("what counts", () => {
  test("pages, drawings, diagrams, formulas and documents", () => {
    expect(kindOf("html", page)).toBe("page")
    expect(kindOf("", page)).toBe("page")
    expect(kindOf("html", "<b>bold</b>")).toBeUndefined()
    expect(kindOf("html", '<svg viewBox="0 0 1 1"></svg>')).toBe("drawing")
    expect(kindOf("xml", '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"></svg>')).toBe("drawing")
    expect(kindOf("xml", "<note><to>x</to></note>")).toBeUndefined()
    expect(kindOf("mermaid", "graph TD\n A-->B")).toBe("diagram")
    expect(kindOf("latex", "E = mc^2")).toBe("formula")
    expect(kindOf("chart", '{"type":"bar","labels":["A"],"values":[1]}')).toBe("chart")
    expect(kindOf("chart", "{}")).toBeUndefined()
    expect(
      researchReport(
        "Research finished: 5 pages were read.\n\nReport: /Users/me/Bunker data/files/research/2026-12-24-heat pumps.md\n\nThe answer.",
      ),
    ).toBe("/Users/me/Bunker data/files/research/2026-12-24-heat pumps.md")
    expect(researchReport("The research did not finish: it was stopped.")).toBeUndefined()
    expect(
      savedPictures(
        "Done.\nSaved for the user:\n- /Users/me/My Files/analysis/sales by month.png (48 KB)\n- /Users/me/My Files/analysis/clean.csv (2,113 bytes)",
      ),
    ).toEqual(["/Users/me/My Files/analysis/sales by month.png"])
    expect(kindOf("markdown", "# Short")).toBeUndefined()
    expect(kindOf("markdown", `# Plan\n\n${"A line of the plan. ".repeat(20)}`)).toBe("document")
    expect(kindOf("python", "print(1)")).toBeUndefined()
    expect(kindOf("", "just text")).toBeUndefined()
  })
})

describe("finding them in a conversation", () => {
  test("blocks in a reply, titled from what they hold", () => {
    const { messages, parts } = conversation(
      `Here you go:\n\`\`\`html\n${page}\n\`\`\`\nAnd a chart:\n\`\`\`mermaid\nsequenceDiagram\n A->>B: hi\n\`\`\`\n\`\`\`mermaid\npie\n "a": 1\n\`\`\``,
    )
    const found = findArtifacts(messages, parts, "/work")
    expect(found.map((item) => [item.kind, item.title, item.extension])).toEqual([
      ["page", "Tip calculator", "html"],
      ["diagram", "Sequence diagram", "mmd"],
      ["diagram", "Pie chart", "mmd"],
    ])
    expect(found[0].id).toBe("a1:text:0:0")
    expect(found[0].source).toContain("<h1>Tips</h1>")
  })

  test("untitled ones are numbered, and one still being written says so", () => {
    const { messages, parts } = conversation("```svg\n<svg></svg>\n```\n```svg\n<svg><circle/>")
    const found = findArtifacts(messages, parts, "/work")
    expect(found.map((item) => [item.title, item.open])).toEqual([
      ["Drawing", false],
      ["Drawing 2", true],
    ])
  })

  test("files the agent wrote, once each, and pictures it made", () => {
    const { messages, parts } = conversation("Done.", [
      tool("write", { filePath: "site/index.html", content: "<html></html>" }),
      tool("write", { filePath: "/work/notes.txt", content: "x" }),
      tool("edit", { filePath: "site/index.html" }, "ok"),
      tool(
        "bunker_image_generate",
        { prompt: "a red fox in snow" },
        "Made the picture: 768 by 768, 44 seconds. It is saved as /Users/me/Bunker/files/images/2026/fox.png and shown in the Images pane.",
      ),
    ])
    const found = findArtifacts(messages, parts, "/work")
    expect(found.map((item) => [item.kind, item.title, item.file])).toEqual([
      ["page", "index.html", "/work/site/index.html"],
      ["picture", "a red fox in snow", "/Users/me/Bunker/files/images/2026/fox.png"],
    ])
  })

  test("pictures found on the web, and a made picture in a folder with a space in its name", () => {
    const { messages, parts } = conversation("Here they are.", [
      tool(
        "bunker_image_search",
        { query: "red panda" },
        formatFound("red panda", [
          {
            title: "Red Panda",
            credit: "Ann, CC0",
            file: "/Users/me/My Bunker/data/files/found/abc.jpg",
            width: 960,
            height: 640,
            source: "https://commons.wikimedia.org/wiki/File:Red_Panda.jpg",
          },
          {
            title: "Two cubs",
            file: "/Users/me/My Bunker/data/files/found/def.png",
            width: 960,
            height: 640,
            source: "https://commons.wikimedia.org/wiki/File:Two_cubs.png",
          },
        ]),
      ),
      tool("bunker_image_search", { query: "nothing" }, "No pictures were found."),
    ])
    expect(findArtifacts(messages, parts, "/work").map((item) => [item.kind, item.title, item.extension])).toEqual([
      ["picture", "Red Panda", "jpg"],
      ["picture", "Two cubs", "png"],
    ])
    expect(
      madePicture(
        "Made the picture: 768 by 768, 44 seconds. It is saved as /Users/me/My Bunker/data/files/images/2026/fox.png. The user already sees it in the conversation, so do not repeat the file name.",
      ),
    ).toBe("/Users/me/My Bunker/data/files/images/2026/fox.png")
    expect(madePicture("The picture could not be made.")).toBeUndefined()
  })
})

describe("helpers", () => {
  test("files a page asks for from outside", () => {
    expect(
      outsideFiles(
        '<script src="https://cdn.example/x.js"></script><link href="//fonts.example/a.css"><img src="data:image/png;base64,AA"><a href="https://example.com">x</a>',
      ),
    ).toBe(2)
  })

  test("formulas are split into display blocks", () => {
    expect(formulas("\\documentclass{article}\\begin{document}\n$$a^2$$ text \\[b^2\\]\n\\end{document}")).toEqual([
      "a^2",
      "b^2",
    ])
    expect(formulas("\\begin{align}x &= 1 \\label{a}\\\\ y &= 2\\end{align}")[0]).toBe(
      "\\begin{aligned}x &= 1 \\\\ y &= 2\\end{aligned}",
    )
    expect(formulas("E = mc^2")).toEqual(["E = mc^2"])
  })
})

describe("tables", () => {
  test("a saved table is found in what the analysis tool reports", () => {
    const output = [
      "rows 5",
      "",
      "Saved for the user:",
      "- /Users/me/data/analysis/clean.csv (2 KB)",
      "- /Users/me/data/analysis/sales-by-region.png (41 KB)",
      "- /Users/me/data/analysis/book.xlsx (812 bytes)",
    ].join("\n")
    const found = findArtifacts(
      [{ id: "m1", role: "assistant" } as never],
      {
        m1: [
          {
            id: "p1",
            type: "tool",
            tool: "bunker_python",
            state: { status: "completed", input: { folder: "/Users/me/data", code: "…" }, output },
          } as never,
        ],
      },
      "/Users/me/data",
    )
    expect(found.map((item) => [item.kind, item.title])).toEqual([
      ["table", "clean.csv"],
      ["picture", "sales-by-region.png"],
    ])
    expect(found[0].file).toBe("/Users/me/data/analysis/clean.csv")
  })

  test("cells are split on the separator the file uses, and quotes are honoured", () => {
    const parsed = parseTable('name;note;amount\r\n"Lee; Ann";"said ""hi""\nand left";3,5\nBo;;7\n')
    expect(parsed.header).toEqual(["name", "note", "amount"])
    expect(parsed.rows).toEqual([
      ["Lee; Ann", 'said "hi"\nand left', "3,5"],
      ["Bo", "", "7"],
    ])
    expect(parsed.more).toBe(false)
    expect(parseTable("a,b\n1,2").rows).toEqual([["1", "2"]])
    expect(parseTable("a\tb\n1\t2").header).toEqual(["a", "b"])
    expect(parseTable("")).toEqual({ header: [], rows: [], more: false })
  })

  test("only the first rows are kept, and it says when there are more", () => {
    const text = ["n", ...Array.from({ length: 50 }, (_, index) => String(index))].join("\n")
    const parsed = parseTable(text, 10)
    expect(parsed.rows.length).toBe(10)
    expect(parsed.rows.at(-1)).toEqual(["9"])
    expect(parsed.more).toBe(true)
    expect(parseTable(text, 50).more).toBe(false)
  })
})

describe("pictures named in a block", () => {
  test("only picture files Bunker keeps are shown, and only web addresses become links", () => {
    const listed = readPictures(
      JSON.stringify([
        {
          file: "/data/files/found/a.jpg",
          title: " A jar ",
          source: "https://a-site.com/x",
          credit: "From a-site.com",
          seen: "A jar",
        },
        { file: "/data/files/found/b.PNG", source: "javascript:alert(1)" },
        { file: "/data/state/dev-password", title: "Not a picture" },
        { file: "relative/c.jpg", title: "Not a full path" },
        { file: "https://elsewhere.example/d.jpg", title: "Not on this Mac" },
        "words",
        null,
      ]),
    )
    expect(listed).toEqual([
      {
        file: "/data/files/found/a.jpg",
        title: "A jar",
        source: "https://a-site.com/x",
        credit: "From a-site.com",
        seen: "A jar",
      },
      { file: "/data/files/found/b.PNG", title: "Picture", source: undefined, credit: undefined, seen: undefined },
    ])
  })

  test("anything that is not a list of them gives none, and six is the most", () => {
    expect(readPictures("not json")).toEqual([])
    expect(readPictures('{"file":"/a.jpg"}')).toEqual([])
    const many = Array.from({ length: 9 }, (_, index) => ({ file: `/data/${index}.jpg` }))
    expect(readPictures(JSON.stringify(many))).toHaveLength(6)
  })
})
