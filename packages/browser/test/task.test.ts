import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { MolmoWeb } from "../src/driver-molmoweb"
import { SnapshotDriver } from "../src/driver-snapshot"
import type { Complete, Message } from "../src/model"
import { runTask } from "../src/task"
import type { Step } from "../src/task"
import type { Session } from "../src/types"
import { find, startBrowser, startServer } from "./fixture"

// Every test here drives a real Chromium, and the first one also starts it.
setDefaultTimeout(30_000)

const server = startServer()
const t = await startBrowser(server)
const opened: Session[] = []
const open = async (route?: string) => {
  const session = await t.browser.open()
  opened.push(session)
  if (route) expect((await session.goto(`http://shop.test${route}`)).ok).toBe(true)
  return session
}

/** The words of a message, without its images. */
const words = (message?: Message) => {
  if (!message) return ""
  if (typeof message.content === "string") return message.content
  return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
}

/**
 * A model that follows a script: reply n is produced from the words of request n. No language model runs in these
 * tests; the script stands where the app would call one.
 */
const scripted = (replies: ((request: string) => string | Promise<string>)[]) => {
  const seen: Parameters<Complete>[0][] = []
  const complete: Complete = async (request) => {
    seen.push(request)
    const reply = replies[seen.length - 1]
    if (!reply) throw new Error("the script has no more replies")
    return { text: await reply(words(request.messages.at(-1))) }
  }
  return { complete, seen }
}

/** The ref of a line such as `[e7] link "Blue kettle"` in the page a request shows. */
const refIn = (request: string, role: string, name: string) =>
  request.match(new RegExp(`\\[(\\w+)\\] ${role} "${name}"`))?.[1]

const toolCall = (thought: string, args: object) =>
  `${thought}\n<tool_call>\n${JSON.stringify({ name: "computer_use", arguments: args })}\n</tool_call>`

/** Where MolmoWeb would point to hit the middle of an element: on its grid of 0 to 1000. */
const pointAt = async (session: Session, role: string, name: string) => {
  const box = find((await session.snapshot()).elements, role, name).box
  return [
    ((box.x + box.width / 2) / session.viewport.width) * 1000,
    ((box.y + box.height / 2) / session.viewport.height) * 1000,
  ]
}

beforeEach(() => t.reset())

afterAll(async () => {
  await Promise.all(opened.map((session) => session.close()))
  await t.stop()
  server.stop()
})

describe("snapshot driver", () => {
  test("carries a search through to the answer", async () => {
    const session = await open()
    const model = scripted([
      () => '{"thought":"open the shop search","action":"navigate","url":"http://shop.test/search"}',
      (page) =>
        JSON.stringify({
          thought: "search for it",
          action: "type",
          ref: refIn(page, "textbox", "Query"),
          text: "blue",
          submit: true,
        }),
      (page) =>
        `Here is my action:\n\`\`\`json\n${JSON.stringify({ thought: "open it", action: "click", ref: refIn(page, "link", "Blue kettle") })}\n\`\`\``,
      () => '{"thought":"get the details","action":"read"}',
      (page) => JSON.stringify({ thought: "found it", action: "done", answer: page.match(/Price: \d+ euros/)?.[0] }),
    ])
    const steps: Step[] = []
    const result = await runTask({
      session,
      goal: "Find the price of the blue kettle",
      driver: "snapshot",
      complete: model.complete,
      onStep: (step) => steps.push(step),
    })

    expect(result.status).toBe("done")
    expect(result.answer).toBe("Price: 11 euros")
    expect(result.steps).toEqual(steps)
    expect(steps.map((step) => [step.index, step.thought, step.action?.action, step.result.ok, step.url])).toEqual([
      [0, "open the shop search", "navigate", true, "http://shop.test/search"],
      [1, "search for it", "type", true, "http://shop.test/results?q=blue"],
      [2, "open it", "click", true, "http://shop.test/shop/item/1"],
      [3, "get the details", "read", true, "http://shop.test/shop/item/1"],
      [4, "found it", "done", true, "http://shop.test/shop/item/1"],
    ])
    expect(steps[1].result.message).toBe(
      'Typed "blue" into textbox "Query" and pressed Enter. The page is now "Results for blue" (http://shop.test/results?q=blue).',
    )
    // The form went out only after the user's approval.
    expect(t.hooks.asked.map((request) => request.kind)).toEqual(["submit"])

    // What the model was given: the fixed instructions, the task, the page, its own steps so far.
    expect(model.seen).toHaveLength(5)
    expect(model.seen[0]).toMatchObject({ schema: SnapshotDriver.SCHEMA, maxTokens: 400, temperature: 0.2 })
    expect(model.seen[0].messages[0]).toEqual({ role: "system", content: SnapshotDriver.SYSTEM })
    expect(words(model.seen[1].messages[1])).toContain("Task: Find the price of the blue kettle")
    expect(words(model.seen[1].messages[1])).toMatch(/\[\w+\] textbox "Query"/)
    expect(words(model.seen[2].messages[1])).toContain('-> Typed "blue" into textbox "Query" and pressed Enter.')
    expect(words(model.seen[3].messages[1])).not.toContain("Full text of the page")
    expect(words(model.seen[4].messages[1])).toContain(
      "Full text of the page:\nBlue kettle\n\nPrice: 11 euros. Boils in 4 minutes.",
    )
  })

  test("asks once more after a reply it cannot use, and goes on", async () => {
    const session = await open("/shop")
    const model = scripted([
      () => "I will click the first kettle.",
      () => '{"thought":"sorry","action":"done","answer":"three kettles"}',
    ])
    const result = await runTask({ session, goal: "Count the kettles", driver: "snapshot", complete: model.complete })
    expect(result).toMatchObject({ status: "done", answer: "three kettles" })
    expect(result.steps).toHaveLength(1)
    expect(model.seen).toHaveLength(2)
    expect(model.seen[1].messages.map((message) => message.role)).toEqual(["system", "user", "assistant", "user"])
    expect(model.seen[1].messages[2].content).toBe("I will click the first kettle.")
    expect(words(model.seen[1].messages[3])).toContain("no JSON object")
  })

  test("gives up when the second reply is unusable too", async () => {
    const session = await open("/shop")
    const model = scripted([
      () => "I will click the first kettle.",
      () => '{"action":"fly"}',
      () => '{"action":"done"}',
    ])
    const result = await runTask({ session, goal: "Count the kettles", driver: "snapshot", complete: model.complete })
    expect(result.status).toBe("failed")
    expect(result.answer).toStartWith(
      'The model did not give a usable action: "fly" is not an action. The actions are: click, type,',
    )
    expect(result.steps).toEqual([])
    expect(model.seen).toHaveLength(2)
  })

  test("stops a model that repeats one action on a page that does not change", async () => {
    const session = await open("/shop/item/1")
    const same = () => '{"thought":"look further","action":"scroll","direction":"down"}'
    const stuck = scripted([same, same, same, same, same])
    const result = await runTask({ session, goal: "Find the warranty", driver: "snapshot", complete: stuck.complete })
    expect(result.status).toBe("failed")
    expect(result.answer).toBe("Stopped: the model kept repeating the same action on a page that did not change.")
    // Twice done, the third time answered with a nudge instead, the fourth time stopped.
    expect(stuck.seen).toHaveLength(4)
    expect(result.steps.map((step) => step.result.message)).toEqual([
      "Scrolled down, but the page did not move: this is as far as it goes.",
      "Scrolled down, but the page did not move: this is as far as it goes.",
      "Not done: you chose this same action 3 times and the page did not change. Choose a different action, or finish with what you have.",
    ])
    expect(words(stuck.seen[3].messages[1])).toContain("-> Not done: you chose this same action 3 times")

    // A model that takes the hint finishes normally.
    const nudged = scripted([same, same, same, () => '{"action":"done","answer":"No warranty is mentioned."}'])
    expect(
      await runTask({ session, goal: "Find the warranty", driver: "snapshot", complete: nudged.complete }),
    ).toMatchObject({
      status: "done",
      answer: "No warranty is mentioned.",
    })
  })

  test("the same action on pages that do change is not a loop", async () => {
    const session = await open("/long")
    const scroll = () => '{"action":"scroll","direction":"down","amount":300}'
    const model = scripted([scroll, scroll, scroll, scroll, () => '{"action":"done","answer":"read it"}'])
    const result = await runTask({ session, goal: "Read the page", driver: "snapshot", complete: model.complete })
    expect(result.status).toBe("done")
    expect(result.steps.map((step) => step.result.ok)).toEqual([true, true, true, true, true])
  })

  test("hears why a password was refused and hands over to the user", async () => {
    const session = await open("/login")
    const model = scripted([
      (page) =>
        JSON.stringify({
          thought: "sign in",
          action: "type",
          ref: refIn(page, "textbox", "Password"),
          text: "letmein",
        }),
      () => '{"thought":"not mine to type","action":"ask_user","text":"Please take over and enter your password."}',
    ])
    const result = await runTask({ session, goal: "Sign in", driver: "snapshot", complete: model.complete })
    expect(result).toMatchObject({ status: "needs-user", answer: "Please take over and enter your password." })
    expect(result.steps[0].result).toMatchObject({ ok: false, code: "needs-user" })
    expect(words(model.seen[1].messages[1])).toContain(
      "only the user may type that. Ask the user to take over the browser",
    )
    // The page text the model saw never held the password.
    expect(model.seen.map((request) => words(request.messages[1])).join("\n")).not.toContain("hunter2")
  })

  test("ends at the step limit", async () => {
    const session = await open("/shop")
    const model = scripted([
      () => '{"action":"wait","ms":1}',
      () => '{"action":"scroll","direction":"up"}',
      () => '{"action":"done"}',
    ])
    const result = await runTask({
      session,
      goal: "Wait around",
      driver: "snapshot",
      complete: model.complete,
      maxSteps: 2,
    })
    expect(result).toMatchObject({ status: "failed", answer: "No result after 2 steps." })
    expect(result.steps).toHaveLength(2)
  })

  test("a failing model call ends the task with the reason", async () => {
    const session = await open("/shop")
    const result = await runTask({ session, goal: "Anything", driver: "snapshot", complete: scripted([]).complete })
    expect(result).toEqual({
      status: "failed",
      answer: "The step could not be completed: the script has no more replies",
      steps: [],
    })
  })
})

describe("MolmoWeb driver", () => {
  test("clicks, types and submits by looking at screenshots", async () => {
    const session = await open("/search")
    const model = scripted([
      async () =>
        toolCall("Use the search box.", {
          action: "left_click",
          coordinate: await pointAt(session, "textbox", "Query"),
        }),
      () => toolCall("Type the query.", { action: "type", text: "green" }),
      () => toolCall("Submit the search.", { action: "key", keys: ["Enter"] }),
      async () =>
        toolCall("Open the result.", {
          action: "left_click",
          coordinate: await pointAt(session, "link", "Green kettle"),
        }),
      () => toolCall("The price is on the page.", { action: "terminate", answer: "The green kettle costs 12 euros." }),
    ])
    const steps: Step[] = []
    const result = await runTask({
      session,
      goal: "Find the price of the green kettle",
      driver: "molmoweb",
      complete: model.complete,
      onStep: (step) => steps.push(step),
    })

    expect(result).toMatchObject({ status: "done", answer: "The green kettle costs 12 euros." })
    expect(steps.map((step) => [step.index, step.thought, step.action?.action, step.result.ok, step.url])).toEqual([
      [0, "Use the search box.", "click", true, "http://shop.test/search"],
      [1, "Type the query.", "type", true, "http://shop.test/search"],
      [2, "Submit the search.", "press", true, "http://shop.test/results?q=green"],
      [3, "Open the result.", "click", true, "http://shop.test/shop/item/2"],
      [4, "The price is on the page.", "done", true, "http://shop.test/shop/item/2"],
    ])
    expect(steps[1].result.message).toBe('Typed "green" into text field "Query".')
    expect(steps.every((step) => step.screenshot?.mime === "image/png" && step.screenshot.width === 1280)).toBe(true)
    expect(t.hooks.asked.map((request) => request.kind)).toEqual(["submit"])
    expect((await session.snapshot()).text).toContain("Price: 12 euros.")

    // The requests have the shape the model was trained on.
    expect(model.seen[0]).toMatchObject({ maxTokens: MolmoWeb.MAX_TOKENS, temperature: 0.7 })
    expect(model.seen[0].schema).toBeUndefined()
    expect(model.seen[0].messages.map((message) => message.role)).toEqual(["system", "user"])
    expect(model.seen[0].messages[0].content).toBe("molmoweb")
    expect(words(model.seen[0].messages[1])).toBe("\nFind the price of the green kettle")
    expect(words(model.seen[1].messages.at(-1))).toMatch(
      /^\nCurrent URL: http:\/\/shop\.test\/search\nI clicked at coordinates \(\d+\.0, \d+\.0\)\.\nHere is the next screenshot\. Think about what to do next\.$/,
    )
    expect(words(model.seen[2].messages.at(-1))).toContain("\nI typed 'green'.\n")
    expect(words(model.seen[3].messages.at(-1))).toBe(
      "\nCurrent URL: http://shop.test/results?q=green\nI pressed the following keys: Enter\nHere is the next screenshot. Think about what to do next.",
    )
    // Only the newest turn carries a picture, and it is a PNG; the turns before it are text.
    const last = model.seen[4].messages
    expect(last.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
    ])
    expect(last.slice(0, -1).every((message) => typeof message.content === "string")).toBe(true)
    expect(last[1].content).toBe("Find the price of the green kettle")
    expect(last[2].content).toStartWith("Use the search box.\n<tool_call>")
    const picture = last.at(-1)?.content
    const image = typeof picture === "string" ? undefined : picture?.[0]
    expect(image?.type === "image" ? [image.mime, ...image.data.slice(0, 4)] : []).toEqual([
      "image/png",
      0x89,
      0x50,
      0x4e,
      0x47,
    ])
  })

  test("a refused password ends the task for the user to take over", async () => {
    const session = await open("/login")
    const model = scripted([
      async () =>
        toolCall("Click the password box.", {
          action: "left_click",
          coordinate: await pointAt(session, "textbox", "Password"),
        }),
      () => toolCall("Type the password.", { action: "type", text: "letmein" }),
      () => toolCall("Done.", { action: "terminate", answer: "Signed in." }),
    ])
    const result = await runTask({ session, goal: "Sign in as ada", driver: "molmoweb", complete: model.complete })
    expect(result.status).toBe("needs-user")
    expect(result.answer).toBe(
      'text field "Password" takes a password, and only the user may type that. Ask the user to take over the browser and enter it themselves.',
    )
    expect(result.steps.map((step) => step.result.ok)).toEqual([true, false])
    expect(model.seen).toHaveLength(2)
  })

  test("a reply without a tool call is answered as in training, and the task goes on", async () => {
    const session = await open("/shop")
    const model = scripted([
      () => "I am not sure what to do.",
      () => toolCall("Go back.", { action: "left_click_drag", coordinate: [1, 2] }),
      () => toolCall("Finish.", { action: "terminate", answer: "Three kettles." }),
    ])
    const result = await runTask({ session, goal: "Count the kettles", driver: "molmoweb", complete: model.complete })
    expect(result).toMatchObject({ status: "done", answer: "Three kettles." })
    expect(result.steps.map((step) => [step.action?.action, step.result.message])).toEqual([
      [undefined, MolmoWeb.INVALID],
      [undefined, "Unknown action: 'left_click_drag'"],
      ["done", "Finished."],
    ])
    expect(words(model.seen[1].messages.at(-1))).toBe(
      `\nCurrent URL: http://shop.test/shop\n${MolmoWeb.INVALID}\nHere is the next screenshot. Think about what to do next.`,
    )
  })

  test("what the browser refused is told to the model in the browser's words", async () => {
    const session = await open("/shop")
    const model = scripted([
      () => toolCall("Open the admin page.", { action: "visit_url", url: `${server.local}/` }),
      () => toolCall("Give up.", { action: "terminate", answer: "That address is not allowed." }),
    ])
    const result = await runTask({ session, goal: "Open the admin page", driver: "molmoweb", complete: model.complete })
    expect(result.status).toBe("done")
    expect(result.steps[0].result).toMatchObject({ ok: false, code: "blocked" })
    expect(words(model.seen[1].messages.at(-1))).toContain(
      `was refused: 127.0.0.1:${server.port} is a local or private network address.`,
    )
    expect(server.hits.filter((hit) => hit.startsWith("127.0.0.1"))).toEqual([])
  })
})

describe("stopping and waiting", () => {
  test("an aborted signal stops the task between and during steps", async () => {
    const session = await open("/shop")
    const controller = new AbortController()
    const seen: (AbortSignal | undefined)[] = []
    const result = await runTask({
      session,
      goal: "Look around",
      driver: "snapshot",
      signal: controller.signal,
      complete: async (request) => {
        seen.push(request.signal)
        if (seen.length === 1) return { text: '{"action":"wait","ms":5}' }
        // The user presses stop while the model is still answering; this call never returns.
        controller.abort()
        return new Promise(() => {})
      },
    })
    expect(result.status).toBe("stopped")
    expect(result.steps).toHaveLength(1)
    expect(seen).toEqual([controller.signal, controller.signal])

    const before = scripted([() => '{"action":"done"}'])
    expect(
      await runTask({ session, goal: "x", driver: "snapshot", complete: before.complete, signal: controller.signal }),
    ).toEqual({
      status: "stopped",
      answer: undefined,
      steps: [],
    })
    expect(before.seen).toHaveLength(0)
  })

  test("the task waits while the user has control and goes on from the page they leave", async () => {
    const session = await open("/shop")
    const model = scripted([
      (page) => JSON.stringify({ action: "done", answer: page.match(/Current page: (.*)/)?.[1] }),
    ])
    session.control("user")
    const running = runTask({ session, goal: "Name the page", driver: "snapshot", complete: model.complete })
    // Long enough for a task that did not wait to have called the model.
    expect(await Promise.race([running, Bun.sleep(300)])).toBeUndefined()
    expect(model.seen).toHaveLength(0)

    await session.goto("http://shop.test/shop/item/0")
    session.control("agent")
    expect(await running).toMatchObject({ status: "done", answer: "Red kettle" })
  })

  test("a closed session ends the task", async () => {
    const session = await open("/shop")
    await session.close()
    const model = scripted([() => '{"action":"done"}'])
    expect(await runTask({ session, goal: "x", driver: "snapshot", complete: model.complete })).toEqual({
      status: "failed",
      answer: "The browser session was closed.",
      steps: [],
    })
  })
})
