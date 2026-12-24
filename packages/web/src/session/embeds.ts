// What a conversation draws in place of a code block: a Mermaid diagram and an SVG drawing appear as pictures
// right where they were written, with their source one click away.

import { registerCodeEmbed } from "@bunker/session-ui/markdown"
import { drawDiagram } from "./diagram"

/** A small button under the figure that brings the source back, or puts it away again. */
function sourceButton(reveal: (source: boolean) => void) {
  const button = document.createElement("button")
  button.type = "button"
  button.className = "bk-embed-toggle"
  button.textContent = "Show code"
  button.addEventListener("click", () => {
    const showing = button.dataset.showing === "true"
    button.dataset.showing = showing ? "false" : "true"
    button.textContent = showing ? "Show code" : "Hide code"
    reveal(!showing)
  })
  return button
}

/**
 * A wide diagram is shrunk to the width of the conversation, which can leave its words too small to read. A click
 * shows it at its own size, scrolling sideways, and another click fits it again.
 */
function enlargeOnClick(figure: HTMLElement) {
  const drawing = figure.querySelector("svg")
  const own = drawing?.viewBox.baseVal.width ?? 0
  if (!drawing || own <= figure.clientWidth) return
  const fitted = drawing.style.maxWidth
  figure.dataset.zoom = "in"
  figure.title = "Click to see it at full size"
  figure.addEventListener("click", () => {
    const large = figure.dataset.zoom === "out"
    figure.dataset.zoom = large ? "in" : "out"
    figure.title = large ? "Click to see it at full size" : "Click to fit it to the conversation"
    drawing.style.maxWidth = large ? fitted : "none"
    drawing.style.width = large ? "" : `${Math.round(own)}px`
  })
}

function problem(element: HTMLElement, text: string, reveal: (source: boolean) => void) {
  element.replaceChildren()
  const note = document.createElement("p")
  note.className = "bk-embed-note"
  note.textContent = text
  element.append(note)
  reveal(true)
}

registerCodeEmbed("mermaid", ({ source, element, reveal }) => {
  element.classList.add("bk-embed")
  const figure = document.createElement("div")
  figure.className = "bk-embed-figure"
  figure.setAttribute("role", "img")
  figure.setAttribute("aria-label", "Diagram")
  figure.dataset.waiting = "true"
  figure.textContent = "Drawing the diagram…"
  element.append(figure)
  void drawDiagram(source.trim()).then((result) => {
    if (!result.svg) {
      problem(element, "This diagram has a mistake in it and could not be drawn, so its source is shown.", reveal)
      return
    }
    delete figure.dataset.waiting
    // Mermaid's own output, made at its strict security level.
    figure.innerHTML = result.svg
    enlargeOnClick(figure)
    element.append(sourceButton(reveal))
  })
})

registerCodeEmbed("svg", ({ source, element, reveal }) => {
  element.classList.add("bk-embed")
  if (!/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)?<svg[\s>]/i.test(source.trimStart().slice(0, 400))) {
    problem(element, "This drawing is not complete, so its source is shown.", reveal)
    return
  }
  const figure = document.createElement("div")
  figure.className = "bk-embed-figure"
  const picture = document.createElement("img")
  picture.alt = "Drawing"
  // As an image, a drawing cannot run scripts or load anything from elsewhere.
  picture.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(source)}`
  picture.addEventListener("error", () =>
    problem(element, "This drawing has a mistake in it and could not be shown, so its source is shown.", reveal),
  )
  figure.append(picture)
  element.append(figure, sourceButton(reveal))
})
