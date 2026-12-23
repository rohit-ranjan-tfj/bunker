import { describe, expect, test } from "bun:test"
import { initial, step, UNLOAD_AFTER, WARN_AFTER, type GuardInput, type GuardState } from "../src/guard"

/** Feeds readings in order and returns the actions that came out, with the final state. */
function run(inputs: GuardInput[], from: GuardState = initial) {
  return inputs.reduce(
    (result, input) => {
      const next = step(result.state, input)
      return { state: next.state, actions: [...result.actions, next.action.type] }
    },
    { state: from, actions: [] as string[] },
  )
}

const idle = { id: "m", active: 0 }
const busy = { id: "m", active: 2 }

describe("live memory guard", () => {
  test("does nothing while memory is fine", () => {
    expect(
      run([
        { pressure: "normal", loaded: idle },
        { pressure: "warn", loaded: busy },
      ]).actions,
    ).toEqual(["none", "none"])
  })

  test("one critical reading is not enough to unload", () => {
    expect(
      run([
        { pressure: "critical", loaded: idle },
        { pressure: "normal", loaded: idle },
      ]).actions,
    ).toEqual(["none", "none"])
  })

  test("an idle model is unloaded after critical readings in a row", () => {
    const readings = Array.from({ length: UNLOAD_AFTER }, (): GuardInput => ({ pressure: "critical", loaded: idle }))
    expect(run(readings).actions.at(-1)).toBe("unload")
  })

  test("a model that is answering is never unloaded, only warned about, and only once", () => {
    const readings = Array.from({ length: WARN_AFTER + 4 }, (): GuardInput => ({ pressure: "critical", loaded: busy }))
    const actions = run(readings).actions
    expect(actions).not.toContain("unload")
    expect(actions.filter((action) => action === "warn")).toHaveLength(1)
    expect(actions.indexOf("warn")).toBe(WARN_AFTER - 1)
  })

  test("when the reply ends and memory is still short, the now idle model is unloaded", () => {
    const readings: GuardInput[] = [
      ...Array.from({ length: WARN_AFTER }, (): GuardInput => ({ pressure: "critical", loaded: busy })),
      { pressure: "critical", loaded: idle },
    ]
    expect(run(readings).actions.at(-1)).toBe("unload")
  })

  test("the warning is taken away when memory recovers or the model is gone", () => {
    const warned = run(Array.from({ length: WARN_AFTER }, (): GuardInput => ({ pressure: "critical", loaded: busy })))
    expect(step(warned.state, { pressure: "warn", loaded: busy }).action.type).toBe("none")
    expect(step(warned.state, { pressure: "normal", loaded: busy }).action.type).toBe("clear")
    expect(step(warned.state, { pressure: "critical" }).action.type).toBe("clear")
  })

  test("after an unload the count starts again", () => {
    const first = run(Array.from({ length: UNLOAD_AFTER }, (): GuardInput => ({ pressure: "critical", loaded: idle })))
    expect(step(first.state, { pressure: "critical", loaded: idle }).action.type).toBe("none")
  })

  test("an unknown reading counts as not critical", () => {
    expect(
      run([
        { pressure: "critical", loaded: idle },
        { pressure: "unknown", loaded: idle },
        { pressure: "critical", loaded: idle },
      ]).actions,
    ).toEqual(["none", "none", "none"])
  })
})
