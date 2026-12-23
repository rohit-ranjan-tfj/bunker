import { expect, test } from "bun:test"
import { conversationMarkdown, fileName, parseExport } from "../src/imports"

const chatgpt = [
  {
    title: "Sourdough timing",
    create_time: 1750000000,
    update_time: 1750000600,
    conversation_id: "abc-123-def",
    current_node: "n4",
    mapping: {
      root: { id: "root", parent: null, message: null },
      n1: { id: "n1", parent: "root", message: { author: { role: "system" }, content: { parts: [""] } } },
      n2: {
        id: "n2",
        parent: "n1",
        message: {
          author: { role: "user" },
          create_time: 1750000001,
          content: { parts: ["How long should I proof?"] },
        },
      },
      // An answer that was regenerated: it is not on the path to the current leaf.
      n3: { id: "n3", parent: "n2", message: { author: { role: "assistant" }, content: { parts: ["Old answer."] } } },
      n4: {
        id: "n4",
        parent: "n2",
        message: { author: { role: "assistant" }, content: { parts: ["About four hours at room temperature."] } },
      },
    },
  },
  { title: "Empty", mapping: {} },
]

const claude = [
  {
    uuid: "11112222-3333",
    name: "Trip to Lisbon",
    created_at: "2026-03-04T10:00:00Z",
    updated_at: "2026-03-04T10:05:00Z",
    chat_messages: [
      { sender: "human", text: "Plan two days in Lisbon.", created_at: "2026-03-04T10:00:00Z" },
      { sender: "assistant", text: "", content: [{ type: "text", text: "Day one: Alfama." }] },
    ],
  },
]

test("a ChatGPT export keeps the current branch only", () => {
  const parsed = parseExport(chatgpt)
  expect(parsed.from).toBe("chatgpt")
  expect(parsed.conversations).toHaveLength(1)
  const [conversation] = parsed.conversations
  expect(conversation.turns.map((turn) => turn.text)).toEqual([
    "How long should I proof?",
    "About four hours at room temperature.",
  ])
  expect(conversation.created).toBe(1750000000000)
})

test("a Claude export reads text from either place", () => {
  const parsed = parseExport(claude)
  expect(parsed.from).toBe("claude")
  expect(parsed.conversations[0].turns).toEqual([
    { role: "user", text: "Plan two days in Lisbon.", at: Date.parse("2026-03-04T10:00:00Z") },
    { role: "assistant", text: "Day one: Alfama." },
  ])
})

test("anything else is refused in plain words", () => {
  expect(() => parseExport({ hello: 1 })).toThrow("no conversations")
  expect(() => parseExport([{ other: true }])).toThrow("ChatGPT or Claude")
})

test("the Markdown copy is named by day and title and reads as a conversation", () => {
  const parsed = parseExport(claude)
  const [conversation] = parsed.conversations
  expect(fileName(conversation)).toBe("2026-03-04-trip-to-lisbon-11112222.md")
  const markdown = conversationMarkdown(conversation, parsed.from)
  expect(markdown).toStartWith("# Trip to Lisbon\n")
  expect(markdown).toContain("## You\n\nPlan two days in Lisbon.")
  expect(markdown).toContain("## Claude\n\nDay one: Alfama.")
})
