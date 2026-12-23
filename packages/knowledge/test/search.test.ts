import { expect, test } from "bun:test"
import { fuse, keywordQuery, nearest, normalize } from "../src/search"

test("nearest ranks by cosine", () => {
  const rows = [
    [1, 0, 0],
    [0, 1, 0],
    [0.9, 0.1, 0],
  ].map((row) => normalize(Float32Array.from(row)))
  const data = new Float32Array(9)
  rows.forEach((row, index) => data.set(row, index * 3))
  const found = nearest(
    { ids: Int32Array.from([10, 20, 30]), data, dims: 3 },
    normalize(Float32Array.from([1, 0, 0])),
    2,
  )
  expect(found.map((item) => item.id)).toEqual([10, 30])
})

test("a vector of another size finds nothing", () => {
  expect(nearest({ ids: Int32Array.from([1]), data: new Float32Array(3), dims: 3 }, new Float32Array(4), 5)).toEqual([])
})

test("fusing favours what both lists agree on", () => {
  const fused = fuse([
    [1, 2, 3],
    [9, 2, 8],
  ])
  expect(fused[0].id).toBe(2)
  expect(fused).toHaveLength(5)
})

test("the keyword query drops filler words and quotes the rest", () => {
  expect(keywordQuery("What is the capital of France?")).toBe('"capital" OR "france"')
  expect(keywordQuery("the of and")).toBe("")
  expect(keywordQuery('drop "quotes" (and) symbols*')).toBe('"drop" OR "quotes" OR "symbols"')
})
