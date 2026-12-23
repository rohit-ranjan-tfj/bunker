import { describe, expect, test } from "bun:test"
import { repeats, rewriteHistory, STOP_AT, WARN_AT } from "../src/history"
import { messagesOf, textOf, type Message } from "../src/types"

const user = (content: string): Message => ({ role: "user", content })
const counter = { next: 0 }
function step(name: string, args: object, result: string): Message[] {
  const id = `call_${counter.next++}`
  return [
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
    },
    { role: "tool", tool_call_id: id, content: result },
  ]
}
const all = { hints: true, loops: true, stripThinking: true }
const lastText = (messages: readonly Message[]) => textOf(messages.at(-1)?.content)

describe("repeats", () => {
  test("no tool calls means no repeats", () => {
    expect(repeats([user("hi")])).toBe(0)
  })

  test("counts the same call made back to back", () => {
    const read = () => step("read", { path: "a.py" }, "1: x")
    expect(repeats([user("go"), ...read()])).toBe(1)
    expect(repeats([user("go"), ...read(), ...read(), ...read()])).toBe(3)
  })

  test("the order of arguments does not matter", () => {
    const messages = [
      user("go"),
      ...step("edit", { path: "a", oldString: "x" }, "no"),
      ...step("edit", { oldString: "x", path: "a" }, "no"),
    ]
    expect(repeats(messages)).toBe(2)
  })

  test("different arguments are different steps", () => {
    const messages = [
      user("go"),
      ...step("read", { path: "a" }, "1"),
      ...step("read", { path: "b" }, "2"),
      ...step("read", { path: "c" }, "3"),
    ]
    expect(repeats(messages)).toBe(1)
  })

  test("a loop of two steps counts", () => {
    const pair = () => [
      ...step("read", { path: "a" }, "1: x"),
      ...step("edit", { path: "a", oldString: "y", newString: "z" }, "Could not find oldString"),
    ]
    expect(repeats([user("go"), ...pair(), ...pair(), ...pair()])).toBe(3)
  })

  test("edit, test, edit, test with different edits is progress, not a loop", () => {
    const messages = [
      user("go"),
      ...step("edit", { path: "a", oldString: "1", newString: "2" }, "Edited"),
      ...step("shell", { command: "pytest" }, "1 failed"),
      ...step("edit", { path: "a", oldString: "3", newString: "4" }, "Edited"),
      ...step("shell", { command: "pytest" }, "ok"),
    ]
    expect(repeats(messages)).toBe(1)
  })

  test("a new message from the user starts the count again", () => {
    const read = () => step("read", { path: "a.py" }, "1: x")
    expect(repeats([user("go"), ...read(), ...read(), ...read(), user("again"), ...read()])).toBe(1)
  })
})

describe("rewriteHistory", () => {
  test("a failed edit gets a hint", () => {
    const body = {
      messages: [
        user("go"),
        ...step("edit", { path: "a" }, "Could not find oldString in a.py. It must match exactly."),
      ],
    }
    const result = rewriteHistory(body, all)
    expect(lastText(messagesOf(result.body))).toContain("[Bunker] Hint: Read the file again")
    expect(result.hints).toBe(1)
  })

  test("a hint is counted once, on the request where the model first reads it", () => {
    const failed = step("edit", { path: "a" }, "Could not find oldString in a.py.")
    const later = [user("go"), ...failed, ...step("read", { path: "a" }, "1: x")]
    const result = rewriteHistory({ messages: later }, all)
    expect(result.hints).toBe(0)
    expect(textOf(messagesOf(result.body)[2].content)).toContain("Hint:")
  })

  test("an ambiguous edit gets the hint for that", () => {
    const body = {
      messages: [
        user("go"),
        ...step("edit", { path: "a" }, "Found 3 matches for oldString, but expected exactly one."),
      ],
    }
    expect(lastText(messagesOf(rewriteHistory(body, all).body))).toContain("matches one place only")
  })

  test("a hint for one tool is not given for another tool's output", () => {
    const body = {
      messages: [
        user("go"),
        ...step("shell", { command: "cat notes" }, "Could not find oldString is a phrase in my notes"),
      ],
    }
    expect(rewriteHistory(body, all).hints).toBe(0)
  })

  test("a successful result is left exactly as it was", () => {
    const body = { messages: [user("go"), ...step("read", { path: "a" }, "1: hello")] }
    expect(rewriteHistory(body, all).body.messages).toEqual(body.messages)
  })

  test("the third repeat earns a warning and tools stay on", () => {
    const read = () => step("read", { path: "a.py" }, "1: x")
    const body = { messages: [user("go"), ...read(), ...read(), ...read()] }
    const result = rewriteHistory(body, all)
    expect(result.repeats).toBe(WARN_AT)
    expect(lastText(messagesOf(result.body))).toContain("Do not repeat it")
    expect(result.body.tool_choice).toBeUndefined()
    expect(result.stopped).toBe(false)
  })

  test("the fifth repeat switches tools off for the reply", () => {
    const read = () => step("read", { path: "a.py" }, "1: x")
    const body = { messages: [user("go"), ...Array.from({ length: STOP_AT }, read).flat()] }
    const result = rewriteHistory(body, all)
    expect(result.stopped).toBe(true)
    expect(result.body.tool_choice).toBe("none")
    expect(lastText(messagesOf(result.body))).toContain("tools are switched off")
  })

  test("an earlier part of the history reads the same on a later request", () => {
    const read = () => step("read", { path: "a.py" }, "1: x")
    const three = [user("go"), ...read(), ...read(), ...read()]
    const four = [...three, ...read()]
    const first = messagesOf(rewriteHistory({ messages: three }, all).body)
    const second = messagesOf(rewriteHistory({ messages: four }, all).body)
    expect(second.slice(0, first.length)).toEqual(first)
  })

  test("earlier thinking is removed and the rest of the message kept", () => {
    const body = {
      messages: [
        user("go"),
        { role: "assistant", content: "Done.", reasoning_content: "Let me think for a long time." },
      ],
    }
    expect(messagesOf(rewriteHistory(body, all).body)[1]).toEqual({ role: "assistant", content: "Done." })
  })

  test("each part can be switched off", () => {
    const read = () => step("read", { path: "missing.py" }, "ENOENT: no such file")
    const body = {
      messages: [
        user("go"),
        { role: "assistant", content: "x", reasoning_content: "y" },
        ...Array.from({ length: STOP_AT }, read).flat(),
      ],
    }
    const result = rewriteHistory(body, { hints: false, loops: false, stripThinking: false })
    expect(result.body.messages).toEqual(body.messages)
    expect(result.stopped).toBe(false)
  })

  test("the user refusing an action gets a hint whatever the tool", () => {
    const body = { messages: [user("go"), ...step("write", { path: "a" }, "Permission denied: edit")] }
    expect(lastText(messagesOf(rewriteHistory(body, all).body))).toContain("The user said no")
  })
})
