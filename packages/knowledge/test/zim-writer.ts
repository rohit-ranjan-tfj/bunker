// Writes a small ZIM file for tests, following the published format: header, MIME list, path pointers,
// entries, cluster pointers, clusters. Enough of a writer to test the reader against; not a general one.

export type Item =
  | { namespace: string; path: string; title?: string; mime: string; content: string | Uint8Array }
  | { namespace: string; path: string; title?: string; redirect: string }

const text = new TextEncoder()
const u16 = (value: number) => {
  const buffer = Buffer.alloc(2)
  buffer.writeUInt16LE(value)
  return buffer
}
const u32 = (value: number) => {
  const buffer = Buffer.alloc(4)
  buffer.writeUInt32LE(value)
  return buffer
}
const u64 = (value: number) => {
  const buffer = Buffer.alloc(8)
  buffer.writeBigUInt64LE(BigInt(value))
  return buffer
}

export function writeZim(
  items: readonly Item[],
  options: { perCluster?: number; compress?: boolean; wide?: boolean; minor?: number } = {},
) {
  const sorted = items.toSorted((a, b) =>
    Buffer.compare(Buffer.from(a.namespace + a.path), Buffer.from(b.namespace + b.path)),
  )
  const indexOf = (key: string) => sorted.findIndex((item) => item.namespace + item.path === key)
  const mimes = [...new Set(sorted.flatMap((item) => ("mime" in item ? [item.mime] : [])))]
  const withContent = sorted.flatMap((item, index) => ("mime" in item ? [{ item, index }] : []))
  const perCluster = options.perCluster ?? 3
  const place = new Map(
    withContent.map(({ index }, order) => [
      index,
      { cluster: Math.floor(order / perCluster), blob: order % perCluster },
    ]),
  )
  const width = options.wide ? 8 : 4
  const offset = options.wide ? u64 : u32

  const clusters = Array.from({ length: Math.ceil(withContent.length / perCluster) }, (_, number) => {
    const blobs = withContent
      .slice(number * perCluster, (number + 1) * perCluster)
      .map(({ item }) => Buffer.from(typeof item.content === "string" ? text.encode(item.content) : item.content))
    const first = (blobs.length + 1) * width
    const ends = blobs.reduce<number[]>((all, blob) => [...all, (all.at(-1) ?? first) + blob.length], [])
    const body = Buffer.concat([...[first, ...ends].map(offset), ...blobs])
    const info = (options.compress === false ? 1 : 5) | (options.wide ? 0x10 : 0)
    return Buffer.concat([
      Buffer.from([info]),
      options.compress === false ? body : Buffer.from(Bun.zstdCompressSync(body)),
    ])
  })

  const mimeList = Buffer.concat([
    ...mimes.map((mime) => Buffer.concat([text.encode(mime), Buffer.from([0])])),
    Buffer.from([0]),
  ])
  const entries = sorted.map((item, index) => {
    const names = Buffer.concat([
      text.encode(item.path),
      Buffer.from([0]),
      text.encode(item.title ?? ""),
      Buffer.from([0]),
    ])
    const head = (type: number) => Buffer.concat([u16(type), Buffer.from([0]), text.encode(item.namespace), u32(0)])
    if ("redirect" in item) return Buffer.concat([head(0xffff), u32(indexOf(item.redirect)), names])
    const where = place.get(index) ?? { cluster: 0, blob: 0 }
    return Buffer.concat([head(mimes.indexOf(item.mime)), u32(where.cluster), u32(where.blob), names])
  })

  const mimePos = 80
  const pathPtrPos = mimePos + mimeList.length
  const entriesPos = pathPtrPos + entries.length * 8
  const entryPositions = entries.reduce<number[]>(
    (all, entry, index) => [...all, index === 0 ? entriesPos : all[index - 1] + entries[index - 1].length],
    [],
  )
  const clusterPtrPos = entriesPos + entries.reduce((sum, entry) => sum + entry.length, 0)
  const clustersPos = clusterPtrPos + clusters.length * 8
  const clusterPositions = clusters.reduce<number[]>(
    (all, cluster, index) => [...all, index === 0 ? clustersPos : all[index - 1] + clusters[index - 1].length],
    [],
  )
  const checksumPos = clustersPos + clusters.reduce((sum, cluster) => sum + cluster.length, 0)

  const header = Buffer.concat([
    u32(72173914),
    u16(6),
    u16(options.minor ?? 1),
    Buffer.alloc(16, 7),
    u32(entries.length),
    u32(clusters.length),
    u64(pathPtrPos),
    u64(0xffffffff),
    u64(clusterPtrPos),
    u64(mimePos),
    u32(0xffffffff),
    u32(0xffffffff),
    u64(checksumPos),
  ])
  return Buffer.concat([
    header,
    mimeList,
    ...entryPositions.map(u64),
    ...entries,
    ...clusterPositions.map(u64),
    ...clusters,
    Buffer.alloc(16),
  ])
}
