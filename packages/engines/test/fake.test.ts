import { afterAll, describe, expect, test } from "bun:test"
import { script, startFake } from "../src/fake/server"

const fake = startFake({ delay: 0 })
afterAll(() => fake.stop())

async function chat(content: string, extra: Record<string, unknown> = {}) {
  return fetch(`${fake.url}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "fake-small", messages: [{ role: "user", content }], ...extra }),
  })
}

async function frames(response: Response) {
  const text = await response.text()
  return text
    .split("\n\n")
    .map((frame) => frame.replace(/^data: /, "").trim())
    .filter((frame) => frame && frame !== "[DONE]")
    .map((frame) => JSON.parse(frame))
}

describe("fake engine", () => {
  test("lists its models", async () => {
    const body = await fetch(`${fake.url}/models`).then((response) => response.json())
    expect(body.data.map((model: { id: string }) => model.id)).toEqual(["fake-small", "fake-large"])
  })

  test("answers without streaming", async () => {
    const body = await chat("!say hello there").then((response) => response.json())
    expect(body.choices[0].message.content).toBe("hello there")
    expect(body.choices[0].finish_reason).toBe("stop")
    expect(body.usage.completion_tokens).toBe(2)
  })

  test("streams text, a stop reason and usage", async () => {
    const events = await frames(
      await chat("!say one two three", { stream: true, stream_options: { include_usage: true } }),
    )
    const text = events.map((event) => event.choices[0]?.delta?.content ?? "").join("")
    expect(text).toBe("one two three")
    expect(events.some((event) => event.choices[0]?.finish_reason === "stop")).toBe(true)
    expect(events.at(-1).usage.completion_tokens).toBe(3)
  })

  test("streams reasoning before the answer", async () => {
    const events = await frames(await chat("!think forty-two", { stream: true }))
    const firstReasoning = events.findIndex((event) => event.choices[0]?.delta?.reasoning_content)
    const firstText = events.findIndex((event) => event.choices[0]?.delta?.content)
    expect(firstReasoning).toBeGreaterThan(-1)
    expect(firstText).toBeGreaterThan(firstReasoning)
  })

  test("calls a tool, then reports its result", async () => {
    const events = await frames(await chat('!tool read {"path":"README.md"}', { stream: true }))
    const calls = events.flatMap((event) => event.choices[0]?.delta?.tool_calls ?? [])
    expect(calls[0].function.name).toBe("read")
    expect(calls.map((call) => call.function.arguments).join("")).toBe('{"path":"README.md"}')
    expect(events.some((event) => event.choices[0]?.finish_reason === "tool_calls")).toBe(true)

    const second = script(
      {
        messages: [
          { role: "user", content: '!tool read {"path":"README.md"}' },
          { role: "assistant", content: "", tool_calls: [{}] },
          { role: "tool", tool_call_id: "call_1_0", content: "# Title" },
        ],
      },
      2,
    )
    expect(second.text).toContain("# Title")
    expect(second.tools).toBeUndefined()
  })

  test("calls several tools in one turn", () => {
    const reply = script({ messages: [{ role: "user", content: '!tools 3 glob {"pattern":"*.md"}' }] }, 1)
    expect(reply.tools?.length).toBe(3)
    expect(new Set(reply.tools?.map((call) => call.id)).size).toBe(3)
  })

  test("writes a short title when asked for one", () => {
    const reply = script(
      {
        messages: [
          { role: "system", content: "Generate a short title for this conversation." },
          { role: "user", content: "how do I resize an image with sips on macOS please" },
        ],
      },
      1,
    )
    expect(reply.text).toBe("how do I resize an")
  })

  test("fails on request", async () => {
    const response = await chat("!error")
    expect(response.status).toBe(500)
  })

  test("records what it was asked", async () => {
    const before = fake.requests.length
    await chat("!say x", { tools: [{ type: "function", function: { name: "read" } }] })
    expect(fake.requests.length).toBe(before + 1)
    expect(fake.requests.at(-1)?.tools).toEqual(["read"])
  })
})
