import { describe, expect, test } from "bun:test"
import type { CompleteInput } from "../src/complete"
import { choose, createLook, readSeen } from "../src/picture-look"

const picture = (name: string) => ({ mime: "image/jpeg", data: new TextEncoder().encode(name) })

/** A model that answers from the name of the picture it is shown. */
function fake(answers: Record<string, string | Error>) {
  const calls: CompleteInput[] = []
  const complete = async (input: CompleteInput) => {
    calls.push(input)
    const content = input.messages[0].content
    const shown = typeof content === "string" ? undefined : content.find((part) => part.type === "image")
    const name = shown?.type === "image" ? new TextDecoder().decode(shown.data) : ""
    const answer = answers[name] ?? "{}"
    if (answer instanceof Error) throw answer
    return { text: answer, durationMs: 1 }
  }
  return { calls, complete }
}

describe("looking at found pictures", () => {
  test("reads what the model wrote about a picture", () => {
    expect(readSeen('{"shows": "A red  panda\\non a branch.", "words": false, "match": true}')).toEqual({
      shows: "A red panda on a branch.",
      words: false,
      match: true,
    })
    // Words around the JSON, and fields left out, are forgiven; anything else is nothing.
    expect(readSeen('Here you go:\n```json\n{"shows": "A logo"}\n```')).toEqual({
      shows: "A logo",
      words: false,
      match: false,
    })
    expect(readSeen("It shows a panda.")).toBeUndefined()
    expect(readSeen('{"shows": "  "}')).toBeUndefined()
    expect(readSeen('{"shows": 3}')).toBeUndefined()
    expect(readSeen("{not json}")).toBeUndefined()
    expect(readSeen(`{"shows": "${"long ".repeat(60)}"}`)?.shows.length).toBe(140)
  })

  test("asks the model in memory about every picture at once, each as a small copy", async () => {
    const model = fake({
      a: '{"shows": "A vacuum cleaner.", "words": false, "match": true}',
      b: '{"shows": "A laptop.", "words": false, "match": false}',
    })
    const look = createLook({
      complete: model.complete,
      model: async () => "mlx/vision-4b",
      copy: async (file) => picture(file),
    })
    expect(await look("Dyson V15 vacuum", ["a", "b"])).toEqual([
      { shows: "A vacuum cleaner.", words: false, match: true },
      { shows: "A laptop.", words: false, match: false },
    ])
    expect(model.calls).toHaveLength(2)
    expect(model.calls[0]).toMatchObject({ model: "mlx/vision-4b", agent: "pictures", kind: "look", temperature: 0 })
    expect(model.calls[0].schema).toBeDefined()
    const content = model.calls[0].messages[0].content
    const asked =
      typeof content === "string" ? "" : content.flatMap((part) => (part.type === "text" ? part.text : []))[0]
    expect(asked).toContain("Someone asked to see: Dyson V15 vacuum.")
  })

  test("does nothing when the model in memory cannot see, or there is none", async () => {
    const model = fake({})
    const look = createLook({
      complete: model.complete,
      model: async () => undefined,
      copy: async (file) => picture(file),
    })
    expect(await look("a plug", ["a"])).toBeUndefined()
    expect(model.calls).toHaveLength(0)
    const broken = createLook({
      complete: model.complete,
      model: async () => {
        throw new Error("no engine")
      },
      copy: async (file) => picture(file),
    })
    expect(await broken("a plug", ["a"])).toBeUndefined()
  })

  test("a picture the model could not be shown, or said nothing useful about, is left unjudged", async () => {
    const model = fake({
      a: '{"shows": "A plug.", "match": true}',
      b: new Error("The model call failed (500)."),
      c: "I cannot help with that.",
    })
    const look = createLook({
      complete: model.complete,
      model: async () => "m",
      copy: async (file) => (file === "d" ? undefined : picture(file)),
    })
    expect(await look("a plug", ["a", "b", "c", "d"])).toEqual([
      { shows: "A plug.", words: false, match: true },
      undefined,
      undefined,
      undefined,
    ])
    // The picture that could not be copied was never sent.
    expect(model.calls).toHaveLength(3)
  })

  test("when nothing at all could be looked at, the search is told there were no eyes", async () => {
    const model = fake({ a: new Error("busy"), b: new Error("busy") })
    const look = createLook({ complete: model.complete, model: async () => "m", copy: async (file) => picture(file) })
    expect(await look("a plug", ["a", "b"])).toBeUndefined()
  })

  test("gives up when the model takes too long", async () => {
    const look = createLook({
      complete: (input) =>
        new Promise((_, reject) => input.signal?.addEventListener("abort", () => reject(new Error("stopped")))),
      model: async () => "m",
      copy: async (file) => picture(file),
      patience: 20,
    })
    expect(await look("a plug", ["a"])).toBeUndefined()
  })

  test("choosing: pictures of the thing first, lettering only without them, everything when in doubt", () => {
    const yes = { shows: "it", words: false, match: true }
    const card = { shows: "its name", words: true, match: true }
    const no = { shows: "other", words: false, match: false }
    expect(choose(["a", "b", "c", "d"], [no, yes, card, yes], 3)).toEqual({
      shown: [
        { picture: "b", seen: yes },
        { picture: "d", seen: yes },
      ],
      doubt: false,
    })
    expect(choose(["a", "b", "c"], [no, card, undefined], 3).shown.map((item) => item.picture)).toEqual(["b", "c"])
    expect(choose(["a", "b", "c"], [no, no, no], 2)).toEqual({
      shown: [
        { picture: "a", seen: no },
        { picture: "b", seen: no },
      ],
      doubt: true,
    })
    // Nothing was judged, so nothing is doubted.
    expect(choose(["a", "b"], [undefined, undefined], 2).doubt).toBe(false)
    expect(choose(["a", "b", "c"], [yes, yes, yes], 2).shown).toHaveLength(2)
  })
})
