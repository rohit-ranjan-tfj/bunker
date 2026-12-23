// A centred dialog over the app: used for choosing a folder, the command palette and confirmations.

import { onCleanup, onMount, type JSX, type ParentProps } from "solid-js"
import { Portal } from "solid-js/web"
import { Icon } from "./icons"

export function Modal(
  props: ParentProps<{
    title: string
    onClose: () => void
    size?: "small" | "medium" | "large"
    /** Hides the title bar; the title is still read out. */
    bare?: boolean
    footer?: JSX.Element
  }>,
) {
  let panel: HTMLDivElement | undefined
  const previous = document.activeElement

  onMount(() => {
    const target = panel?.querySelector<HTMLElement>("[data-autofocus], input, button:not([data-close])")
    target?.focus()
  })
  onCleanup(() => {
    if (previous instanceof HTMLElement) previous.focus()
  })

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.stopPropagation()
      props.onClose()
      return
    }
    if (event.key !== "Tab" || !panel) return
    // Keep the keyboard inside the dialog while it is open.
    const focusable = [...panel.querySelectorAll<HTMLElement>("button, input, select, textarea, [tabindex]")].filter(
      (element) => !element.hasAttribute("disabled") && element.tabIndex >= 0,
    )
    const first = focusable[0]
    const last = focusable.at(-1)
    if (!first || !last) return
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault()
      last.focus()
      return
    }
    if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }

  return (
    <Portal>
      <div class="bk-layer" onKeyDown={onKeyDown}>
        <div class="bk-modal-scrim" onClick={props.onClose} />
        <div
          class="bk-modal"
          data-size={props.size ?? "medium"}
          role="dialog"
          aria-modal="true"
          aria-label={props.title}
          ref={panel}
        >
          {props.bare ? null : (
            <header class="bk-modal-head">
              <h2>{props.title}</h2>
              <button type="button" class="bk-icon-button" data-close="" aria-label="Close" onClick={props.onClose}>
                <Icon name="close" size={14} />
              </button>
            </header>
          )}
          <div class="bk-modal-body">{props.children}</div>
          {props.footer ? <footer class="bk-modal-foot">{props.footer}</footer> : null}
        </div>
      </div>
    </Portal>
  )
}
