import { describe, expect, test } from "bun:test"
import { callStart, partialMarker, readJson, repairArguments, repairCall, textCalls } from "../src/repair"
import { toolsOf, type Dict, type ToolCall } from "../src/types"
import request from "./fixtures/coding-request.json"

const tools = toolsOf(request as unknown as Dict)
const call = (name: string, args: string): ToolCall => ({
  id: "c1",
  type: "function",
  function: { name, arguments: args },
})
const args = (repaired: { call: ToolCall }) => JSON.parse(repaired.call.function.arguments)

describe("readJson", () => {
  test("reads valid JSON as it is", () => {
    expect(readJson('{"a": [1, 2]}')).toEqual({ a: [1, 2] })
  })

  test("drops trailing commas but not commas inside strings", () => {
    expect(readJson('{"a": "x,}", "b": [1, 2,],}')).toEqual({ a: "x,}", b: [1, 2] })
  })

  test("removes a code fence", () => {
    expect(readJson('```json\n{"a": 1}\n```')).toEqual({ a: 1 })
  })

  test("closes brackets and a string left open", () => {
    expect(readJson('{"path": "a.py", "lines": [1, 2')).toEqual({ path: "a.py", lines: [1, 2] })
    expect(readJson('{"command": "ls -la')).toEqual({ command: "ls -la" })
  })

  test("gives up on text that is not JSON", () => {
    expect(readJson("run the tests please")).toBeUndefined()
  })
})

describe("repairArguments", () => {
  const edit = tools.find((tool) => tool.function.name === "edit")?.function.parameters
  const shell = tools.find((tool) => tool.function.name === "shell")?.function.parameters
  const read = tools.find((tool) => tool.function.name === "read")?.function.parameters

  test("correct arguments are not touched", () => {
    const given = { path: "a.py", oldString: "x", newString: "y" }
    expect(repairArguments(given, edit)).toEqual(given)
  })

  test("names from other tools are mapped to the real ones", () => {
    expect(repairArguments({ file_path: "a.py", old_str: "x", new_str: "y" }, edit)).toEqual({
      path: "a.py",
      oldString: "x",
      newString: "y",
    })
    expect(repairArguments({ cmd: "ls", cwd: "/tmp" }, shell)).toEqual({ command: "ls", workdir: "/tmp" })
  })

  test("a different spelling of the right name is accepted", () => {
    expect(repairArguments({ old_string: "x", NewString: "y", path: "a" }, edit)).toEqual({
      oldString: "x",
      newString: "y",
      path: "a",
    })
  })

  test("an alias never overwrites an argument that was given under its real name", () => {
    expect(repairArguments({ path: "real.py", file: "other.py" }, read)).toEqual({ path: "real.py", file: "other.py" })
  })

  test("numbers and flags sent as strings are converted", () => {
    expect(repairArguments({ path: "a", offset: "10", limit: "50" }, read)).toEqual({
      path: "a",
      offset: 10,
      limit: 50,
    })
    expect(repairArguments({ path: "a", oldString: "x", newString: "y", replaceAll: "true" }, edit).replaceAll).toBe(
      true,
    )
  })

  test("a string that only looks like a number stays a string where a string is wanted", () => {
    expect(repairArguments({ path: "a", oldString: "10", newString: "20" }, edit)).toEqual({
      path: "a",
      oldString: "10",
      newString: "20",
    })
  })

  test("an empty extra argument is dropped, one with content is kept for the tool to refuse", () => {
    expect(repairArguments({ path: "a", note: "" }, read)).toEqual({ path: "a" })
    expect(repairArguments({ path: "a", note: "why" }, read)).toEqual({ path: "a", note: "why" })
  })
})

describe("repairCall", () => {
  test("a good call comes back unchanged", () => {
    const good = call("read", '{"path":"a.py"}')
    expect(repairCall(good, tools)).toEqual({ call: good, changed: false })
  })

  test("a good call keeps the spacing the model wrote it with", () => {
    const spaced = call("read", '{ "path": "a.py" }')
    expect(repairCall(spaced, tools)).toEqual({ call: spaced, changed: false })
  })

  test("a tool called by another product's name is redirected", () => {
    const repaired = repairCall(call("bash", '{"cmd": "ls"}'), tools)
    expect(repaired.call.function.name).toBe("shell")
    expect(args(repaired)).toEqual({ command: "ls" })
    expect(repaired.changed).toBe(true)
  })

  test("the case of a tool name does not matter", () => {
    expect(repairCall(call("Read", '{"path":"a"}'), tools).call.function.name).toBe("read")
  })

  test("a name that matches nothing is left for the harness to report", () => {
    expect(repairCall(call("teleport", "{}"), tools).call.function.name).toBe("teleport")
  })

  test("broken JSON arguments are mended", () => {
    expect(args(repairCall(call("read", '{"path": "a.py",}'), tools))).toEqual({ path: "a.py" })
    expect(args(repairCall(call("shell", '{"command": "python3 -m unittest -q"'), tools))).toEqual({
      command: "python3 -m unittest -q",
    })
  })

  test("arguments wrapped one level too deep are unwrapped", () => {
    expect(args(repairCall(call("read", '{"arguments": {"path": "a.py"}}'), tools))).toEqual({ path: "a.py" })
  })

  test("empty arguments become an empty object", () => {
    expect(repairCall(call("glob", ""), tools).call.function.arguments).toBe("{}")
  })

  test("arguments that cannot be read are passed on as they came", () => {
    const broken = call("read", "the file a.py")
    expect(repairCall(broken, tools).call.function.arguments).toBe("the file a.py")
  })
})

describe("textCalls", () => {
  test("finds a call in tool_call tags and returns the text around it", () => {
    const content = 'Let me look.\n<tool_call>\n{"name": "read", "arguments": {"path": "a.py"}}\n</tool_call>'
    const found = textCalls(content, tools)
    expect(found.rest).toBe("Let me look.")
    expect(found.calls.map((item) => item.function)).toEqual([{ name: "read", arguments: '{"path":"a.py"}' }])
  })

  test("finds a call whose closing tag never came", () => {
    const found = textCalls('<tool_call>{"name": "shell", "arguments": {"command": "ls"}}', tools)
    expect(found.calls[0].function.name).toBe("shell")
  })

  test("finds the function= form", () => {
    const found = textCalls('<function=read>{"path": "a.py"}</function>', tools)
    expect(found.calls.map((item) => item.function)).toEqual([{ name: "read", arguments: '{"path":"a.py"}' }])
  })

  test("finds a call in a json code fence, and a reply that is one bare call", () => {
    expect(
      textCalls('```json\n{"name": "glob", "arguments": {"pattern": "*.py"}}\n```', tools).calls[0].function.name,
    ).toBe("glob")
    expect(textCalls('{"name": "glob", "parameters": {"pattern": "*.py"}}', tools).calls[0].function.name).toBe("glob")
  })

  test("several calls keep their order", () => {
    const content =
      '<tool_call>{"name":"read","arguments":{"path":"a"}}</tool_call>\n<tool_call>{"name":"read","arguments":{"path":"b"}}</tool_call>'
    expect(textCalls(content, tools).calls.map((item) => JSON.parse(item.function.arguments).path)).toEqual(["a", "b"])
  })

  test("JSON that is an answer and not a call is left in the text", () => {
    const content = '```json\n{"name": "Ada", "age": 36}\n```'
    expect(textCalls(content, tools)).toEqual({ calls: [], rest: content })
    expect(textCalls('{"answer": 42}', tools)).toEqual({ calls: [], rest: '{"answer": 42}' })
  })

  test("a call to a tool that does not exist is left in the text", () => {
    const content = '<tool_call>{"name": "teleport", "arguments": {}}</tool_call>'
    expect(textCalls(content, tools)).toEqual({ calls: [], rest: content })
  })

  test("with no tools in the request nothing is taken", () => {
    const content = '<tool_call>{"name": "read", "arguments": {"path": "a"}}</tool_call>'
    expect(textCalls(content, [])).toEqual({ calls: [], rest: content })
  })
})

describe("markers", () => {
  test("callStart finds where a written call begins", () => {
    expect(callStart("hello <tool_call>{")).toBe(6)
    expect(callStart("no call here")).toBe(-1)
  })

  test("partialMarker sees a marker that has only half arrived", () => {
    expect(partialMarker("Let me check <tool_")).toBe(true)
    expect(partialMarker("a < b")).toBe(false)
    expect(partialMarker("x <")).toBe(true)
  })
})
