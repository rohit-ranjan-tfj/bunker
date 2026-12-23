import { describe, expect, test } from "bun:test"
import { prepare, ON, OFF } from "../src/index"
import { SHORT, slim, slimSystem, slimTool, withoutForeignTools } from "../src/slim"
import { messagesOf, textOf, toolsOf, type Dict, type ToolDef } from "../src/types"
import request from "./fixtures/coding-request.json"

const body = request as unknown as Dict

describe("slimming a real coding request", () => {
  // The part sent again on every step: the system prompt and the tool definitions.
  const fixed = (value: Dict) => textOf(messagesOf(value)[0].content).length + JSON.stringify(toolsOf(value)).length

  test("the part repeated on every step is about half the size", () => {
    const before = fixed(body)
    const after = fixed(slim(withoutForeignTools(body)))
    expect(before).toBeGreaterThan(12000)
    expect(after).toBeLessThan(before * 0.55)
  })

  test("every tool the agent had is still there, under the same name, except the upstream-only ones", () => {
    const names = (value: Dict) => toolsOf(value).map((tool) => tool.function.name)
    expect(names(slim(withoutForeignTools(body)))).toEqual(names(body).filter((name) => !name.startsWith("opencode_")))
    expect(names(body)).toContain("opencode_worktree_remove")
  })

  test("required arguments and their types are unchanged", () => {
    const slimmed = toolsOf(slim(body))
    toolsOf(body).forEach((tool) => {
      const other = slimmed.find((item) => item.function.name === tool.function.name)
      expect(other?.function.parameters?.required).toEqual(tool.function.parameters?.required)
      const before = tool.function.parameters?.properties as Record<string, { type: string }>
      const after = other?.function.parameters?.properties as Record<string, { type: string }>
      Object.keys(after).forEach((name) => expect(after[name].type).toBe(before[name].type))
    })
  })

  test("the system prompt keeps the agent's rules and the folder, and loses the side notes", () => {
    const system = textOf(messagesOf(slim(body))[0].content)
    expect(system).toContain("Read a file before you change it")
    expect(system).toContain("Working directory: /Users/me/Bunker/files/code/sample-app")
    expect(system).not.toContain("available_references")
    expect(system).not.toContain("temporary directories")
  })

  test("the conversation itself is untouched", () => {
    const before = messagesOf(body).filter((message) => message.role !== "system")
    const after = messagesOf(slim(body)).filter((message) => message.role !== "system")
    expect(after).toEqual(before)
  })
})

describe("slimTool", () => {
  const shell = toolsOf(body).find((tool) => tool.function.name === "shell") as ToolDef

  test("uses the short description for a known tool", () => {
    expect(slimTool(shell).function.description).toBe(SHORT.shell)
  })

  test("drops the options small models misuse", () => {
    const properties = slimTool(shell).function.parameters?.properties as Dict
    expect(Object.keys(properties)).toEqual(["command", "workdir", "timeout"])
  })

  test("an unknown tool keeps its first sentence", () => {
    const tool: ToolDef = {
      type: "function",
      function: { name: "weather", description: "Gets the weather. It is slow. Use sparingly." },
    }
    expect(slimTool(tool).function.description).toBe("Gets the weather.")
  })

  test("a tool with no description or parameters passes through", () => {
    const tool: ToolDef = { type: "function", function: { name: "ping" } }
    expect(slimTool(tool)).toEqual(tool)
  })
})

describe("slimSystem", () => {
  test("leaves a prompt with no side notes alone", () => {
    expect(slimSystem("You are helpful.\n\nBe brief.")).toBe("You are helpful.\n\nBe brief.")
  })
})

describe("prepare", () => {
  test("small-model mode reports the saving", () => {
    const prepared = prepare(body, ON)
    expect(prepared.before - prepared.after).toBeGreaterThan(5000)
    expect(prepared.stopped).toBe(false)
  })

  test("with the mode off the request only loses the upstream-only tools", () => {
    const prepared = prepare(body, OFF)
    expect(toolsOf(prepared.body).length).toBe(toolsOf(body).length - 1)
    expect(messagesOf(prepared.body)).toEqual(messagesOf(body))
  })

  test("a request with no tools and no system prompt is passed on as it is", () => {
    const plain = { model: "m", messages: [{ role: "user", content: "hi" }] }
    expect(prepare(plain, ON).body).toEqual(plain)
  })
})
