// Draws a Mermaid diagram. One place, so the conversation and the preview panel draw alike.

const MOST = 40
const drawn = new Map<string, string>()
const state = { count: 0 }

const isFlowchart = (source: string) => /^\s*(?:%%[^\n]*\n\s*)*(flowchart|graph)\b/i.test(source)

/**
 * Small models often write a flowchart label with brackets or punctuation in it and no quotes, which Mermaid
 * refuses: `A[Compressor (outdoor)]`. This puts such labels in quotes. Labels that are already quoted, and
 * shapes written with doubled brackets, are left as they are.
 */
export function repairDiagram(source: string) {
  if (!isFlowchart(source)) return source
  return source.replace(/(?<!\[)\[(?![["(/\\])([^[\]"\n]*[(){}:;,#&|<>][^[\]"\n]*)\](?!\])/g, (whole, label: string) =>
    /^\w*$/.test(label) ? whole : `["${label.trim()}"]`,
  )
}

/** The diagram as SVG markup, or why it could not be drawn. A source with a slip in it is tried once repaired. */
export async function drawDiagram(source: string): Promise<{ svg?: string; error?: string }> {
  const dark = document.documentElement.dataset.colorScheme === "dark"
  const key = `${dark ? "dark" : "light"}:${source}`
  const before = drawn.get(key)
  if (before) return { svg: before }
  const mermaid = (await import("mermaid")).default
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: dark ? "dark" : "neutral",
    // The page's own font by name. The library sizes each box by measuring its text, and it cannot measure
    // "inherit": boxes then come out too small and wrapped lines overlap.
    fontFamily: getComputedStyle(document.body).fontFamily || "sans-serif",
  })
  const attempt = (text: string) => {
    state.count += 1
    const id = `bk-diagram-${Date.now()}-${state.count}`
    return mermaid
      .render(id, text)
      .then((result) => ({ svg: result.svg, error: undefined }))
      .catch((cause: unknown) => {
        // A failed drawing leaves its scratch element behind.
        document.getElementById(`d${id}`)?.remove()
        document.getElementById(id)?.remove()
        return { svg: undefined, error: cause instanceof Error ? cause.message : String(cause) }
      })
  }
  const first = await attempt(source)
  const repaired = first.svg ? source : repairDiagram(source)
  const result = first.svg || repaired === source ? first : await attempt(repaired)
  if (!result.svg) return { error: first.error }
  drawn.set(key, result.svg)
  if (drawn.size > MOST) drawn.delete(drawn.keys().next().value ?? key)
  return { svg: result.svg }
}
