// What a conversation draws in place of a code block: a Mermaid diagram, an SVG drawing, a chart of numbers and
// a block of formulas appear as pictures right where they were written, with their source one click away.

import katex from "katex"
import { registerCodeEmbed } from "@bunker/session-ui/markdown"
import { formulas } from "./artifacts"
import { saysChart } from "./chart"
import { mountChart } from "./chart-draw"
import { signedFetch } from "@/server/client"
import { readPictures } from "./artifacts"
import { drawDiagram } from "./diagram"

/** What a block's drawer is handed: its source, an empty element to fill, and a way to show the source. */
type Embedded = Parameters<Parameters<typeof registerCodeEmbed>[1]>[0]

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

registerCodeEmbed("mermaid", (embedded) => {
  const { source, element, reveal } = embedded
  // A small model now and then writes its chart under the diagram's label. It is drawn as the chart it is.
  if (saysChart(source)) {
    chartEmbed(embedded)
    return
  }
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

function chartEmbed({ source, element, reveal }: Embedded) {
  element.classList.add("bk-embed")
  const drawn = mountChart(element, source)
  if (!drawn.toggle) {
    problem(element, `${drawn.error ?? "This chart could not be drawn."} Its source is shown.`, reveal)
    return
  }
  const row = document.createElement("div")
  row.className = "bk-embed-row"
  row.append(drawn.toggle, sourceButton(reveal))
  element.append(row)
}

registerCodeEmbed("chart", chartEmbed)

/** Formulas written as a block of LaTeX are set as maths, one to a line. */
function formulaEmbed({ source, element, reveal }: Embedded) {
  element.classList.add("bk-embed")
  const figure = document.createElement("div")
  figure.className = "bk-embed-figure bk-embed-maths"
  formulas(source).forEach((tex) => {
    const line = document.createElement("div")
    // KaTeX's own output. It is told not to trust the formula, so a formula cannot carry a link or markup.
    line.innerHTML = katex.renderToString(tex, { displayMode: true, throwOnError: false, trust: false })
    figure.append(line)
  })
  if (figure.childElementCount === 0) {
    problem(element, "There is no formula here to set, so its source is shown.", reveal)
    return
  }
  element.append(figure, sourceButton(reveal))
}

for (const language of ["latex", "tex", "katex", "math"]) registerCodeEmbed(language, formulaEmbed)

/**
 * Pictures Bunker keeps on this Mac, named in a block: a research report shows the pictures of its sources
 * this way. Each is fetched through the signed-in connection, like every picture in a conversation.
 */
registerCodeEmbed("pictures", ({ source, element, reveal }) => {
  const pictures = readPictures(source)
  if (pictures.length === 0) {
    problem(element, "This block names no pictures that Bunker keeps, so its source is shown.", reveal)
    return
  }
  element.classList.add("bk-embed")
  const grid = document.createElement("div")
  grid.className = "bk-chat-pictures"
  grid.dataset.count = String(Math.min(pictures.length, 3))
  pictures.forEach((picture) => {
    const figure = document.createElement("figure")
    const frame = document.createElement("button")
    frame.type = "button"
    frame.className = "bk-chat-picture"
    frame.setAttribute("aria-label", "Make the picture larger")
    frame.addEventListener("click", () => {
      const large = frame.dataset.large === undefined
      if (large) frame.dataset.large = ""
      if (!large) delete frame.dataset.large
      frame.setAttribute("aria-label", large ? "Make the picture smaller" : "Make the picture larger")
    })
    const caption = document.createElement("figcaption")
    const name = document.createElement(picture.source ? "a" : "span")
    name.textContent = picture.title
    if (name instanceof HTMLAnchorElement && picture.source) {
      name.href = picture.source
      name.target = "_blank"
      name.rel = "noopener noreferrer"
    }
    caption.append(name)
    if (picture.credit) {
      const credit = document.createElement("span")
      credit.textContent = picture.credit
      caption.append(credit)
    }
    figure.append(frame, caption)
    grid.append(figure)
    void signedFetch(`/api/bunker/files/raw?${new URLSearchParams({ path: picture.file })}`)
      .then((response) => (response.ok ? response.blob() : Promise.reject(new Error("unreadable"))))
      .then((blob) => {
        if (!blob.type.startsWith("image/")) throw new Error("not a picture")
        const image = document.createElement("img")
        image.alt = picture.seen ?? picture.title
        image.src = URL.createObjectURL(blob)
        frame.append(image)
      })
      .catch(() => {
        const gone = document.createElement("div")
        gone.className = "bk-chat-picture-gone"
        gone.textContent = "This picture is no longer kept on this Mac."
        frame.replaceWith(gone)
      })
  })
  element.append(grid)
})
