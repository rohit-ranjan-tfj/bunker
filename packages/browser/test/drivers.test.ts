import { describe, expect, test } from "bun:test"
import { MolmoWeb } from "../src/driver-molmoweb"
import type { Turn } from "../src/driver-molmoweb"
import { SnapshotDriver } from "../src/driver-snapshot"

describe("snapshot driver replies", () => {
  test("a plain JSON object", () => {
    expect(
      SnapshotDriver.parse('{"thought":"search","action":"type","ref":"e5","text":"blue kettle","submit":true}'),
    ).toEqual({
      ok: true,
      thought: "search",
      action: { action: "type", ref: "e5", text: "blue kettle", submit: true },
    })
  })

  test("JSON in a code fence, after a sentence, after a thinking block", () => {
    const reply =
      '<think>{"action":"back"} would be wrong</think>\nSure, here is my action:\n```json\n{"thought": "open it", "action": "click", "ref": "[e12]"}\n```\nLet me know!'
    expect(SnapshotDriver.parse(reply)).toEqual({
      ok: true,
      thought: "open it",
      action: { action: "click", ref: "e12" },
    })
  })

  test("braces and quotes inside strings do not end the object", () => {
    const reply =
      'Result: {"thought":"say \\"hi\\" {now}","action":"done","answer":"It costs {11} euros"} and more {text}'
    expect(SnapshotDriver.parse(reply)).toEqual({
      ok: true,
      thought: 'say "hi" {now}',
      action: { action: "done", answer: "It costs {11} euros" },
    })
  })

  test("the first object that has an action is the one used", () => {
    expect(SnapshotDriver.parse('{"note":1} {"action":"back"} {"action":"wait"}')).toEqual({
      ok: true,
      thought: "",
      action: { action: "back" },
    })
  })

  test("a ref given as a number, and a scroll without a direction", () => {
    expect(SnapshotDriver.parse('{"action":"click","ref":7}')).toMatchObject({ ok: true, action: { ref: "e7" } })
    expect(SnapshotDriver.parse('{"action":"scroll"}')).toMatchObject({
      ok: true,
      action: { action: "scroll", direction: "down" },
    })
    expect(SnapshotDriver.parse('{"action":"scroll","direction":"up"}')).toMatchObject({
      ok: true,
      action: { direction: "up" },
    })
  })

  test("ask_user and done take their words from text or answer", () => {
    expect(SnapshotDriver.parse('{"action":"ask_user","text":"Which size?"}')).toMatchObject({
      ok: true,
      action: { action: "ask_user", text: "Which size?" },
    })
    expect(SnapshotDriver.parse('{"action":"done","text":"All set"}')).toMatchObject({
      ok: true,
      action: { action: "done", answer: "All set" },
    })
  })

  test.each([
    ["I will click the search button.", "no JSON object"],
    ['{"thought":"hm"}', "no JSON object"],
    ['{"action":"fly"}', '"fly" is not an action'],
    ['{"action":"click"}', '"click" needs a "ref"'],
    ['{"action":"type","ref":"e1"}', '"type" needs a "text"'],
    ['{"action":"press"}', '"press" needs a "key"'],
    ['{"action":"navigate"}', '"navigate" needs a "url"'],
    ['{"action":"ask_user"}', '"ask_user" needs a "text"'],
    ['{"action": "click", "ref": "e3"', "no JSON object"],
  ])("%s is refused with a reason", (reply, reason) => {
    const parsed = SnapshotDriver.parse(reply)
    expect(parsed.ok).toBe(false)
    expect(parsed.ok ? "" : parsed.error).toContain(reason)
  })
})

describe("snapshot driver requests", () => {
  const input = { goal: "Find the price", url: "http://shop.test/", title: "Shop", page: '[e3] link "Kettles"' }

  test("the request holds the task, the address, the page and the last few steps", () => {
    const history = Array.from({ length: 7 }, (_, index) => ({
      action: { action: "click" as const, ref: `e${index}` },
      result: { message: `Clicked link ${index}.` },
    }))
    const messages = SnapshotDriver.request({ ...input, history })
    expect(messages.map((message) => message.role)).toEqual(["system", "user"])
    expect(messages[0].content).toBe(SnapshotDriver.SYSTEM)
    const user = String(messages[1].content)
    expect(user).toContain("Task: Find the price")
    expect(user).toContain("Current page: Shop\nAddress: http://shop.test/")
    expect(user).toContain('[e3] link "Kettles"')
    // Steps 3 to 7 of 7, numbered as they happened.
    expect(user).not.toContain("Clicked link 1.")
    expect(user).toContain('3. {"action":"click","ref":"e2"} -> Clicked link 2.')
    expect(user).toContain('7. {"action":"click","ref":"e6"} -> Clicked link 6.')
    expect(user).not.toContain("Full text of the page")
  })

  test("page text from a read is added once it is there", () => {
    const user = String(SnapshotDriver.request({ ...input, history: [], reading: "Price: 11 euros" })[1].content)
    expect(user).toContain("Your earlier steps: none yet")
    expect(user).toContain("Full text of the page:\nPrice: 11 euros")
  })

  test("the retry shows the model its reply and what was wrong with it", () => {
    const messages = SnapshotDriver.retry(
      SnapshotDriver.request({ ...input, history: [] }),
      "I click it",
      "It has no JSON object.",
    )
    expect(messages.map((message) => message.role)).toEqual(["system", "user", "assistant", "user"])
    expect(messages[2].content).toBe("I click it")
    expect(String(messages[3].content)).toContain("It has no JSON object.")
  })

  test("the system prompt stays short", () => {
    expect(SnapshotDriver.SYSTEM.length).toBeLessThan(1_500)
  })
})

describe("MolmoWeb 2 replies", () => {
  const viewport = { width: 1280, height: 720 }

  test("a click in the trained format, with grid coordinates turned into pixels", () => {
    const reply =
      'Search Allrecipes for vegetarian lasagna recipes, then check ratings. Use search box.\n<tool_call>\n{"name": "computer_use", "arguments": {"action": "left_click", "coordinate": [367.2, 79.2]}}\n</tool_call>'
    expect(MolmoWeb.parse(reply, viewport)).toEqual({
      ok: true,
      thought: "Search Allrecipes for vegetarian lasagna recipes, then check ratings. Use search box.",
      action: { action: "click", x: 470, y: 57, count: undefined },
    })
  })

  test("coordinates scale with the viewport and stay inside it", () => {
    const call = (x: number, y: number) =>
      `<tool_call>\n{"name":"computer_use","arguments":{"action":"left_click","coordinate":[${x},${y}]}}\n</tool_call>`
    expect(MolmoWeb.parse(call(500, 500), { width: 1000, height: 600 })).toMatchObject({ action: { x: 500, y: 300 } })
    expect(MolmoWeb.parse(call(1000, 1000), viewport)).toMatchObject({ action: { x: 1279, y: 719 } })
    expect(MolmoWeb.parse(call(-5, 0), viewport)).toMatchObject({ action: { x: 0, y: 0 } })
  })

  test.each([
    ['{"action": "type", "text": "vegetarian lasagna"}', { action: "type", text: "vegetarian lasagna" }],
    ['{"action": "key", "keys": ["Enter"]}', { action: "press", key: "Enter" }],
    ['{"action": "key", "keys": ["Control", "a"]}', { action: "press", key: "Control+a" }],
    ['{"action": "scroll", "pixels": -500}', { action: "scroll", direction: "down", amount: 360 }],
    ['{"action": "scroll", "pixels": 250.0}', { action: "scroll", direction: "up", amount: 180 }],
    [
      '{"action": "visit_url", "url": "https://www.allrecipes.com/"}',
      { action: "navigate", url: "https://www.allrecipes.com/" },
    ],
    ['{"action": "history_back"}', { action: "back" }],
    ['{"action": "wait", "time": 3}', { action: "wait", ms: 3000 }],
    [
      '{"action": "terminate", "answer": "The rating is 4.6 stars."}',
      { action: "done", answer: "The rating is 4.6 stars." },
    ],
    ['{"action": "double_click", "coordinate": [100, 100]}', { action: "click", x: 128, y: 72, count: 2 }],
    ['{"action": "triple_click", "coordinate": [100, 100]}', { action: "click", x: 128, y: 72, count: 3 }],
  ])("%s", (args, action) => {
    const parsed = MolmoWeb.parse(
      `Thinking.\n<tool_call>\n{"name": "computer_use", "arguments": ${args}}\n</tool_call>`,
      viewport,
    )
    expect(parsed).toMatchObject({ ok: true, thought: "Thinking.", action })
  })

  test("Qwen's own tool-call form is read too, and a stray thinking block is dropped", () => {
    const reply =
      "<think>\n\n</think>\n\nOpen the box.\n<tool_call>\n<function=computer_use>\n<parameter=action>\nleft_click\n</parameter>\n<parameter=coordinate>\n[500, 250]\n</parameter>\n</function>\n</tool_call>"
    expect(MolmoWeb.parse(reply, viewport)).toMatchObject({
      ok: true,
      thought: "Open the box.",
      action: { action: "click", x: 640, y: 180 },
    })
  })

  test.each([
    ["I am not sure what to do.", MolmoWeb.INVALID],
    ["<tool_call>\nnot json\n</tool_call>", MolmoWeb.INVALID],
    [
      '<tool_call>\n{"name":"computer_use","arguments":{"action":"left_click"}}\n</tool_call>',
      "requires a 2-element 'coordinate'",
    ],
    [
      '<tool_call>\n{"name":"computer_use","arguments":{"action":"key","keys":[]}}\n</tool_call>',
      "requires a non-empty 'keys' list",
    ],
    ['<tool_call>\n{"name":"computer_use","arguments":{"action":"visit_url"}}\n</tool_call>', "requires a 'url'"],
    [
      '<tool_call>\n{"name":"computer_use","arguments":{"action":"left_click_drag","coordinate":[1,2]}}\n</tool_call>',
      "Unknown action: 'left_click_drag'",
    ],
  ])("%s is refused with a reason", (reply, reason) => {
    const parsed = MolmoWeb.parse(reply, viewport)
    expect(parsed.ok).toBe(false)
    expect(parsed.ok ? "" : parsed.error).toContain(reason)
  })
})

describe("MolmoWeb 2 requests", () => {
  const png = { mime: "image/png", data: new Uint8Array([137, 80, 78, 71]) }

  test("the first turn is the task with the screenshot before it", () => {
    const turns: Turn[] = [
      {
        role: "user",
        text: MolmoWeb.userText({ first: true, goal: "Find a kettle", url: "about:blank", observation: "" }),
      },
    ]
    expect(MolmoWeb.request(turns, png)).toEqual([
      { role: "system", content: "molmoweb" },
      {
        role: "user",
        content: [
          { type: "image", mime: "image/png", data: png.data },
          { type: "text", text: "\nFind a kettle" },
        ],
      },
    ])
  })

  test("later turns give the address, what the last action did, and the fixed sentence", () => {
    expect(
      MolmoWeb.userText({ first: false, goal: "x", url: "https://example.org/a", observation: "I typed 'kettle'." }),
    ).toBe(
      "Current URL: https://example.org/a\nI typed 'kettle'.\nHere is the next screenshot. Think about what to do next.",
    )
    const long = `https://example.org/${"a".repeat(200)}`
    expect(MolmoWeb.userText({ first: false, goal: "x", url: long, observation: "" })).toBe(
      `Current URL: ${long.slice(0, 100)}...\nHere is the next screenshot. Think about what to do next.`,
    )
  })

  test("only the newest turn carries the screenshot; older turns are text", () => {
    const turns: Turn[] = [
      { role: "user", text: "Find a kettle" },
      { role: "assistant", text: "Click.\n<tool_call>...</tool_call>" },
      {
        role: "user",
        text: "Current URL: http://shop.test/\nI clicked at coordinates (10.0, 20.0).\nHere is the next screenshot. Think about what to do next.",
      },
    ]
    const messages = MolmoWeb.request(turns, png)
    expect(messages.map((message) => typeof message.content)).toEqual(["string", "string", "string", "object"])
    expect(messages[1].content).toBe("Find a kettle")
    expect(messages[3].content).toEqual([
      { type: "image", mime: "image/png", data: png.data },
      { type: "text", text: `\n${turns[2].text}` },
    ])
  })

  test("the request keeps the task turns and the last 30 steps", () => {
    // 40 finished steps and the turn of step 41: 81 turns.
    const turns: Turn[] = Array.from({ length: 81 }, (_, index) => ({
      role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
      text: `turn ${index}`,
    }))
    const messages = MolmoWeb.request(turns, png)
    // System, the task pair, 30 step pairs, and the current turn.
    expect(messages).toHaveLength(1 + 2 + 60 + 1)
    expect(messages[1].content).toBe("turn 0")
    expect(messages[2].content).toBe("turn 1")
    expect(messages[3].content).toBe("turn 20")
    expect(messages.at(-2)?.content).toBe("turn 79")
    expect(MolmoWeb.request(turns.slice(0, 63), png)).toHaveLength(1 + 63)
  })

  test("what an action did is said in the words of the training data", () => {
    expect(MolmoWeb.observe({ action: "click", x: 470, y: 57 })).toBe("I clicked at coordinates (470.0, 57.0).")
    expect(MolmoWeb.observe({ action: "click", x: 1, y: 2, count: 2 })).toBe(
      "I double-clicked at coordinates (1.0, 2.0).",
    )
    expect(MolmoWeb.observe({ action: "type", text: "Seattle" })).toBe("I typed 'Seattle'.")
    expect(MolmoWeb.observe({ action: "press", key: "Control+a" })).toBe("I pressed the following keys: Control+a")
    expect(MolmoWeb.observe({ action: "scroll", direction: "down" })).toBe("I scrolled down.")
    expect(MolmoWeb.observe({ action: "navigate", url: "https://example.org" })).toBe(
      "I navigated to https://example.org.",
    )
    expect(MolmoWeb.observe({ action: "back" })).toBe("I clicked the browser back button.")
    expect(MolmoWeb.observe({ action: "wait" })).toBe("I waited for the page to change.")
  })
})
