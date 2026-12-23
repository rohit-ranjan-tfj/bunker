// Finding passages: nearest vectors, keyword matches, and joining the two lists into one.

/** Scales a vector to length 1, in place, so a dot product is the cosine. */
export function normalize(vector: Float32Array) {
  const length = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0))
  if (length > 0) vector.forEach((value, index) => (vector[index] = value / length))
  return vector
}

/** All the vectors of some passages in one block of memory, row by row. */
export type Matrix = { readonly ids: Int32Array; readonly data: Float32Array; readonly dims: number }

/** The passages nearest to the query, best first. Vectors are expected at length 1. */
export function nearest(matrix: Matrix, query: Float32Array, limit: number) {
  const { ids, data, dims } = matrix
  if (query.length !== dims) return []
  const scored: { id: number; score: number }[] = []
  for (let row = 0; row < ids.length; row += 1) {
    let score = 0
    const offset = row * dims
    for (let column = 0; column < dims; column += 1) score += data[offset + column] * query[column]
    scored.push({ id: ids[row], score })
  }
  return scored.toSorted((a, b) => b.score - a.score).slice(0, limit)
}

/**
 * Joins ranked lists into one (reciprocal rank fusion): a passage near the top of several lists beats one at the
 * very top of a single list. `k` damps how much the first places count.
 */
export function fuse(lists: readonly (readonly number[])[], k = 60) {
  const scores = new Map<number, number>()
  lists.forEach((list) => list.forEach((id, rank) => scores.set(id, (scores.get(id) ?? 0) + 1 / (k + rank + 1))))
  return Array.from(scores, ([id, score]) => ({ id, score })).toSorted((a, b) => b.score - a.score)
}

const stop = new Set(
  "a an and are as at be but by for from has have how i in is it its of on or that the this to was what when where which who why with you your".split(
    " ",
  ),
)

/** A full-text query that matches any of the question's meaningful words. Empty when it has none. */
export function keywordQuery(question: string) {
  const words = (question.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []).filter((word) => !stop.has(word))
  return [...new Set(words)]
    .slice(0, 24)
    .map((word) => `"${word}"`)
    .join(" OR ")
}
