// Functions that run inside the page.
//
// Playwright sends each one to the browser as source text, so a function here may use nothing outside its own
// body: no imports, no module constants, no helpers defined beside it.

import type { FieldKind } from "./types"

export type Probe = {
  /** How the element reads to a person: its role and label, for example `button "Search"`. */
  readonly label: string
  /** Set for fields only the user may fill in. */
  readonly kind?: FieldKind
  readonly editable: boolean
  readonly disabled: boolean
  /** The choices of a drop-down list. */
  readonly options?: readonly { readonly label: string; readonly value: string }[]
  /** A click on it submits a form. */
  readonly submits: boolean
  /** Enter pressed in it submits a form. */
  readonly enterSubmits: boolean
  /** Where the form sends its data, when the element belongs to one. */
  readonly target?: string
  /** The point is inside an embedded page at this offset: the caller repeats the probe in that frame. */
  readonly frame?: { readonly left: number; readonly top: number }
}

/**
 * Describes one element for the safety rules. `scope` is the element itself, or with `at` any element of the
 * document to look in: "focus" picks the focused element, a point picks the element drawn there.
 */
export function probe(scope: Element, at?: { x: number; y: number } | "focus"): Probe | undefined {
  // A shadow root hides its inner element from the document-level lookup, so follow it down.
  const pierce = (found: Element | null, inner: (root: ShadowRoot) => Element | null): Element | null => {
    const next = found?.shadowRoot ? inner(found.shadowRoot) : null
    return next && next !== found ? pierce(next, inner) : found
  }
  const doc = scope.ownerDocument
  const element =
    at === undefined
      ? scope
      : at === "focus"
        ? pierce(doc.activeElement, (root) => root.activeElement)
        : pierce(doc.elementFromPoint(at.x, at.y), (root) => root.elementFromPoint(at.x, at.y))
  if (!element) return undefined
  // A document that is not focused still remembers the last element that was: that is not where typing goes.
  if (at === "focus" && (!doc.hasFocus() || element === doc.body || element === doc.documentElement)) return undefined
  const tag = element.tagName
  if (at !== undefined && (tag === "IFRAME" || tag === "FRAME")) {
    const rect = element.getBoundingClientRect()
    return {
      label: "embedded page",
      editable: false,
      disabled: false,
      submits: false,
      enterSubmits: false,
      frame: { left: rect.left + element.clientLeft, top: rect.top + element.clientTop },
    }
  }

  const text = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").trim()
  const field =
    element instanceof HTMLInputElement ||
    element instanceof HTMLTextAreaElement ||
    element instanceof HTMLSelectElement
      ? element
      : undefined
  const type = element instanceof HTMLInputElement ? element.type.toLowerCase() : ""
  const labels = field?.labels ? [...field.labels].map((label) => text(label.textContent)).join(" ") : ""
  const control =
    element.closest("button, input[type=submit], input[type=image], a, [role=button], [role=link]") ?? element
  const name = text(
    element.getAttribute("aria-label") ||
      labels ||
      element.getAttribute("placeholder") ||
      element.getAttribute("title") ||
      (control instanceof HTMLInputElement ? control.value : control instanceof HTMLElement ? control.innerText : "") ||
      element.getAttribute("name"),
  ).slice(0, 60)
  const role =
    control.getAttribute("role") ??
    (control.tagName === "A"
      ? "link"
      : control.tagName === "BUTTON" || ["submit", "image", "button", "reset"].includes(type)
        ? "button"
        : tag === "SELECT"
          ? "dropdown"
          : tag === "TEXTAREA" || (tag === "INPUT" && !["checkbox", "radio", "file", "range", "color"].includes(type))
            ? "text field"
            : tag === "INPUT"
              ? type
              : tag.toLowerCase())

  const typed =
    tag === "TEXTAREA" ||
    (tag === "INPUT" &&
      !["checkbox", "radio", "file", "range", "color", "submit", "image", "button", "reset"].includes(type))
  const hints = [
    element.getAttribute("name"),
    element.id,
    element.getAttribute("placeholder"),
    element.getAttribute("aria-label"),
    element.getAttribute("title"),
    labels,
  ]
    .join(" ")
    .toLowerCase()
  const autocomplete = (element.getAttribute("autocomplete") ?? "").toLowerCase()
  const kind: Probe["kind"] = !typed
    ? undefined
    : type === "password" ||
        /(current|new)-password/.test(autocomplete) ||
        /pass(word|code|phrase)|passwd|\bpwd\b/.test(hints)
      ? "password"
      : autocomplete.includes("one-time-code") ||
          /\b(otp|totp|2fa|mfa)\b|one[\s_-]?time|(verification|security|auth(entication)?|sms|login)[\s_-]?code/.test(
            hints,
          )
        ? "one-time-code"
        : /\bcc-/.test(autocomplete) ||
            /card[\s_-]?(number|num|no)\b|\bcc[\s_-]?(num|number|exp|csc|cvv|cvc)|\b(cvv|cvc|csc)\b|card[\s_-]?(cvv|cvc|code|verification|expir)|expir(y|ation)[\s_-]?(date|month|year)?/.test(
              hints,
            )
          ? "payment-card"
          : undefined

  const submitter =
    control instanceof HTMLButtonElement
      ? control.type === "submit" && !control.disabled
      : control instanceof HTMLInputElement && ["submit", "image"].includes(control.type) && !control.disabled
  const form =
    control instanceof HTMLButtonElement || control instanceof HTMLInputElement ? control.form : (field?.form ?? null)
  return {
    label: name ? `${role} "${name}"` : role,
    kind,
    editable: typed || tag === "SELECT" || (element instanceof HTMLElement && element.isContentEditable),
    disabled: control.matches(":disabled") || control.getAttribute("aria-disabled") === "true",
    options:
      element instanceof HTMLSelectElement
        ? [...element.options].map((option) => ({ label: text(option.label), value: option.value }))
        : undefined,
    submits: submitter && !!form,
    // Enter in almost any form field submits the form, and so does Enter on its focused submit button.
    enterSubmits: !!form && ((tag === "INPUT" && !["button", "reset", "file"].includes(type)) || submitter),
    target: form ? form.action : undefined,
  }
}

/** The page as readable text, main content first: a model that reads only the start should get the article. */
export function readable(): string {
  if (!document.body) return ""
  const all = document.body.innerText.trim()
  const main = document.querySelector<HTMLElement>("main, [role=main], article")?.innerText.trim() ?? ""
  const rest = main && all.includes(main) ? all.replace(main, "").trim() : ""
  return (main ? [main, rest].filter(Boolean).join("\n\n") : all).replace(/\n{3,}/g, "\n\n").slice(0, 200_000)
}

/** How far the document is scrolled, to tell a model whether a scroll moved anything. */
export function scrollPosition(): { x: number; y: number; height: number; width: number } {
  return {
    x: Math.round(window.scrollX),
    y: Math.round(window.scrollY),
    height: document.documentElement.scrollHeight,
    width: document.documentElement.scrollWidth,
  }
}
