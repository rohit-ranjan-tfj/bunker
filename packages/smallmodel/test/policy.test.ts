import { describe, expect, test } from "bun:test"
import { createPolicy, withoutThinking, type PolicyNote, type PolicyOptions } from "../src/policy"
import { toolsOf, type Dict } from "../src/types"
import request from "./fixtures/coding-request.json"

const tools = toolsOf(request as unknown as Dict)
const base = { id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "m" }
const delta = (value: Dict, finish: string | null = null): Dict => ({
  ...base,
  choices: [{ index: 0, delta: value, finish_reason: finish }],
})
const content = (text: string) => delta({ content: text })
const thinking = (text: string) => delta({ reasoning_content: text })
const usage: Dict = { ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } }

function run(events: Dict[], options: Partial<PolicyOptions> = {}) {
  const notes: PolicyNote[] = []
  const policy = createPolicy({
    body: { model: "m" },
    tools,
    repair: true,
    thinkingBudgetChars: 0,
    onNote: (note) => notes.push(note),
    ...options,
  })
  const restarts: Dict[] = []
  const out = events.flatMap((event) => {
    const decision = policy.event(event)
    if (decision.restart) restarts.push(decision.restart)
    return [...decision.emit]
  })
  const all = [...out, ...policy.end()]
  const choices = all.flatMap((event) => (Array.isArray(event.choices) ? (event.choices as Dict[]) : []))
  const deltas = choices.map((choice) => choice.delta as Dict)
  return {
    all,
    notes,
    restarts,
    text: deltas.map((item) => (typeof item.content === "string" ? item.content : "")).join(""),
    reasoning: deltas
      .map((item) => (typeof item.reasoning_content === "string" ? item.reasoning_content : ""))
      .join(""),
    calls: deltas
      .flatMap((item) => (Array.isArray(item.tool_calls) ? (item.tool_calls as Dict[]) : []))
      .map((item) => item.function as { name: string; arguments: string }),
    finish: choices.map((choice) => choice.finish_reason).filter((reason) => reason !== null),
  }
}

describe("plain replies", () => {
  test("text streams through piece by piece", () => {
    const policy = createPolicy({ body: {}, tools, repair: true, thinkingBudgetChars: 0 })
    expect(policy.event(content("Hello")).emit.length).toBe(1)
    expect(policy.event(content(" there")).emit.length).toBe(1)
  })

  test("text, thinking, the finish reason and the token counts all arrive", () => {
    const result = run([
      delta({ role: "assistant" }),
      thinking("hm"),
      content("Hello"),
      content(" there."),
      delta({}, "stop"),
      usage,
    ])
    expect(result.text).toBe("Hello there.")
    expect(result.reasoning).toBe("hm")
    expect(result.finish).toEqual(["stop"])
    expect(result.all.at(-1)).toEqual(usage)
  })

  test("text containing a lone angle bracket is not lost", () => {
    expect(run([content("if a <"), content(" b then"), delta({}, "stop")]).text).toBe("if a < b then")
    expect(run([content("ends with <"), delta({}, "stop")]).text).toBe("ends with <")
  })
})

describe("tool calls", () => {
  const piece = (index: number, value: Dict) => delta({ tool_calls: [{ index, ...value }] })

  test("a call that arrives in pieces is sent on once, whole", () => {
    const result = run([
      piece(0, { id: "call_1", type: "function", function: { name: "read", arguments: "" } }),
      piece(0, { function: { arguments: '{"path":' } }),
      piece(0, { function: { arguments: '"a.py"}' } }),
      delta({}, "tool_calls"),
    ])
    expect(result.calls).toEqual([{ name: "read", arguments: '{"path":"a.py"}' }])
    expect(result.finish).toEqual(["tool_calls"])
    expect(result.notes).toEqual([])
  })

  test("a malformed call is mended on the way", () => {
    const result = run([
      piece(0, { id: "c", function: { name: "bash", arguments: '{"cmd": "ls",' } }),
      delta({}, "tool_calls"),
    ])
    expect(result.calls).toEqual([{ name: "shell", arguments: '{"command":"ls"}' }])
    expect(result.notes).toEqual([{ type: "repaired", tool: "shell" }])
  })

  test("two calls in one reply keep their order and ids", () => {
    const result = run([
      piece(0, { id: "a", function: { name: "read", arguments: '{"path":"1"}' } }),
      piece(1, { id: "b", function: { name: "read", arguments: '{"path":"2"}' } }),
      delta({}, "tool_calls"),
    ])
    expect(result.calls.map((item) => JSON.parse(item.arguments).path)).toEqual(["1", "2"])
    const sent = result.all.flatMap(
      (event) => ((event.choices as Dict[])[0]?.delta as Dict)?.tool_calls ?? [],
    ) as Dict[]
    expect(sent.map((item) => item.id)).toEqual(["a", "b"])
  })

  test("a call written as text becomes a real call and its text is not shown", () => {
    const result = run([
      content("I will read it.\n"),
      content("<tool_"),
      content('call>{"name": "read", "argu'),
      content('ments": {"path": "a.py"}}</tool_call>'),
      delta({}, "stop"),
    ])
    expect(result.text).toBe("I will read it.\n")
    expect(result.calls).toEqual([{ name: "read", arguments: '{"path":"a.py"}' }])
    expect(result.finish).toEqual(["tool_calls"])
    expect(result.notes).toEqual([{ type: "text-call", tool: "read" }])
  })

  test("a reply that is one bare JSON call becomes a call", () => {
    const result = run([
      content("\n\n"),
      content('{"name": "glob", '),
      content('"arguments": {"pattern": "*.py"}}'),
      delta({}, "stop"),
    ])
    expect(result.calls).toEqual([{ name: "glob", arguments: '{"pattern":"*.py"}' }])
    expect(result.text.trim()).toBe("")
  })

  test("a reply that is JSON but not a call is delivered as text", () => {
    const result = run([content('{"answer": '), content("42}"), delta({}, "stop")])
    expect(result.text).toBe('{"answer": 42}')
    expect(result.calls).toEqual([])
    expect(result.finish).toEqual(["stop"])
  })

  test("text that looked like a call and was not is delivered in full", () => {
    const result = run([content("Use <tool_call> tags like this."), delta({}, "stop")])
    expect(result.text).toBe("Use <tool_call> tags like this.")
  })

  test("a reply cut off with no finish event still delivers what was held", () => {
    const result = run([piece(0, { id: "c", function: { name: "read", arguments: '{"path":"a"}' } })])
    expect(result.calls.length).toBe(1)
    expect(result.finish).toEqual(["tool_calls"])
  })

  test("with no tools in the request, text is never held back", () => {
    const policy = createPolicy({ body: {}, tools: [], repair: true, thinkingBudgetChars: 0 })
    expect(policy.event(content('{"answer": ')).emit.length).toBe(1)
  })

  test("when tools are switched off, a call the model still makes is dropped and the user is told", () => {
    const result = run(
      [piece(0, { id: "c", function: { name: "read", arguments: '{"path":"a"}' } }), delta({}, "tool_calls")],
      { noTools: true },
    )
    expect(result.calls).toEqual([])
    expect(result.text).toContain("could not get past it")
    expect(result.finish).toEqual(["stop"])
    expect(result.notes).toEqual([{ type: "call-dropped", tool: "read" }])
  })

  test("with repair off, calls pass on exactly as the model wrote them", () => {
    const result = run(
      [piece(0, { id: "c", function: { name: "bash", arguments: '{"cmd": "ls",' } }), delta({}, "tool_calls")],
      { repair: false },
    )
    expect(result.calls).toEqual([{ name: "bash", arguments: '{"cmd": "ls",' }])
  })
})

describe("thinking budget", () => {
  test("thinking within the budget is left alone", () => {
    const result = run([thinking("a".repeat(50)), content("Answer."), delta({}, "stop")], { thinkingBudgetChars: 100 })
    expect(result.restarts).toEqual([])
    expect(result.text).toBe("Answer.")
  })

  test("thinking past the budget restarts the request with thinking off, once", () => {
    const body = { model: "m", messages: [], chat_template_kwargs: { other: 1 } }
    const result = run(
      [
        thinking("a".repeat(60)),
        thinking("b".repeat(60)),
        content("Answer."),
        thinking("c".repeat(500)),
        delta({}, "stop"),
      ],
      { thinkingBudgetChars: 100, body },
    )
    expect(result.restarts).toEqual([{ ...body, chat_template_kwargs: { other: 1, enable_thinking: false } }])
    expect(result.reasoning).toContain("Bunker stopped the thinking here")
    expect(result.text).toBe("Answer.")
    expect(result.notes).toEqual([{ type: "thinking-cut", chars: 120 }])
  })

  test("long thinking after the answer has begun is not cut", () => {
    const result = run([content("Answer"), thinking("a".repeat(500)), delta({}, "stop")], { thinkingBudgetChars: 100 })
    expect(result.restarts).toEqual([])
  })

  test("withoutThinking keeps the other template settings", () => {
    expect(withoutThinking({ chat_template_kwargs: { a: 1 } })).toEqual({
      chat_template_kwargs: { a: 1, enable_thinking: false },
    })
    expect(withoutThinking({})).toEqual({ chat_template_kwargs: { enable_thinking: false } })
  })
})

describe("replies that come in one piece", () => {
  const whole = (message: Dict, finish = "stop"): Dict => ({
    id: "x",
    choices: [{ index: 0, message, finish_reason: finish }],
  })

  test("a plain answer is returned as it is", () => {
    const payload = whole({ role: "assistant", content: "Hello." })
    expect(createPolicy({ body: {}, tools, repair: true, thinkingBudgetChars: 0 }).whole(payload)).toEqual(payload)
  })

  test("calls are mended and calls written as text are picked up", () => {
    const policy = createPolicy({ body: {}, tools, repair: true, thinkingBudgetChars: 0 })
    const native = policy.whole(
      whole(
        {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "c", type: "function", function: { name: "bash", arguments: '{"cmd":"ls"}' } }],
        },
        "tool_calls",
      ),
    )
    expect(((native.choices as Dict[])[0].message as Dict).tool_calls).toEqual([
      { id: "c", type: "function", function: { name: "shell", arguments: '{"command":"ls"}' } },
    ])
    const written = policy.whole(
      whole({ role: "assistant", content: '<tool_call>{"name":"read","arguments":{"path":"a"}}</tool_call>' }),
    )
    const choice = (written.choices as Dict[])[0]
    expect(choice.finish_reason).toBe("tool_calls")
    expect(((choice.message as Dict).tool_calls as Dict[]).length).toBe(1)
  })
})
