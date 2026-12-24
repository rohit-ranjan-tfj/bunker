import { describe, expect, test } from "bun:test"
import { repairDiagram } from "./diagram"

describe("repairDiagram", () => {
  test("quotes flowchart labels that Mermaid would refuse", () => {
    expect(repairDiagram("flowchart TD\n  A[Compressor (outdoor)] --> B[Coil: indoor]")).toBe(
      'flowchart TD\n  A["Compressor (outdoor)"] --> B["Coil: indoor"]',
    )
    expect(repairDiagram("graph LR\n  A[Cost, time & risk] --> B")).toBe('graph LR\n  A["Cost, time & risk"] --> B')
  })

  test("leaves sound labels, quoted labels and other shapes alone", () => {
    const sound =
      'flowchart TD\n  A[Start] --> B["Already (quoted)"]\n  B --> C[[Subroutine]]\n  C --> D[(Database)]\n  D --> E[/Input/]'
    expect(repairDiagram(sound)).toBe(sound)
  })

  test("touches nothing but flowcharts", () => {
    const sequence = "sequenceDiagram\n  A->>B: Hello [draft (1)]"
    expect(repairDiagram(sequence)).toBe(sequence)
  })
})
