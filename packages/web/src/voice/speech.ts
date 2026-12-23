// Getting text ready to be spoken, and sound ready to be sent: pure functions, no browser state.

/** An answer as it should be said: Markdown marks, code blocks, links and tables taken out or put into words. */
export function speakable(markdown: string) {
  const closed = (line: string) => (/[.!?:;,…]$/.test(line) || !line ? line : `${line}.`)
  return (
    markdown
      // Code is for reading, not for hearing.
      .replace(/(^|\n)\s{0,3}(`{3,}|~{3,})[\s\S]*?(\n\s{0,3}\2[^\n]*|$)/g, "$1")
      .replace(/<[^>]+>/g, " ")
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/https?:\/\/\S+/g, "a link")
      // Numbered sources such as [1].
      .replace(/\s?\[\d+\]/g, "")
      .split("\n")
      .map((line) => line.trim())
      // A table's ruler line says nothing.
      .filter((line) => !/^\|?[\s:|-]+\|[\s:|-]*$/.test(line))
      .map((line) =>
        closed(
          line
            .replace(/^#{1,6}\s+/, "")
            .replace(/^>\s?/, "")
            .replace(/^([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?/, "")
            .replace(/^\||\|$/g, "")
            .replace(/\s*\|\s*/g, ", ")
            .replace(/(\*\*|__|~~|`)/g, "")
            .replace(/(^|\s)[*_]([^*_\s][^*_]*)[*_](?=\s|[.,;:!?]|$)/g, "$1$2")
            .trim(),
        ),
      )
      .filter(Boolean)
      .join("\n")
      .replace(/[ \t]+/g, " ")
      .trim()
  )
}

/** Cuts one over-long sentence at commas, else at spaces. */
function cut(sentence: string, most: number): string[] {
  if (sentence.length <= most) return [sentence]
  const window = sentence.slice(0, most)
  const comma = Math.max(window.lastIndexOf(", "), window.lastIndexOf("; "))
  const space = window.lastIndexOf(" ")
  const at = comma > most / 3 ? comma + 1 : space > most / 3 ? space : most
  return [sentence.slice(0, at).trim(), ...cut(sentence.slice(at).trim(), most)]
}

/**
 * Text in pieces of a few sentences each, to be spoken one after another. The first piece is short so that sound
 * starts soon; the rest are longer so the voice keeps its flow.
 */
export function speechChunks(text: string, most = 360, first = 140) {
  const sentences = text
    .split(/\n+/)
    .flatMap((line) => line.match(/[^.!?…]+[.!?…]+["')\]]*|[^.!?…]+$/g) ?? [])
    .map((sentence) => sentence.trim())
    .filter(Boolean)
    .flatMap((sentence) => cut(sentence, most))
  return sentences.reduce<string[]>((chunks, sentence) => {
    const last = chunks.at(-1)
    const limit = chunks.length === 1 ? first : most
    if (last !== undefined && last.length + sentence.length + 1 <= limit)
      return [...chunks.slice(0, -1), `${last} ${sentence}`]
    return [...chunks, sentence]
  }, [])
}

/** Sound as a WAV file: one channel, 16 bits a sample. */
export function encodeWav(samples: Float32Array, rate: number) {
  const bytes = new Uint8Array(44 + samples.length * 2)
  const view = new DataView(bytes.buffer)
  const tag = (offset: number, value: string) =>
    Array.from(value).forEach((char, index) => view.setUint8(offset + index, char.charCodeAt(0)))
  tag(0, "RIFF")
  view.setUint32(4, 36 + samples.length * 2, true)
  tag(8, "WAVE")
  tag(12, "fmt ")
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, rate, true)
  view.setUint32(28, rate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  tag(36, "data")
  view.setUint32(40, samples.length * 2, true)
  samples.forEach((sample, index) => {
    const clipped = Math.max(-1, Math.min(1, sample))
    view.setInt16(44 + index * 2, clipped < 0 ? clipped * 0x8000 : clipped * 0x7fff, true)
  })
  return bytes
}

/** Recordings the Mac reads by itself; the hub takes these as they are. */
export const macAudio = /\.(wav|mp3|flac|ogg|m4a|aac|aiff?|caf|m4b|amr|mp4|mov|m4v|3gp)$/i
/** Recordings only the browser can open; they are decoded here before being sent. */
const browserAudio = /\.(oga|opus|webm|weba)$/i

/** Whether a chosen file is a recording that can be transcribed. */
export function isRecording(file: { name: string; type: string }) {
  return file.type.startsWith("audio/") || macAudio.test(file.name) || browserAudio.test(file.name)
}
