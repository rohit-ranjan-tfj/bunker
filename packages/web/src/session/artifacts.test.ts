import { describe, expect, test } from "bun:test"
import type { Message, Part } from "@bunker/compat/v1"
import { fencedBlocks, findArtifacts, formulas, kindOf, outsideFiles } from "./artifacts"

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
