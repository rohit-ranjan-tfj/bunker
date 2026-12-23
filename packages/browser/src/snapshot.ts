// Turns Playwright's accessibility snapshot into the page text a small language model reads.
//
// Playwright's "ai" snapshot already computes roles and accessible names and gives each element a ref that
// `page.getByRef` resolves, so nothing is tagged here. What it lacks for this use: it prints the value of a
// password field, it lists the page top to bottom however far the model has scrolled, and its nested YAML spends
// many characters on structure. This renderer writes one flat line per meaningful node, the visible part of the
// page first, hides the value of fields only the user may fill in, and cuts the text at a limit.

import type { Box, FieldKind, SnapshotElement, Viewport } from "./types"

/** One node of `page.ariaSnapshotJSON({ mode: "ai", boxes: true })`. */
export type AriaNode = {
  readonly role: string
  readonly name?: string
  /** The node's text when that is its only child. For a text field: its value. */
  readonly text?: string
  readonly children?: readonly (AriaNode | string)[]
  readonly ref?: string
  readonly cursor?: string
  readonly box?: Box
  readonly checked?: boolean | "mixed"
  readonly disabled?: boolean
  readonly expanded?: boolean
  readonly active?: boolean
  readonly selected?: boolean
  readonly pressed?: boolean | "mixed"
  readonly level?: number
  readonly placeholder?: string
}

type Zone = "visible" | "below" | "above"
type Line = { readonly text: string; readonly zone: Zone; readonly element?: SnapshotElement }
type Context = {
  readonly viewport: Viewport
  readonly sensitive: ReadonlyMap<string, FieldKind>
  readonly zone: Zone
  /** Set inside a heading that holds a link, so the link's line still reads as a heading. */
  readonly prefix: string
}

const CONTROLS = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "treeitem",
])
/** Controls that hold typed text, and so may be a password, code or card field. */
const FIELDS = new Set(["textbox", "searchbox", "spinbutton", "combobox"])
const TOGGLES = new Set(["checkbox", "radio", "switch", "menuitemcheckbox", "menuitemradio"])
const NAME_LIMIT = 80
const TEXT_LIMIT = 240
const OPTION_LIMIT = 12

/** Refs of the fields whose kind the session has to look up in the page before rendering. */
export function fieldRefs(nodes: readonly (AriaNode | string)[]): string[] {
  return nodes.flatMap((node) => {
    if (typeof node === "string") return []
    return [...(node.ref && FIELDS.has(node.role) ? [node.ref] : []), ...fieldRefs(node.children ?? [])]
  })
}

export function render(input: {
  nodes: readonly (AriaNode | string)[]
  viewport: Viewport
  sensitive: ReadonlyMap<string, FieldKind>
  limit: number
}): { text: string; elements: SnapshotElement[]; truncated: boolean } {
  const all = input.nodes.flatMap((node) =>
    walk(node, { viewport: input.viewport, sensitive: input.sensitive, zone: "visible", prefix: "" }),
  )
  const below = all.filter((line) => line.zone === "below")
  const above = all.filter((line) => line.zone === "above")
  const ordered = [
    ...all.filter((line) => line.zone === "visible").map((line) => line.text),
    ...(below.length
      ? ["--- below the visible part: scroll down to see it ---", ...below.map((line) => line.text)]
      : []),
    ...(above.length ? ["--- above the visible part: scroll up to see it ---", ...above.map((line) => line.text)] : []),
  ]
  // Whole lines only: half a line could show a ref without its label.
  const used = { characters: -1 }
  const kept = ordered.filter((line) => (used.characters += line.length + 1) <= input.limit).length
  const truncated = kept < ordered.length
  return {
    text: truncated
      ? [...ordered.slice(0, kept), `(cut here: ${ordered.length - kept} more lines are not shown)`].join("\n")
      : ordered.join("\n"),
    elements: all.flatMap((line) => (line.element ? [line.element] : [])),
    truncated,
  }
}

/** How an element is named in messages: `button "Search"`. */
export function label(element: Pick<SnapshotElement, "role" | "name">) {
  return element.name ? `${element.role} "${element.name}"` : element.role
}

function walk(node: AriaNode | string, parent: Context): Line[] {
  if (typeof node === "string") {
    const text = clip(node, TEXT_LIMIT)
    return text ? [{ text: parent.prefix + text, zone: parent.zone }] : []
  }
  const context = {
    ...parent,
    zone: node.box && node.box.width > 0 && node.box.height > 0 ? zoneOf(node.box, parent.viewport) : parent.zone,
  }
  const children = node.children ?? (node.text ? [node.text] : [])
  const nested = children.some(holdsControl)
  if (isControl(node)) {
    // A clickable block that wraps real controls is skipped unless it has a name of its own: its controls follow.
    const leaf = CONTROLS.has(node.role) || !nested
    if (!leaf && !node.name) return descend(children, context)
    const line = controlLine(node, context, leaf)
    return leaf ? [line] : [line, ...descend(children, context)]
  }
  if (node.role === "heading") {
    const marks = "#".repeat(Math.min(Math.max(node.level ?? 1, 1), 3)) + " "
    if (nested) return descend(children, { ...context, prefix: marks })
    const text = clip(node.name || flatten(node), TEXT_LIMIT)
    return text ? [{ text: marks + text, zone: context.zone }] : []
  }
  if (node.role === "img")
    return node.name ? [{ text: `${context.prefix}image "${clip(node.name, NAME_LIMIT)}"`, zone: context.zone }] : []
  if (node.role === "row" && !nested) {
    const cells = children.map(flatten).filter(Boolean).join(" | ")
    return cells ? [{ text: context.prefix + clip(cells, TEXT_LIMIT), zone: context.zone }] : []
  }
  if (node.role === "dialog" || node.role === "alertdialog" || node.role === "alert")
    return [
      { text: `(${node.role}${node.name ? ` "${clip(node.name, NAME_LIMIT)}"` : ""})`, zone: context.zone },
      ...descend(children, context),
    ]
  if (node.role === "listitem" && !nested) {
    const text = clip(flatten(node), TEXT_LIMIT)
    return text ? [{ text: `${context.prefix}- ${text}`, zone: context.zone }] : []
  }
  return descend(children, context)
}

function descend(children: readonly (AriaNode | string)[], context: Context): Line[] {
  // A label's text sits beside its field and says the same as the field's name: print it once.
  const names = new Set(
    children.flatMap((child) => (typeof child !== "string" && isControl(child) && child.name ? [child.name] : [])),
  )
  return children
    .filter((child) => typeof child !== "string" || !names.has(child.trim()))
    .flatMap((child) => walk(child, context))
}

function controlLine(node: AriaNode, context: Context, leaf: boolean): Line {
  const role = CONTROLS.has(node.role) ? node.role : "clickable"
  const sensitive = node.ref ? context.sensitive.get(node.ref) : undefined
  const options = (node.children ?? []).flatMap((child) =>
    typeof child !== "string" && child.role === "option" ? [child] : [],
  )
  const value = sensitive
    ? "(hidden)"
    : !FIELDS.has(node.role)
      ? undefined
      : options.length
        ? options.find((option) => option.selected)?.name
        : node.text || undefined
  const name = clip(node.name || node.placeholder || (leaf && !FIELDS.has(node.role) ? flatten(node) : ""), NAME_LIMIT)
  const element: SnapshotElement = {
    ref: node.ref ?? "",
    role,
    name,
    value,
    checked: TOGGLES.has(node.role) ? (node.checked ?? false) : undefined,
    disabled: node.disabled || undefined,
    visible: context.zone === "visible",
    sensitive,
    box: node.box ?? { x: 0, y: 0, width: 0, height: 0 },
  }
  const states = [
    element.checked === undefined
      ? undefined
      : element.checked === "mixed"
        ? "partly checked"
        : element.checked
          ? "checked"
          : "not checked",
    node.expanded === undefined ? undefined : node.expanded ? "expanded" : "collapsed",
    node.selected ? "selected" : undefined,
    node.pressed ? "pressed" : undefined,
    node.disabled ? "disabled" : undefined,
    node.active ? "focused" : undefined,
    sensitive ? `${sensitive.replaceAll("-", " ")} field: only the user may type here` : undefined,
  ].filter(Boolean)
  const text = [
    `${context.prefix}[${element.ref}] ${label(element)}`,
    value === undefined ? undefined : sensitive ? "value: (hidden)" : `value: "${clip(value, NAME_LIMIT)}"`,
    options.length
      ? `options: ${options
          .slice(0, OPTION_LIMIT)
          .map((option) => option.name)
          .join(" | ")}${options.length > OPTION_LIMIT ? " | …" : ""}`
      : undefined,
    states.length ? `(${states.join(", ")})` : undefined,
  ]
    .filter(Boolean)
    .join(" ")
  return { text, zone: context.zone, element }
}

const isControl = (node: AriaNode) => !!node.ref && (CONTROLS.has(node.role) || node.cursor === "pointer")

const holdsControl = (node: AriaNode | string): boolean =>
  typeof node !== "string" && (isControl(node) || (node.children ?? []).some(holdsControl))

/** All the text under a node, in reading order. */
const flatten = (node: AriaNode | string): string => {
  if (typeof node === "string") return node.trim()
  if (node.children) return node.children.map(flatten).filter(Boolean).join(" ")
  return (node.text ?? node.name ?? "").trim()
}

const clip = (text: string, limit: number) => {
  const clean = text.replace(/\s+/g, " ").trim()
  return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean
}

function zoneOf(box: Box, viewport: Viewport): Zone {
  if (box.y + box.height <= 0) return "above"
  if (box.y >= viewport.height || box.x >= viewport.width || box.x + box.width <= 0) return "below"
  return "visible"
}
