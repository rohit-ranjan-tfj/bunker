import { describe, expect, test } from "bun:test"
import { toolTitle } from "./tool-names"

describe("toolTitle", () => {
  test("names Bunker's own tools in plain words", () => {
    expect(toolTitle("bunker_remind")).toBe("Reminder")
    expect(toolTitle("bunker_image_generate")).toBe("Picture")
    expect(toolTitle("bunker_image_search")).toBe("Web pictures")
    expect(toolTitle("bunker_models_search")).toBe("Models search")
  })

  test("leaves other tools to their own label", () => {
    expect(toolTitle("github_create_issue")).toBeUndefined()
  })
})
