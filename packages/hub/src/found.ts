// How the picture search tells a conversation what it found. The hub writes this text as the tool's answer and
// the app reads the same text back to show the pictures. Nothing is imported here, so both sides can use it.

export type FoundPicture = {
  readonly title: string
  /** A sentence about what it shows, when the source has one. */
  readonly about?: string
  /** What the model saw in it, when a model that can see looked at it before it was shown. */
  readonly seen?: string
  /** Who made it and under which licence, as the source states it. */
  readonly credit?: string
  /** Where it is kept on this Mac. */
  readonly file: string
  readonly width: number
  readonly height: number
  /** The page it came from. */
  readonly source: string
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()

/**
 * The tool's answer: a line for the model, then one numbered entry to a picture. `doubt` says that the pictures
 * were looked at and none of them clearly shows what was asked for.
 */
export function formatFound(query: string, pictures: readonly FoundPicture[], doubt = false) {
  const one = pictures.length === 1
  const looked = pictures.some((picture) => picture.seen)
  const how = looked
    ? `${one ? "It was" : "Each was"} looked at before being shown, and the "seen" ${one ? "line says what it shows" : "lines say what they show"}: say in a sentence or two what ${one ? "it shows" : "they show"}, going by ${one ? "that line" : "those lines"}.${doubt ? ` None of them clearly shows "${oneLine(query)}", so tell the user that plainly.` : ""}`
    : `You cannot see ${one ? "it" : "them"} yourself: say in a sentence or two what ${one ? "it is" : "they are"}, going only by the ${one ? "title and note" : "titles and notes"} below.`
  const head = `Found ${one ? "1 picture" : `${pictures.length} pictures`} for "${oneLine(query)}". The user already sees ${one ? "it" : "them"} in the conversation, so do not repeat links or file names. ${how}`
  const entries = pictures.map((picture, index) =>
    [
      `${index + 1}. ${oneLine(picture.title)}`,
      ...(picture.seen ? [`   seen: ${oneLine(picture.seen)}`] : []),
      ...(picture.about ? [`   about: ${oneLine(picture.about)}`] : []),
      ...(picture.credit ? [`   credit: ${oneLine(picture.credit)}`] : []),
      `   size: ${picture.width} by ${picture.height}`,
      `   file: ${picture.file}`,
      `   source: ${picture.source}`,
    ].join("\n"),
  )
  return [head, ...entries].join("\n\n")
}

/** The pictures named in an answer written by `formatFound`. Anything else gives an empty list. */
export function parseFound(text: string): FoundPicture[] {
  return text
    .split(/\n(?=\d+\. )/)
    .slice(1)
    .flatMap((entry) => {
      const [first = "", ...rest] = entry.split("\n")
      const fields = new Map(
        rest.flatMap((line) => {
          const match = /^\s+(seen|about|credit|size|file|source): (.+)$/.exec(line)
          return match ? [[match[1], match[2].trim()] as const] : []
        }),
      )
      const file = fields.get("file")
      const source = fields.get("source")
      if (!file || !source) return []
      const size = /^(\d+) by (\d+)$/.exec(fields.get("size") ?? "")
      return [
        {
          title: first.replace(/^\d+\. /, "").trim(),
          seen: fields.get("seen"),
          about: fields.get("about"),
          credit: fields.get("credit"),
          file,
          width: size ? Number(size[1]) : 0,
          height: size ? Number(size[2]) : 0,
          source,
        },
      ]
    })
}
