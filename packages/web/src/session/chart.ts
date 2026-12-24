// A chart written in a reply: a `chart` block holding a few numbers as JSON becomes a picture of them in the
// conversation. This file is the arithmetic: reading what a model wrote, however loosely, and working out where
// every bar, line and label goes. Drawing is in `chart-draw.ts`.
//
// The forms are deliberately few. Bars compare amounts, a line shows change, and parts of a whole are one
// segmented bar. A request for a pie is answered with the segmented bar, or with ranked bars when there are many
// parts, because lengths on one baseline are read more exactly than angles.

export type ChartKind = "bar" | "line" | "share"

export type Series = { readonly name: string; readonly values: readonly (number | undefined)[] }

export type Chart = {
  readonly kind: ChartKind
  readonly title?: string
  readonly labels: readonly string[]
  readonly series: readonly Series[]
  /** What the numbers count: "h", "%", "$". A currency sign goes before the number. */
  readonly unit?: string
  /** What the labels along the bottom are, when the model said. */
  readonly axis?: string
  /** Bars that must lie on their side: ranked parts of a whole. */
  readonly ranked?: boolean
}

/** The most series one chart shows: every one needs a colour that can be told from its neighbours. */
export const MOST_SERIES = 8
const MOST_LABELS = 60
/** Parts of a whole are one bar up to this many, and ranked bars beyond it. */
const MOST_PARTS = 6

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const word = (value: unknown) =>
  typeof value === "string" ? value.trim() : typeof value === "number" && Number.isFinite(value) ? String(value) : ""

/** The first of several places a name may have been written. */
const first = (...values: unknown[]) => values.map(word).find(Boolean) ?? ""

/** A number, also when written as text: "1,200", "45%", "$3.5". */
function amount(value: unknown) {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined
  if (typeof value !== "string") return undefined
  const cleaned = value.replace(/[,\s$€£¥₹%]/g, "")
  const read = cleaned === "" ? Number.NaN : Number(cleaned)
  return Number.isFinite(read) ? read : undefined
}

const list = (value: unknown) => (Array.isArray(value) ? value : undefined)

/** "chart", or the kind of chart, on a line of its own before the numbers. */
const OPENING = /^\s*(chart|bar|column|line|area|pie|donut|doughnut)(?:[ \t]+chart)?[ \t]*:?[ \t]*\n/i

/** Whether a piece of text is a JSON value as it stands. */
const parses = (text: string) => {
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

/** `key: value` on a line each, with no braces around them, made into the object it stands for. */
const braced = (source: string) =>
  `{${source
    .split("\n")
    .map((line) => line.trim().replace(/,$/, ""))
    .filter(Boolean)
    .map((line) => {
      const pair = /^["']?([\w -]+?)["']?\s*:\s*(.+)$/.exec(line)
      if (!pair) return line
      // A title written bare, with no quotes round it, is still a title.
      const value = parses(pair[2]) || /^[[{'"]/.test(pair[2]) ? pair[2] : JSON.stringify(pair[2])
      return `${JSON.stringify(pair[1])}: ${value}`
    })
    .join(",")}}`

/**
 * JSON as a small model writes it: a comment here, a trailing comma there, single quotes now and then, the word
 * "chart" on a line of its own before it, or the braces left off altogether.
 */
function loose(written: string): unknown {
  const opening = OPENING.exec(written)
  const body = opening ? written.slice(opening[0].length) : written
  const kind = opening && opening[1].toLowerCase() !== "chart" ? `type: ${opening[1]}\n` : ""
  const source = /^\s*[{[]/.test(body) ? body : braced(kind + body)
  const attempts = [
    source,
    source.replace(/^\s*\/\/.*$/gm, "").replace(/,\s*([}\]])/g, "$1"),
    source
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/,\s*([}\]])/g, "$1")
      .replace(/'/g, '"')
      .replace(/([{,]\s*)([A-Za-z_][\w-]*)\s*:/g, '$1"$2":'),
  ]
  const state: { value?: unknown; done: boolean } = { done: false }
  attempts.forEach((text) => {
    if (state.done) return
    try {
      state.value = JSON.parse(text)
      state.done = true
    } catch {
      // The next, more forgiving reading is tried.
    }
  })
  return state.done ? state.value : undefined
}

/**
 * Whether a block that was labelled as something else is really a chart: it opens with "chart" or the kind of
 * chart on a line of its own, and names its numbers the way a chart does. A Mermaid pie opens with "pie" too,
 * but writes `"Dogs" : 3`, never `values:`.
 */
export const saysChart = (source: string) =>
  OPENING.test(source) && /^\s*["']?(series|values|labels|datasets|data)["']?\s*:/im.test(source)

/** Units a model spells out, as the sign a reader expects beside a number. */
const UNITS: Record<string, string> = {
  dollars: "$",
  usd: "$",
  euros: "€",
  eur: "€",
  pounds: "£",
  gbp: "£",
  rupees: "₹",
  inr: "₹",
  yen: "¥",
  percent: "%",
  percentage: "%",
}

const KINDS: Record<string, ChartKind> = {
  bar: "bar",
  bars: "bar",
  column: "bar",
  columns: "bar",
  histogram: "bar",
  line: "line",
  lines: "line",
  area: "line",
  trend: "line",
  share: "share",
  parts: "share",
  pie: "share",
  donut: "share",
  doughnut: "share",
}

/**
 * The chart a block describes, or why it cannot be drawn. Several ways of writing the same thing are read:
 * `labels` with `series` (each a `name` and `values`), a single `values`, a list of `{label, value}`, and the
 * shape Chart.js uses, which models know well.
 */
export function readChart(source: string): { chart?: Chart; error?: string } {
  const written = loose(source.trim())
  if (!isRecord(written)) return { error: "The chart's numbers are not written as JSON." }
  // Names are matched whatever their case and joins: xAxis, x_axis and "x axis" are one name.
  const plain = (record: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(record).map(([name, value]) => [name.toLowerCase().replace(/[\s_-]/g, ""), value]),
    )
  const spec = plain(written)
  const data = isRecord(spec.data) ? plain(spec.data) : {}
  const across = isRecord(spec.xaxis) ? plain(spec.xaxis) : {}
  const up = isRecord(spec.yaxis) ? plain(spec.yaxis) : {}
  const kind =
    KINDS[
      word(spec.type ?? spec.kind ?? spec.chart)
        .toLowerCase()
        .replace(/\s*chart$/, "")
    ] ?? "bar"
  const points = (list(spec.data) ?? list(spec.points) ?? list(spec.items) ?? []).filter(isRecord).map(plain)
  const fromPoints = points.length > 0
  const labels = (
    fromPoints
      ? points.map((point) => word(point.label ?? point.name ?? point.x ?? point.category))
      : (
          list(spec.labels) ??
          list(spec.x) ??
          list(spec.categories) ??
          list(spec.xaxis) ??
          list(across.categories) ??
          list(across.labels) ??
          list(across.data) ??
          list(data.labels) ??
          []
        ).map(word)
  ).slice(0, MOST_LABELS)
  const lone = list(spec.values) ?? list(spec.y) ?? (Array.isArray(spec.data) && !fromPoints ? spec.data : undefined)
  const given = (list(spec.series) ?? list(spec.datasets) ?? list(data.datasets) ?? []).filter(isRecord).map(plain)
  const series: Series[] = fromPoints
    ? [{ name: word(spec.name), values: points.map((point) => amount(point.value ?? point.y ?? point.amount)) }]
    : given.length > 0
      ? given.map((item, index) => ({
          name: word(item.name ?? item.label) || `Series ${index + 1}`,
          values: (list(item.values) ?? list(item.data) ?? list(item.y) ?? []).map(amount),
        }))
      : lone
        ? [{ name: word(spec.name), values: lone.map(amount) }]
        : []
  const length = Math.min(MOST_LABELS, Math.max(labels.length, ...series.map((item) => item.values.length), 0))
  const filled = series
    .map((item) => ({ ...item, values: Array.from({ length }, (_, index) => item.values[index]) }))
    .filter((item) => item.values.some((value) => value !== undefined))
    .slice(0, kind === "share" ? 1 : MOST_SERIES)
  if (length === 0 || filled.length === 0) return { error: "The chart has no numbers in it." }
  const title = word(isRecord(spec.title) ? plain(spec.title).text : spec.title)
  const unit = first(spec.unit, spec.units, spec.yaxis, spec.ylabel, up.title, up.label, up.unit)
  const base = {
    title: title || undefined,
    labels: Array.from({ length }, (_, index) => labels[index] || String(index + 1)),
    unit: UNITS[unit.toLowerCase()] ?? (unit || undefined),
    axis: first(spec.xlabel, spec.xtitle, spec.axis, spec.xaxis, across.title, across.label) || undefined,
  }
  if (kind !== "share") return { chart: { ...base, kind, series: filled } }
  const parts = base.labels
    .map((label, index) => ({ label, value: filled[0].values[index] ?? 0 }))
    .filter((part) => part.value > 0)
  if (parts.length === 0) return { error: "Parts of a whole need amounts above zero." }
  if (parts.length <= MOST_PARTS)
    return {
      chart: {
        ...base,
        kind,
        labels: parts.map((part) => part.label),
        series: [{ name: filled[0].name, values: parts.map((part) => part.value) }],
      },
    }
  // Many parts are compared more easily as bars on one baseline, largest first.
  const ranked = parts.toSorted((a, b) => b.value - a.value)
  return {
    chart: {
      ...base,
      kind: "bar",
      ranked: true,
      labels: ranked.map((part) => part.label),
      series: [{ name: filled[0].name, values: ranked.map((part) => part.value) }],
    },
  }
}

const CURRENCY = /^[$€£¥₹]$/

/** A value as a reader wants it: grouped digits, at most two decimals, and its unit. */
export function formatValue(value: number, unit?: string, compact = false) {
  const digits = new Intl.NumberFormat("en", {
    maximumFractionDigits: compact ? 1 : 2,
    notation: compact ? "compact" : "standard",
  }).format(value)
  if (!unit) return digits
  if (CURRENCY.test(unit)) return value < 0 ? `-${unit}${digits.replace(/^-/, "")}` : `${unit}${digits}`
  return unit === "%" || unit.length === 1 ? `${digits}${unit}` : `${digits} ${unit}`
}

/**
 * A unit short enough to repeat on every step of an axis: a sign or a letter. A word such as "hours" is said
 * once, beside the values, and the axis keeps to bare numbers.
 */
const onAxis = (unit?: string) => (unit && unit.length <= 2 ? unit : undefined)

/** Round numbers that span the data: the ends of the axis and the steps between. */
export function niceScale(min: number, max: number, steps = 5) {
  const span = max - min || Math.abs(max) || 1
  const raw = span / steps
  const power = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map((times) => times * power).find((size) => size >= raw * 0.999) ?? 10 * power
  const low = Math.floor(min / step + 1e-9) * step
  const high = Math.ceil(max / step - 1e-9) * step
  const count = Math.round((high - low) / step)
  const ticks = Array.from({ length: count + 1 }, (_, index) => Number((low + index * step).toPrecision(12)))
  return { low, high: high === low ? low + step : high, ticks }
}

export type Measure = (text: string, size?: number) => number

/** A fair guess at how wide a line of text is, for when there is no screen to measure on. */
export const guessWidth: Measure = (text, size = 12) => text.length * size * 0.56

export type Bar = {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly series: number
  readonly index: number
  /** The side the amount grows towards, which is the rounded one. */
  readonly end: "up" | "down" | "right" | "left"
}

export type Text = {
  readonly x: number
  readonly y: number
  readonly text: string
  readonly anchor: "start" | "middle" | "end"
  /** The full text, when what is shown had to be cut. */
  readonly full?: string
}

export type Line = { readonly series: number; readonly points: readonly { x: number; y: number; index: number }[] }

export type Layout = {
  readonly width: number
  readonly height: number
  readonly grid: readonly { x1: number; y1: number; x2: number; y2: number }[]
  readonly baseline?: { x1: number; y1: number; x2: number; y2: number }
  /** Axis text, in the quiet ink. */
  readonly ticks: readonly Text[]
  /** Category names and values written beside marks, in the strong ink. */
  readonly labels: readonly Text[]
  readonly bars: readonly Bar[]
  readonly lines: readonly Line[]
  /** Series named at the end of their lines. With these there is no legend. */
  readonly ends: readonly Text[]
  /** One area to a category: where a pointer shows that category's values. */
  readonly hits: readonly { x: number; y: number; width: number; height: number; index: number }[]
  readonly legend: boolean
  readonly sideways: boolean
}

const cut = (text: string, room: number, measure: Measure): string => {
  if (measure(text) <= room) return text
  const keep = Math.max(1, Math.floor((text.length * room) / measure(text)) - 1)
  return `${text.slice(0, keep).trimEnd()}…`
}

const extent = (chart: Chart) => {
  const all = chart.series.flatMap((item) => item.values.flatMap((value) => (value === undefined ? [] : [value])))
  return { min: Math.min(...all), max: Math.max(...all) }
}

/** Bars lying on their side: one row to a category, its name on the left, so long names can be read. */
function sideways(chart: Chart, width: number, measure: Measure): Layout {
  const { min, max } = extent(chart)
  const scale = niceScale(Math.min(0, min), Math.max(0, max))
  const many = chart.series.length > 1
  const compact = Math.max(Math.abs(scale.low), Math.abs(scale.high)) >= 10_000
  const thick = many ? 12 : 16
  const row = many ? chart.series.length * thick + (chart.series.length - 1) * 2 + 14 : 30
  const named = Math.min(Math.max(...chart.labels.map((label) => measure(label))) + 10, width * 0.38)
  const tips = many
    ? []
    : chart.series[0].values.map((value) => (value === undefined ? "" : formatValue(value, chart.unit)))
  const tip = many ? 0 : Math.max(...tips.map((text) => measure(text))) + 8
  const top = 6
  const bottom = many ? 24 : 6
  const x0 = named
  const x1 = Math.max(x0 + 40, width - Math.max(tip, 12))
  const at = (value: number) => x0 + ((value - scale.low) / (scale.high - scale.low)) * (x1 - x0)
  const zero = at(0)
  const height = top + chart.labels.length * row + bottom
  const bars = chart.labels.flatMap((_, index) =>
    chart.series.flatMap((item, series): Bar[] => {
      const value = item.values[index]
      if (value === undefined) return []
      const y = top + index * row + (row - (chart.series.length * thick + (chart.series.length - 1) * 2)) / 2
      const from = Math.min(zero, at(value))
      return [
        {
          x: from,
          y: y + series * (thick + 2),
          width: Math.max(Math.abs(at(value) - zero), 1),
          height: thick,
          series,
          index,
          end: value < 0 ? "left" : "right",
        },
      ]
    }),
  )
  return {
    width,
    height,
    sideways: true,
    legend: many,
    grid: many
      ? scale.ticks
          .filter((tick) => tick !== 0)
          .map((tick) => ({ x1: at(tick), y1: top, x2: at(tick), y2: height - bottom }))
      : [],
    baseline: { x1: zero, y1: top, x2: zero, y2: height - bottom },
    ticks: many
      ? scale.ticks.map((tick) => ({
          x: at(tick),
          y: height - 8,
          text: formatValue(tick, onAxis(chart.unit), compact),
          anchor: "middle" as const,
        }))
      : [],
    labels: [
      ...chart.labels.map((label, index) => ({
        x: named - 10,
        y: top + index * row + row / 2 + 4,
        text: cut(label, named - 12, measure),
        full: label,
        anchor: "end" as const,
      })),
      ...bars.flatMap((bar) =>
        many || !tips[bar.index]
          ? []
          : [
              {
                x: bar.end === "right" ? bar.x + bar.width + 6 : bar.x - 6,
                y: bar.y + bar.height / 2 + 4,
                text: tips[bar.index],
                anchor: bar.end === "right" ? ("start" as const) : ("end" as const),
              },
            ],
      ),
    ],
    bars,
    lines: [],
    ends: [],
    hits: chart.labels.map((_, index) => ({ x: 0, y: top + index * row, width, height: row, index })),
  }
}

/**
 * Where everything in a bar or line chart goes, for a picture `width` wide. Bars stand upright while their
 * names fit under them and lie on their side when they do not.
 */
export function layoutChart(chart: Chart, width: number, measure: Measure = guessWidth): Layout {
  const count = chart.labels.length
  const widest = Math.max(...chart.labels.map((label) => measure(label)))
  if (chart.kind === "bar" && (chart.ranked || widest + 8 > (width - 60) / count))
    return sideways(chart, width, measure)
  const { min, max } = extent(chart)
  const bars = chart.kind === "bar"
  // Bars are lengths, so they start at zero. A line may leave zero out when the values sit far above it.
  const floor = bars || (min >= 0 && min <= max * 0.6) ? Math.min(0, min) : min
  const scale = niceScale(floor, bars ? Math.max(0, max) : max)
  const compact = Math.max(Math.abs(scale.low), Math.abs(scale.high)) >= 10_000
  const marks = scale.ticks.map((tick) => formatValue(tick, onAxis(chart.unit), compact))
  const many = chart.series.length > 1
  const last = (item: Series) => item.values.findLastIndex((value) => value !== undefined)
  const height = 280
  const top = 18
  const bottom = chart.axis ? 46 : 28
  const left = Math.max(...marks.map((text) => measure(text))) + 12
  const yAt = (value: number, y0 = top, y1 = height - bottom) =>
    y1 - ((value - scale.low) / (scale.high - scale.low)) * (y1 - y0)
  // Lines are named at their ends when the ends sit apart; otherwise a legend names them.
  const endsAt = chart.series.map((item) => yAt(item.values[last(item)] ?? 0)).toSorted((a, b) => a - b)
  const apart = endsAt.every((y, index) => index === 0 || y - endsAt[index - 1] >= 15)
  const endText = (item: Series) => (many ? item.name : formatValue(item.values[last(item)] ?? 0, chart.unit, compact))
  const endRoom = Math.max(...chart.series.map((item) => measure(endText(item)))) + 14
  const named = !bars && chart.series.length <= 4 && apart && endRoom <= width * 0.3
  const right = named ? endRoom : 14
  const x0 = left
  const x1 = width - right
  const band = (x1 - x0) / count
  const xAt = (index: number) => x0 + band * (index + 0.5)
  const thick = Math.max(2, Math.min(24, (band * 0.72 - (chart.series.length - 1) * 2) / chart.series.length))
  const group = chart.series.length * thick + (chart.series.length - 1) * 2
  const zero = yAt(Math.max(scale.low, Math.min(0, scale.high)))
  const drawn: Bar[] = bars
    ? chart.labels.flatMap((_, index) =>
        chart.series.flatMap((item, series): Bar[] => {
          const value = item.values[index]
          if (value === undefined) return []
          const y = yAt(value)
          return [
            {
              x: x0 + index * band + (band - group) / 2 + series * (thick + 2),
              y: Math.min(y, zero),
              width: thick,
              height: Math.max(Math.abs(zero - y), 1),
              series,
              index,
              end: value < 0 ? "down" : "up",
            },
          ]
        }),
      )
    : []
  // Names under the plot: every one for bars, every few for a long line so they never run together.
  const every = Math.max(1, Math.ceil((widest + 10) / band))
  const caps = chart.series[0].values.map((value) =>
    value === undefined ? "" : formatValue(value, chart.unit, compact),
  )
  const capped = bars && !many && count <= 12 && caps.every((text) => measure(text) <= band - 2)
  return {
    width,
    height,
    sideways: false,
    legend: many && !named,
    grid: scale.ticks
      .filter((tick) => !(tick === 0 && scale.low <= 0))
      .map((tick) => ({ x1: x0, y1: yAt(tick), x2: x1, y2: yAt(tick) })),
    baseline: { x1: x0, y1: zero, x2: x1, y2: zero },
    ticks: [
      ...scale.ticks.map((tick, index) => ({
        x: x0 - 8,
        y: yAt(tick) + 4,
        text: marks[index],
        anchor: "end" as const,
      })),
      ...(chart.axis ? [{ x: (x0 + x1) / 2, y: height - 6, text: chart.axis, anchor: "middle" as const }] : []),
    ],
    labels: [
      ...chart.labels.flatMap((label, index) =>
        index % every === 0 ? [{ x: xAt(index), y: height - bottom + 17, text: label, anchor: "middle" as const }] : [],
      ),
      ...(capped
        ? drawn.map((bar) => ({
            x: bar.x + bar.width / 2,
            y: bar.end === "up" ? bar.y - 5 : bar.y + bar.height + 13,
            text: caps[bar.index],
            anchor: "middle" as const,
          }))
        : []),
    ],
    bars: drawn,
    lines: bars
      ? []
      : chart.series.map((item, series) => ({
          series,
          points: item.values.flatMap((value, index) =>
            value === undefined ? [] : [{ x: xAt(index), y: yAt(value), index }],
          ),
        })),
    ends: named
      ? chart.series.map((item) => ({
          x: xAt(last(item)) + 9,
          y: yAt(item.values[last(item)] ?? 0) + 4,
          text: endText(item),
          anchor: "start" as const,
        }))
      : [],
    hits: chart.labels.map((_, index) => ({
      x: x0 + index * band,
      y: top,
      width: band,
      height: height - bottom - top,
      index,
    })),
  }
}

export type Block = {
  readonly x: number
  readonly width: number
  readonly index: number
  /** The share printed on the block, when it fits. */
  readonly text?: string
}

/** Parts of a whole as one bar: each block as wide as its share, with a small gap between neighbours. */
export function layoutShare(chart: Chart, width: number, measure: Measure = guessWidth): Block[] {
  const values = chart.series[0].values.map((value) => value ?? 0)
  const total = values.reduce((sum, value) => sum + value, 0)
  const room = width - (values.length - 1) * 2
  const state = { x: 0 }
  return values.map((value, index) => {
    const wide = (value / total) * room
    const share = `${Math.round((value / total) * 100)}%`
    const block = { x: state.x, width: wide, index, text: measure(share, 12) + 16 <= wide ? share : undefined }
    state.x += wide + 2
    return block
  })
}

/** The numbers as a table, for anyone who would sooner read them. */
export function tableOf(chart: Chart) {
  const total =
    chart.kind === "share" ? chart.series[0].values.reduce<number>((sum, value) => sum + (value ?? 0), 0) : 0
  return {
    header: [
      chart.axis ?? "",
      ...chart.series.map((item) => item.name || (chart.unit && chart.unit.length > 1 ? chart.unit : "Value")),
      ...(chart.kind === "share" ? ["Share"] : []),
    ],
    rows: chart.labels.map((label, index) => [
      label,
      ...chart.series.map((item) =>
        item.values[index] === undefined ? "" : formatValue(item.values[index], chart.unit),
      ),
      ...(chart.kind === "share" ? [`${Math.round(((chart.series[0].values[index] ?? 0) / total) * 100)}%`] : []),
    ]),
  }
}
