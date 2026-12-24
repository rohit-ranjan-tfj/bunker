import { expect, test } from "bun:test"
import { createMarkdownParser } from "./marked-parser"

const parser = createMarkdownParser((code, language) => `<pre data-language="${language}">${code}</pre>`)

test("renders links with application attributes", async () => {
  expect(await parser.parse("[OpenCode](https://opencode.ai)")).toBe(
    '<p><a href="https://opencode.ai" class="external-link" target="_blank" rel="noopener noreferrer">OpenCode</a></p>\n',
  )
})

test("renders inline and block math", async () => {
  expect(await parser.parse("\\(x^2\\)")).toContain('<span class="katex">')
  expect(await parser.parse("$$\nx^2\n$$\n")).toContain('<span class="katex-display">')
})

test("renders maths between dollar signs, and leaves prices alone", async () => {
  expect(await parser.parse("The area is $\\pi r^2$ here.")).toContain('<span class="katex">')
  expect(await parser.parse("$$E = mc^2$$")).toContain('<span class="katex-display">')
  expect(await parser.parse("$$\nx = \\frac{1}{2}\n$$")).toContain('<span class="katex-display">')
  expect(await parser.parse("\\[\na^2 + b^2 = c^2\n\\]")).toContain('<span class="katex-display">')
  for (const prose of ["It costs $5 and $10 more.", "From $5-$10 a month.", "Set $HOME and $PATH first.", "Only $20."])
    expect(await parser.parse(prose)).not.toContain("katex")
  expect(await parser.parse("Use `$x$` in code.")).not.toContain("katex")
})

test("uses the configured code highlighter", async () => {
  expect(await parser.parse("```ts\nconst value = 1\n```\n")).toBe('<pre data-language="ts">const value = 1</pre>\n')
})
