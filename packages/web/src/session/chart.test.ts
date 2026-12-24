import { describe, expect, test } from "bun:test"
import { formatValue, layoutChart, layoutShare, niceScale, readChart, saysChart, tableOf } from "./chart"

const chartOf = (source: unknown) => {
  const read = readChart(typeof source === "string" ? source : JSON.stringify(source))
  if (!read.chart) throw new Error(read.error)
  return read.chart
}

describe("reading a chart", () => {
  test("labels with named series", () => {
    expect(
      chartOf({
        type: "line",
        title: "Sales",
        labels: ["Jan", "Feb"],
        series: [
          { name: "2025", values: [10, 12] },
          { name: "2026", values: [11, "1,400"] },
        ],
        unit: "$",
      }),
    ).toEqual({
      kind: "line",
      title: "Sales",
      labels: ["Jan", "Feb"],
      series: [
        { name: "2025", values: [10, 12] },
        { name: "2026", values: [11, 1400] },
      ],
      unit: "$",
      axis: undefined,
    })
  })

  test("the other ways models write the same thing", () => {
    const plain = chartOf({ labels: ["A", "B"], values: [1, 2] })
    expect(plain.kind).toBe("bar")
    expect(plain.series).toEqual([{ name: "", values: [1, 2] }])
    const points = chartOf({
      type: "bar",
      data: [
        { label: "A", value: 3 },
        { name: "B", y: "4%" },
      ],
    })
    expect(points.labels).toEqual(["A", "B"])
    expect(points.series[0].values).toEqual([3, 4])
    const chartJs = chartOf({
      type: "bar",
      data: { labels: ["Q1", "Q2"], datasets: [{ label: "Revenue", data: [5, 6] }] },
      title: { text: "By quarter" },
    })
    expect(chartJs).toMatchObject({
      title: "By quarter",
      labels: ["Q1", "Q2"],
      series: [{ name: "Revenue", values: [5, 6] }],
    })
  })

  test("forgives a comment, a trailing comma and single quotes", () => {
    const chart = chartOf(`{
      // battery life
      type: 'bar',
      'labels': ['Air', 'Pro',],
      values: [18, 22],
    }`)
    expect(chart.labels).toEqual(["Air", "Pro"])
    expect(chart.series[0].values).toEqual([18, 22])
  })

  test("reads a chart written without braces, as a small model once wrote it under the diagram's label", () => {
    const written = `chart
  title: Laptop Battery Life Comparison
  labels: ["MacBook Air", "MacBook Pro", "Dell XPS", "ThinkPad X1"],
  series: [{"name": "Hours", "values": [18, 22, 13, 15]}],
  unit: "hours"`
    expect(saysChart(written)).toBe(true)
    expect(saysChart("flowchart TD\n A --> B")).toBe(false)
    expect(saysChart('pie title Pets\n "Dogs" : 3')).toBe(false)
    expect(chartOf(written)).toMatchObject({
      kind: "bar",
      title: "Laptop Battery Life Comparison",
      labels: ["MacBook Air", "MacBook Pro", "Dell XPS", "ThinkPad X1"],
      series: [{ name: "Hours", values: [18, 22, 13, 15] }],
      unit: "hours",
    })
  })

  test("reads the kind on a line of its own, axes named in passing, and a unit spelt out", () => {
    const written = `line
  title: Monthly Sales Comparison
  xaxis: Month
  yaxis: Dollars
  series: [{"name": "2025", "values": [12000, 13500]}, {"name": "2026", "values": [15000, 14200]}]`
    expect(saysChart(written)).toBe(true)
    expect(chartOf(written)).toEqual({
      kind: "line",
      title: "Monthly Sales Comparison",
      labels: ["1", "2"],
      series: [
        { name: "2025", values: [12000, 13500] },
        { name: "2026", values: [15000, 14200] },
      ],
      unit: "$",
      axis: "Month",
    })
    const nested = chartOf({
      Type: "Line Chart",
      xAxis: { title: "Quarter", categories: ["Q1", "Q2"] },
      y_axis: { title: "Percent" },
      Series: [{ Name: "Share", Data: [40, 45] }],
    })
    expect(nested).toMatchObject({ kind: "line", labels: ["Q1", "Q2"], axis: "Quarter", unit: "%" })
    expect(nested.series).toEqual([{ name: "Share", values: [40, 45] }])
    // Mermaid's own pie is left to Mermaid.
    expect(saysChart('pie\n  title Pets\n  "Dogs" : 386\n  "Cats" : 85')).toBe(false)
    expect(saysChart('pie\n  labels: ["a", "b"]\n  values: [1, 2]')).toBe(true)
  })

  test("says why a block cannot be drawn", () => {
    expect(readChart("a bar chart of sales").error).toContain("not written as JSON")
    expect(readChart('{"type":"bar","labels":["A"]}').error).toContain("no numbers")
    expect(readChart('{"type":"pie","labels":["A","B"],"values":[0,-2]}').error).toContain("above zero")
  })

  test("a gap in the numbers stays a gap, and missing names are numbered", () => {
    const chart = chartOf({ type: "line", series: [{ name: "x", values: [1, null, 3] }] })
    expect(chart.labels).toEqual(["1", "2", "3"])
    expect(chart.series[0].values).toEqual([1, undefined, 3])
  })

  test("a pie is one bar of parts up to six, and ranked bars beyond that", () => {
    const few = chartOf({ type: "pie", labels: ["Rent", "Food", "Nothing"], values: [1200, 400, 0] })
    expect(few).toMatchObject({ kind: "share", labels: ["Rent", "Food"], series: [{ values: [1200, 400] }] })
    const many = chartOf({ type: "donut", labels: ["a", "b", "c", "d", "e", "f", "g"], values: [1, 7, 3, 2, 6, 5, 4] })
    expect(many).toMatchObject({ kind: "bar", ranked: true, labels: ["b", "e", "f", "g", "c", "d", "a"] })
    expect(many.series[0].values).toEqual([7, 6, 5, 4, 3, 2, 1])
  })

  test("no more than eight series", () => {
    const series = Array.from({ length: 11 }, (_, index) => ({ name: `s${index}`, values: [index] }))
    expect(chartOf({ labels: ["x"], series }).series).toHaveLength(8)
  })
})

describe("numbers", () => {
  test("values with their unit", () => {
    expect(formatValue(1234.567)).toBe("1,234.57")
    expect(formatValue(18, "h")).toBe("18h")
    expect(formatValue(18, "hours")).toBe("18 hours")
    expect(formatValue(42, "%")).toBe("42%")
    expect(formatValue(1200, "$")).toBe("$1,200")
    expect(formatValue(-5, "$")).toBe("-$5")
    expect(formatValue(25000, undefined, true)).toBe("25K")
  })

  test("round steps that span the data", () => {
    expect(niceScale(0, 18).ticks).toEqual([0, 5, 10, 15, 20])
    expect(niceScale(0, 22).ticks).toEqual([0, 5, 10, 15, 20, 25])
    expect(niceScale(0, 1).ticks).toEqual([0, 0.2, 0.4, 0.6, 0.8, 1])
    expect(niceScale(-30, 70).ticks).toEqual([-40, -20, 0, 20, 40, 60, 80])
    expect(niceScale(980, 1020).ticks).toEqual([980, 990, 1000, 1010, 1020])
    expect(niceScale(5, 5).high).toBeGreaterThan(5)
  })
})

describe("where things go", () => {
  test("upright bars: thin, on the baseline, their values on the caps", () => {
    const layout = layoutChart(chartOf({ labels: ["A", "B", "C"], values: [5, 10, 20] }), 600)
    expect(layout.sideways).toBe(false)
    expect(layout.legend).toBe(false)
    expect(layout.bars).toHaveLength(3)
    expect(layout.bars.every((bar) => bar.width <= 24 && bar.end === "up")).toBe(true)
    const base = layout.baseline?.y1 ?? 0
    expect(layout.bars.every((bar) => Math.abs(bar.y + bar.height - base) < 0.01)).toBe(true)
    expect(layout.bars[2].height).toBeCloseTo(layout.bars[1].height * 2, 5)
    expect(layout.labels.map((label) => label.text)).toEqual(["A", "B", "C", "5", "10", "20"])
    expect(layout.hits).toHaveLength(3)
  })

  test("a unit that is a word is said beside the values, not on every step of the axis", () => {
    const words = layoutChart(chartOf({ labels: ["A", "B"], values: [18, 22], unit: "hours" }), 600)
    expect(words.ticks.map((tick) => tick.text)).toEqual(["0", "5", "10", "15", "20", "25"])
    expect(words.labels.map((label) => label.text)).toEqual(["A", "B", "18 hours", "22 hours"])
    const sign = layoutChart(chartOf({ labels: ["A", "B"], values: [18, 22], unit: "%" }), 600)
    expect(sign.ticks.map((tick) => tick.text)).toEqual(["0%", "5%", "10%", "15%", "20%", "25%"])
  })

  test("a bar below zero grows down from the same baseline", () => {
    const layout = layoutChart(chartOf({ labels: ["A", "B"], values: [10, -5] }), 600)
    const base = layout.baseline?.y1 ?? 0
    expect(layout.bars[0]).toMatchObject({ end: "up" })
    expect(layout.bars[1]).toMatchObject({ end: "down" })
    expect(layout.bars[1].y).toBeCloseTo(base, 5)
  })

  test("several series stand side by side with a legend and no numbers on every bar", () => {
    const layout = layoutChart(
      chartOf({
        labels: ["A", "B"],
        series: [
          { name: "x", values: [1, 2] },
          { name: "y", values: [2, 3] },
        ],
      }),
      600,
    )
    expect(layout.legend).toBe(true)
    expect(layout.bars).toHaveLength(4)
    expect(layout.bars[1].x - (layout.bars[0].x + layout.bars[0].width)).toBeCloseTo(2, 5)
    expect(layout.labels.map((label) => label.text)).toEqual(["A", "B"])
  })

  test("bars lie on their side when their names will not fit under them", () => {
    const labels = ["MacBook Air 13-inch (M3)", "MacBook Air 15-inch (M3)", "MacBook Pro 14-inch (M4 Pro)"]
    const layout = layoutChart(chartOf({ labels, values: [18, 18, 22], unit: "h" }), 420)
    expect(layout.sideways).toBe(true)
    expect(layout.bars.every((bar) => bar.end === "right" && bar.height <= 24)).toBe(true)
    expect(layout.ticks).toEqual([])
    expect(layout.labels.filter((label) => label.anchor === "start").map((label) => label.text)).toEqual([
      "18h",
      "18h",
      "22h",
    ])
    // A name too long for its column is cut, and keeps its full text for a reader who points at it.
    const narrow = layoutChart(chartOf({ labels, values: [18, 18, 22] }), 260)
    expect(narrow.labels[0].text.endsWith("…")).toBe(true)
    expect(narrow.labels[0].full).toBe(labels[0])
  })

  test("one line is washed and ends in its value; lines that end apart are named there", () => {
    const one = layoutChart(chartOf({ type: "line", labels: ["a", "b", "c"], values: [1, 3, 2] }), 600)
    expect(one.lines).toHaveLength(1)
    expect(one.ends.map((end) => end.text)).toEqual(["2"])
    expect(one.legend).toBe(false)
    const two = layoutChart(
      chartOf({
        type: "line",
        labels: ["a", "b"],
        series: [
          { name: "Up", values: [1, 9] },
          { name: "Down", values: [9, 1] },
        ],
      }),
      600,
    )
    expect(two.ends.map((end) => end.text)).toEqual(["Up", "Down"])
    expect(two.legend).toBe(false)
  })

  test("lines that end together get a legend, not names pushed apart", () => {
    const layout = layoutChart(
      chartOf({
        type: "line",
        labels: ["a", "b"],
        series: [
          { name: "One", values: [1, 5] },
          { name: "Two", values: [9, 5.1] },
        ],
      }),
      600,
    )
    expect(layout.ends).toEqual([])
    expect(layout.legend).toBe(true)
  })

  test("a long line names only every few points", () => {
    const labels = Array.from({ length: 30 }, (_, index) => `Day ${index + 1}`)
    const layout = layoutChart(chartOf({ type: "line", labels, values: labels.map((_, index) => index) }), 500)
    const named = layout.labels.filter((label) => label.text.startsWith("Day"))
    expect(named.length).toBeLessThan(15)
    expect(named[0].text).toBe("Day 1")
  })

  test("a line far above zero leaves zero out; bars never do", () => {
    const line = layoutChart(chartOf({ type: "line", labels: ["a", "b"], values: [980, 1020] }), 600)
    expect(line.ticks[0].text).toBe("980")
    const bars = layoutChart(chartOf({ type: "bar", labels: ["a", "b"], values: [980, 1020] }), 600)
    expect(bars.ticks[0].text).toBe("0")
  })

  test("parts of a whole fill the width, with the share printed where it fits", () => {
    const chart = chartOf({ type: "pie", labels: ["Rent", "Food", "Fun"], values: [70, 28, 2] })
    const blocks = layoutShare(chart, 500)
    expect(blocks.map((block) => block.text)).toEqual(["70%", "28%", undefined])
    const last = blocks[2]
    expect(last.x + last.width).toBeCloseTo(500, 5)
    expect(blocks[1].x - (blocks[0].x + blocks[0].width)).toBeCloseTo(2, 5)
  })

  test("the same numbers as a table", () => {
    expect(tableOf(chartOf({ type: "pie", labels: ["Rent", "Food"], values: [750, 250], unit: "$" }))).toEqual({
      header: ["", "Value", "Share"],
      rows: [
        ["Rent", "$750", "75%"],
        ["Food", "$250", "25%"],
      ],
    })
    expect(
      tableOf(
        chartOf({
          labels: ["A", "B"],
          series: [
            { name: "x", values: [1, 3] },
            { name: "y", values: [2, null] },
          ],
          xLabel: "Model",
        }),
      ),
    ).toEqual({
      header: ["Model", "x", "y"],
      rows: [
        ["A", "1", "2"],
        ["B", "3", ""],
      ],
    })
  })
})
