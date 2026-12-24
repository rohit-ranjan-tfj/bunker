// Draws a chart into the page: the picture, a read-out that follows the pointer, a legend when there is more
// than one series, and the same numbers as a table one click away. Where things go is worked out in `chart.ts`.
//
// Every name and number here comes from a model's reply, so text is only ever set as text, never as markup.

import {
  formatValue,
  layoutChart,
  layoutShare,
  readChart,
  tableOf,
  type Bar,
  type Chart,
  type Layout,
  type Measure,
} from "./chart"

const SVG = "http://www.w3.org/2000/svg"

function shape(name: string, attributes: Record<string, string | number>, text?: string) {
  const element = document.createElementNS(SVG, name)
  Object.entries(attributes).forEach(([key, value]) =>
    element.setAttribute(key, typeof value === "number" ? String(Math.round(value * 100) / 100) : value),
  )
  if (text !== undefined) element.textContent = text
  return element
}

function block(tag: string, className: string, text?: string) {
  const element = document.createElement(tag)
  element.className = className
  if (text !== undefined) element.textContent = text
  return element
}

const canvas: { context?: CanvasRenderingContext2D | null } = {}

/** How wide a line of text is in the conversation's own typeface. */
function measured(family: string): Measure {
  canvas.context ??= document.createElement("canvas").getContext("2d")
  const context = canvas.context
  return (text, size = 12) => {
    if (!context) return text.length * size * 0.56
    context.font = `${size}px ${family}`
    return context.measureText(text).width
  }
}

/** A bar with its growing end rounded and its other end square on the baseline. */
function barPath(bar: Bar) {
  const r = Math.min(4, bar.width / 2, bar.height / 2)
  const { x, y, width: w, height: h } = bar
  if (bar.end === "up")
    return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`
  if (bar.end === "down")
    return `M${x},${y}V${y + h - r}Q${x},${y + h} ${x + r},${y + h}H${x + w - r}Q${x + w},${y + h} ${x + w},${y + h - r}V${y}Z`
  if (bar.end === "right")
    return `M${x},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h - r}Q${x + w},${y + h} ${x + w - r},${y + h}H${x}Z`
  return `M${x + w},${y}H${x + r}Q${x},${y} ${x},${y + r}V${y + h - r}Q${x},${y + h} ${x + r},${y + h}H${x + w}Z`
}

const hue = (series: number) => `var(--bk-series-${(series % 8) + 1})`

function key(series: number, line: boolean) {
  const mark = block("i", "bk-chart-key")
  mark.dataset.line = line ? "true" : "false"
  mark.style.background = hue(series)
  return mark
}

/** The values of one category, as rows of the read-out: the number first, then what it measures. */
function readout(tip: HTMLElement, chart: Chart, index: number) {
  tip.replaceChildren(block("div", "bk-chart-tip-title", chart.labels[index]))
  const total =
    chart.kind === "share" ? chart.series[0].values.reduce<number>((sum, value) => sum + (value ?? 0), 0) : 0
  chart.series.forEach((item, series) => {
    const value = item.values[index]
    if (value === undefined) return
    const row = block("div", "bk-chart-tip-row")
    if (chart.series.length > 1) row.append(key(series, true))
    row.append(block("strong", "", formatValue(value, chart.unit)))
    if (chart.kind === "share") row.append(block("span", "", `${Math.round((value / total) * 100)}% of the whole`))
    if (chart.series.length > 1) row.append(block("span", "", item.name))
    tip.append(row)
  })
}

/** Puts the read-out beside a point of the figure, flipped to the other side near the right edge. */
function place(tip: HTMLElement, figure: HTMLElement, x: number, y: number) {
  tip.hidden = false
  const room = figure.clientWidth
  const wide = tip.offsetWidth
  tip.style.left = `${Math.max(0, x + 14 + wide > room ? x - 14 - wide : x + 14)}px`
  tip.style.top = `${Math.max(0, y - tip.offsetHeight / 2)}px`
}

function plot(chart: Chart, layout: Layout, tip: HTMLElement, figure: HTMLElement) {
  const svg = shape("svg", {
    viewBox: `0 0 ${layout.width} ${layout.height}`,
    width: layout.width,
    height: layout.height,
  })
  svg.setAttribute("class", "bk-chart-plot")
  svg.setAttribute("aria-hidden", "true")
  layout.grid.forEach((line) => svg.append(shape("line", { ...line, class: "bk-chart-grid" })))
  layout.bars.forEach((bar) => {
    const mark = shape("path", {
      d: barPath(bar),
      fill: hue(chart.series.length > 1 ? bar.series : 0),
      class: "bk-chart-bar",
    })
    mark.dataset.index = String(bar.index)
    svg.append(mark)
  })
  if (layout.baseline) svg.append(shape("line", { ...layout.baseline, class: "bk-chart-baseline" }))
  const cross = shape("line", { x1: 0, y1: 0, x2: 0, y2: 0, class: "bk-chart-cross" })
  const dots = shape("g", {})
  if (layout.lines.length > 0) svg.append(cross)
  layout.lines.forEach((line) => {
    const path = line.points.map((point, index) => `${index === 0 ? "M" : "L"}${point.x},${point.y}`).join("")
    const first = line.points[0]
    const last = line.points.at(-1)
    if (!first || !last) return
    // One series alone gets a faint wash under it; several would only muddy each other.
    if (layout.lines.length === 1 && layout.baseline)
      svg.append(
        shape("path", {
          d: `${path}L${last.x},${layout.baseline.y1}L${first.x},${layout.baseline.y1}Z`,
          fill: hue(line.series),
          class: "bk-chart-wash",
        }),
      )
    svg.append(shape("path", { d: path, stroke: hue(line.series), class: "bk-chart-line" }))
    svg.append(shape("circle", { cx: last.x, cy: last.y, r: 4, fill: hue(line.series), class: "bk-chart-dot" }))
  })
  svg.append(dots)
  layout.ticks.forEach((tick) =>
    svg.append(shape("text", { x: tick.x, y: tick.y, "text-anchor": tick.anchor, class: "bk-chart-tick" }, tick.text)),
  )
  ;[...layout.labels, ...layout.ends].forEach((label) => {
    const text = shape(
      "text",
      { x: label.x, y: label.y, "text-anchor": label.anchor, class: "bk-chart-label" },
      label.text,
    )
    if (label.full && label.full !== label.text) text.append(shape("title", {}, label.full))
    svg.append(text)
  })
  // The whole column or row answers the pointer, so nobody has to aim at a thin mark.
  layout.hits.forEach((hit) => {
    const area = shape("rect", { x: hit.x, y: hit.y, width: hit.width, height: hit.height, class: "bk-chart-hit" })
    const show = () => {
      readout(tip, chart, hit.index)
      svg.querySelectorAll<SVGElement>(".bk-chart-bar").forEach((bar) => {
        bar.dataset.dim = bar.dataset.index === String(hit.index) ? "false" : "true"
      })
      dots.replaceChildren()
      const points = layout.lines.flatMap((line) =>
        line.points.filter((point) => point.index === hit.index).map((point) => ({ ...point, series: line.series })),
      )
      if (points.length > 0) {
        cross.setAttribute("x1", String(points[0].x))
        cross.setAttribute("x2", String(points[0].x))
        cross.setAttribute("y1", String(hit.y))
        cross.setAttribute("y2", String(hit.y + hit.height))
        cross.dataset.shown = "true"
        points.forEach((point) =>
          dots.append(
            shape("circle", { cx: point.x, cy: point.y, r: 4, fill: hue(point.series), class: "bk-chart-dot" }),
          ),
        )
      }
      const box = svg.getBoundingClientRect()
      const frame = figure.getBoundingClientRect()
      const scale = box.width / layout.width || 1
      const anchor = layout.sideways ? hit.x + hit.width * 0.55 : hit.x + hit.width / 2
      place(tip, figure, box.left - frame.left + anchor * scale, box.top - frame.top + (hit.y + hit.height / 2) * scale)
    }
    const hide = () => {
      tip.hidden = true
      dots.replaceChildren()
      delete cross.dataset.shown
      svg.querySelectorAll<SVGElement>(".bk-chart-bar").forEach((bar) => delete bar.dataset.dim)
    }
    area.addEventListener("pointerenter", show)
    area.addEventListener("pointerleave", hide)
    svg.append(area)
  })
  return svg
}

/** Parts of a whole: one bar of blocks, each block's share printed on it where it fits, and the names below. */
function shares(chart: Chart, width: number, measure: Measure, tip: HTMLElement, figure: HTMLElement) {
  const bar = block("div", "bk-chart-shares")
  layoutShare(chart, width, measure).forEach((part) => {
    const piece = block("span", "bk-chart-share", part.text)
    piece.style.width = `${part.width}px`
    piece.style.background = hue(part.index)
    piece.dataset.slot = String((part.index % 8) + 1)
    piece.addEventListener("pointerenter", () => {
      readout(tip, chart, part.index)
      place(tip, figure, bar.offsetLeft + part.x + part.width / 2, bar.offsetTop + 44)
    })
    piece.addEventListener("pointerleave", () => {
      tip.hidden = true
    })
    bar.append(piece)
  })
  return bar
}

function legend(chart: Chart) {
  const list = block("div", "bk-chart-legend")
  const share = chart.kind === "share"
  const names = share ? chart.labels : chart.series.map((item) => item.name)
  names.forEach((name, index) => {
    const item = block("span", "bk-chart-legend-item")
    item.append(key(index, chart.kind === "line"), block("span", "", name))
    // The block prints the share, so the legend gives the amount.
    if (share)
      item.append(block("span", "bk-chart-legend-value", formatValue(chart.series[0].values[index] ?? 0, chart.unit)))
    list.append(item)
  })
  return list
}

function table(chart: Chart) {
  const data = tableOf(chart)
  const element = document.createElement("table")
  element.className = "bk-chart-table"
  const head = element.createTHead().insertRow()
  data.header.forEach((name) => head.append(block("th", "", name)))
  const body = element.createTBody()
  data.rows.forEach((cells) => {
    const row = body.insertRow()
    cells.forEach((cell) => row.insertCell().append(cell))
  })
  return element
}

/** In a sentence, for someone who cannot see the picture. */
function spoken(chart: Chart) {
  const what = chart.kind === "share" ? "Parts of a whole" : chart.kind === "line" ? "Line chart" : "Bar chart"
  const parts = chart.kind === "share" ? chart.labels : chart.series.map((item) => item.name).filter(Boolean)
  return `${what}${chart.title ? `: ${chart.title}` : ""}. ${chart.labels.length} values${parts.length > 0 ? ` for ${parts.join(", ")}` : ""}. The numbers are in the table under "Show data".`
}

/**
 * Draws the chart a block describes inside `element`, and draws it again when the space it has changes.
 * Gives back the button that shows the numbers as a table, for the caller to place, or why nothing was drawn.
 */
export function mountChart(element: HTMLElement, source: string): { toggle?: HTMLElement; error?: string } {
  const read = readChart(source)
  const chart = read.chart
  if (!chart) return { error: read.error }
  const figure = block("div", "bk-chart")
  figure.setAttribute("role", "img")
  figure.setAttribute("aria-label", spoken(chart))
  const tip = block("div", "bk-chart-tip")
  tip.hidden = true
  const body = block("div", "bk-chart-body")
  if (chart.title) figure.append(block("div", "bk-chart-title", chart.title))
  figure.append(body, tip)
  const data = table(chart)
  data.hidden = true
  const toggle = block("button", "bk-embed-toggle", "Show data")
  toggle.setAttribute("type", "button")
  toggle.addEventListener("click", () => {
    data.hidden = !data.hidden
    toggle.textContent = data.hidden ? "Show data" : "Hide data"
  })
  const drawn = { width: 0 }
  const draw = () => {
    const width = Math.floor(body.clientWidth)
    if (width < 120 || width === drawn.width) return
    drawn.width = width
    const measure = measured(getComputedStyle(figure).fontFamily || "sans-serif")
    tip.hidden = true
    if (chart.kind === "share") {
      body.replaceChildren(shares(chart, width, measure, tip, figure), legend(chart))
      return
    }
    const layout = layoutChart(chart, width, measure)
    body.replaceChildren(...(layout.legend ? [legend(chart)] : []), plot(chart, layout, tip, figure))
  }
  element.append(figure, data)
  const watcher = new ResizeObserver(() => requestAnimationFrame(draw))
  watcher.observe(body)
  draw()
  return { toggle }
}
