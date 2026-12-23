// Token budgeting without a tokenizer.
//
// The real tokenizer lives in the engine. Everything here works from one fixed estimate, 3.5 characters per
// token, which runs a little high for English prose and so keeps prompts inside the model's context.

const CHARS_PER_TOKEN = 3.5

/** Tokens kept free in every call for the chat template and for the error of the estimate. */
export const MARGIN = 256

export const estimateTokens = (text: string) => Math.ceil(text.length / CHARS_PER_TOKEN)

/** Tokens the prompt may use in a call that leaves `maxTokens` for the reply. */
export const promptBudget = (contextTokens: number, maxTokens: number) => contextTokens - maxTokens - MARGIN

/** The reply size to ask for: `preferred`, but never more than a third of the context. */
export const replyTokens = (preferred: number, contextTokens: number) =>
  Math.max(64, Math.min(preferred, Math.floor(contextTokens / 3)))

/**
 * Cuts the middle out of `text` so that it fits `tokens`, keeping the head and the tail, and leaves a note in
 * the gap so the model knows something is missing.
 */
export function truncateMiddle(text: string, tokens: number) {
  const max = Math.max(0, Math.floor(tokens * CHARS_PER_TOKEN))
  if (text.length <= max) return text
  const note = (dropped: number) => `\n[... ${dropped} characters left out here to fit ...]\n`
  // The note is sized for the largest count it could show, so the result never exceeds `max`.
  const keep = max - note(text.length).length
  if (keep <= 0) return text.slice(0, max)
  const head = Math.ceil(keep * 0.6)
  return text.slice(0, head) + note(text.length - keep) + text.slice(text.length - (keep - head))
}

/** Splits `text` into parts of at most `tokens` each, cutting between paragraphs, lines, sentences or words. */
export function splitText(text: string, tokens: number): string[] {
  const max = Math.max(1, Math.floor(tokens * CHARS_PER_TOKEN))
  const parts: string[] = []
  let rest = text.trim()
  while (rest.length > max) {
    const cut = boundary(rest, max)
    parts.push(rest.slice(0, cut).trimEnd())
    rest = rest.slice(cut).trimStart()
  }
  return rest === "" ? parts : [...parts, rest]
}

const BREAKS = [["\n\n"], ["\n"], [". ", "? ", "! "], [" "]]

/** Where to cut within the first `max` characters: after the last paragraph, else line, sentence, word. */
function boundary(text: string, max: number) {
  const window = text.slice(0, max)
  const after = (mark: string) => {
    const at = window.lastIndexOf(mark)
    return at < 0 ? 0 : at + mark.length
  }
  // A break in the first half would leave a small part behind, so a finer break further on is taken instead.
  return BREAKS.map((marks) => Math.max(...marks.map(after))).find((at) => at > max / 2) ?? max
}

/**
 * Groups consecutive texts into batches whose joined size stays within `tokens`. A text that is too large on
 * its own still gets a batch to itself.
 */
export function pack(texts: readonly string[], tokens: number, separator = "\n\n"): string[][] {
  return texts.reduce<string[][]>((batches, text) => {
    const last = batches.at(-1)
    if (last && estimateTokens([...last, text].join(separator)) <= tokens)
      return [...batches.slice(0, -1), [...last, text]]
    return [...batches, [text]]
  }, [])
}
