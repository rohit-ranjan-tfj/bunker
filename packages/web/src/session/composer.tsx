// The message box: text, the model that will answer, and send or stop.

import { createSignal, Show, type JSX } from "solid-js"
import { Icon } from "@/shell/icons"

export function Composer(props: {
  busy: boolean
  placeholder: string
  /** Controls shown under the text, on the left: model, thinking, folder. */
  tools?: JSX.Element
  disabled?: string
  autofocus?: boolean
  onSend: (text: string) => Promise<boolean>
  onStop: () => void
}) {
  const [text, setText] = createSignal("")
  let input: HTMLTextAreaElement | undefined

  function resize() {
    if (!input) return
    input.style.height = "auto"
    input.style.height = `${Math.min(input.scrollHeight, 260)}px`
  }

  async function submit() {
    const value = text().trim()
    if (!value || props.disabled) return
    setText("")
    queueMicrotask(resize)
    const sent = await props.onSend(value)
    if (sent) return
    setText(value)
    queueMicrotask(resize)
  }

  return (
    <form
      class="bk-composer"
      onSubmit={(event) => {
        event.preventDefault()
        void submit()
      }}
    >
      <div class="bk-composer-box" onClick={() => input?.focus()}>
        <textarea
          ref={(element) => {
            input = element
            if (props.autofocus) queueMicrotask(() => element.focus())
          }}
          rows={1}
          placeholder={props.disabled ?? props.placeholder}
          aria-label="Message"
          value={text()}
          onInput={(event) => {
            setText(event.currentTarget.value)
            resize()
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || event.isComposing) return
            event.preventDefault()
            void submit()
          }}
        />
        <div class="bk-composer-bar" onClick={(event) => event.stopPropagation()}>
          <div class="bk-composer-tools">{props.tools}</div>
          <Show
            when={props.busy && !text().trim()}
            fallback={
              <button type="submit" class="bk-send" disabled={!text().trim() || !!props.disabled} aria-label="Send">
                <Icon name="send" />
              </button>
            }
          >
            <button type="button" class="bk-send" data-variant="stop" onClick={props.onStop} aria-label="Stop">
              <Icon name="stop" />
            </button>
          </Show>
        </div>
      </div>
      <p class="bk-composer-note">Runs on this Mac. Small models make mistakes; check what matters.</p>
    </form>
  )
}
