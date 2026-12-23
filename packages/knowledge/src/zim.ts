// Reading ZIM files: the format Kiwix uses for offline copies of Wikipedia and other reference sites.
// Written from the published format (openZIM, "ZIM file format"), version 5 and 6, new namespace scheme:
//
//   header (80 bytes)   counts and the positions of the lists below
//   MIME list           zero-terminated names; an entry refers to one by number
//   path pointer list   one 8-byte position per entry, ordered by namespace and path
//   entries             type, namespace, where its content is (cluster and blob), path, title
//   cluster pointers    one 8-byte position per cluster
//   clusters            several blobs packed together, usually compressed with zstd
//
// Only what Bunker needs is read: looking an article up by its path, walking every title once to index it,
// and reading an article's bytes. Clusters compressed with xz (files made before 2021) are not supported.

import { open, type FileHandle } from "node:fs/promises"

const MAGIC = 72173914
const REDIRECT = 0xffff
/** Entry types above this are bookkeeping (link targets, deleted entries), not content. */
const LAST_MIME = 0xfffc

export class ZimError extends Error {}

export type ZimEntry = {
  readonly index: number
  readonly namespace: string
  readonly path: string
  readonly title: string
  /** Missing for a redirect. */
  readonly mime?: string
  readonly redirect?: number
  readonly cluster?: number
  readonly blob?: number
}

export type Zim = {
  readonly file: string
  readonly entries: number
  readonly clusters: number
  readonly version: string
  /** True when content lives in the "C" namespace (files made since 2021); older files use "A". */
  readonly modern: boolean
  entry(index: number): Promise<ZimEntry>
  /** The entry at a path, by binary search. */
  find(namespace: string, path: string): Promise<ZimEntry | undefined>
  /** Follows redirects to the entry that has content. */
  resolve(entry: ZimEntry): Promise<ZimEntry | undefined>
  read(entry: ZimEntry): Promise<Uint8Array>
  /** A metadata value such as Title, Description, Language, Date. */
  metadata(name: string): Promise<string | undefined>
  /** Every entry in path order, read in large pieces. */
  walk(from?: number): AsyncGenerator<ZimEntry>
  close(): Promise<void>
}

const decoder = new TextDecoder()

function parseEntry(bytes: Buffer, index: number, mimes: readonly string[]): ZimEntry | undefined {
  if (bytes.length < 16) return undefined
  const type = bytes.readUInt16LE(0)
  const namespace = String.fromCharCode(bytes[3])
  const redirect = type === REDIRECT
  const start = redirect ? 12 : 16
  const pathEnd = bytes.indexOf(0, start)
  if (pathEnd < 0) return undefined
  const titleEnd = bytes.indexOf(0, pathEnd + 1)
  if (titleEnd < 0) return undefined
  const path = decoder.decode(bytes.subarray(start, pathEnd))
  const title = decoder.decode(bytes.subarray(pathEnd + 1, titleEnd)) || path
  if (redirect) return { index, namespace, path, title, redirect: bytes.readUInt32LE(8) }
  return {
    index,
    namespace,
    path,
    title,
    mime: type <= LAST_MIME ? mimes[type] : undefined,
    cluster: bytes.readUInt32LE(8),
    blob: bytes.readUInt32LE(12),
  }
}

const compare = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b))

export async function openZim(file: string): Promise<Zim> {
  const handle: FileHandle = await open(file, "r")
  const size = (await handle.stat()).size

  async function at(position: number, length: number) {
    const wanted = Math.max(0, Math.min(length, size - position))
    const buffer = Buffer.alloc(wanted)
    const { bytesRead } = await handle.read(buffer, 0, wanted, position)
    return buffer.subarray(0, bytesRead)
  }
  const big = (buffer: Buffer, offset: number) => Number(buffer.readBigUInt64LE(offset))

  const head = await at(0, 80)
  if (head.length < 80 || head.readUInt32LE(0) !== MAGIC) {
    await handle.close()
    throw new ZimError("That file is not a ZIM file.")
  }
  const major = head.readUInt16LE(4)
  const minor = head.readUInt16LE(6)
  if (major !== 5 && major !== 6) {
    await handle.close()
    throw new ZimError(`This ZIM file is version ${major}; versions 5 and 6 are read.`)
  }
  const entries = head.readUInt32LE(24)
  const clusters = head.readUInt32LE(28)
  const pathPointers = big(head, 32)
  const clusterPointers = big(head, 48)
  const mimeList = big(head, 56)
  const checksum = big(head, 72)
  // Since 6.1 content is under "C" and metadata under "M"; before that, articles were under "A".
  const modern = major === 6 && minor >= 1

  const mimeBytes = await at(mimeList, Math.min(8192, pathPointers > mimeList ? pathPointers - mimeList : 8192))
  // Names end with a zero byte each; an empty name ends the list.
  const listEnd = mimeBytes.indexOf(Buffer.from([0, 0]))
  const mimes = decoder
    .decode(mimeBytes.subarray(0, listEnd < 0 ? mimeBytes.length : listEnd))
    .split("\0")
    .filter(Boolean)

  async function pointer(index: number) {
    return big(await at(pathPointers + index * 8, 8), 0)
  }

  async function entryAt(position: number, index: number) {
    // Nearly every entry fits in the first read; a very long path or title gets a second, larger one.
    const first = parseEntry(await at(position, 512), index, mimes)
    const parsed = first ?? parseEntry(await at(position, 8192), index, mimes)
    if (!parsed) throw new ZimError(`Entry ${index} of the ZIM file could not be read.`)
    return parsed
  }

  async function entry(index: number) {
    if (index < 0 || index >= entries) throw new ZimError(`The ZIM file has no entry ${index}.`)
    return entryAt(await pointer(index), index)
  }

  async function find(namespace: string, path: string) {
    const target = namespace + path
    const search = async (low: number, high: number): Promise<ZimEntry | undefined> => {
      if (low > high) return undefined
      const middle = (low + high) >> 1
      const candidate = await entry(middle)
      const order = compare(target, candidate.namespace + candidate.path)
      if (order === 0) return candidate
      return order < 0 ? search(low, middle - 1) : search(middle + 1, high)
    }
    return search(0, entries - 1)
  }

  async function resolve(start: ZimEntry) {
    const follow = async (current: ZimEntry, hops: number): Promise<ZimEntry | undefined> => {
      if (current.redirect === undefined) return current
      if (hops >= 8 || current.redirect >= entries) return undefined
      return follow(await entry(current.redirect), hops + 1)
    }
    return follow(start, 0)
  }

  // The last few clusters opened stay in memory: neighbouring articles usually share one.
  const opened = new Map<number, { data: Buffer; offsets: number[] }>()

  async function cluster(number: number) {
    const cached = opened.get(number)
    if (cached) return cached
    if (number >= clusters) throw new ZimError(`The ZIM file has no cluster ${number}.`)
    const list = await at(clusterPointers + number * 8, 16)
    const start = big(list, 0)
    const end = number + 1 < clusters ? big(list, 8) : checksum
    const raw = await at(start, end - start)
    const info = raw[0]
    const compression = info & 0x0f
    const wide = (info & 0x10) !== 0
    if (compression === 4)
      throw new ZimError("This ZIM file is compressed with xz, an older method Bunker does not read. Get a newer copy.")
    if (compression !== 0 && compression !== 1 && compression !== 5)
      throw new ZimError(`This ZIM file uses a compression method Bunker does not read (${compression}).`)
    const data = compression === 5 ? Buffer.from(Bun.zstdDecompressSync(raw.subarray(1))) : raw.subarray(1)
    const width = wide ? 8 : 4
    const read = (offset: number) => (wide ? big(data, offset) : data.readUInt32LE(offset))
    const count = read(0) / width
    const offsets = Array.from({ length: count }, (_, index) => read(index * width))
    const result = { data, offsets }
    opened.set(number, result)
    if (opened.size > 4) opened.delete(opened.keys().next().value ?? number)
    return result
  }

  async function read(target: ZimEntry) {
    if (target.cluster === undefined || target.blob === undefined)
      throw new ZimError("That entry points somewhere else and has no content of its own.")
    const { data, offsets } = await cluster(target.cluster)
    if (target.blob + 1 >= offsets.length) throw new ZimError("The ZIM file is damaged: a blob is missing.")
    return data.subarray(offsets[target.blob], offsets[target.blob + 1])
  }

  async function metadata(name: string) {
    const found = (await find("M", name)) ?? (modern ? undefined : await find("M", name))
    const target = found && (await resolve(found))
    return target ? decoder.decode(await read(target)).trim() : undefined
  }

  async function* walk(from = 0) {
    // Pointers are read a few thousand at a time, and entries in one read per run of neighbours.
    const STEP = 4096
    for (let base = from; base < entries; base += STEP) {
      const count = Math.min(STEP, entries - base)
      const pointers = await at(pathPointers + base * 8, count * 8)
      const positions = Array.from({ length: count }, (_, index) => big(pointers, index * 8))
      const low = Math.min(...positions)
      const high = Math.max(...positions)
      // Entries are normally written next to each other; if these are not, each is read on its own.
      const block = high - low < 8 * 1024 * 1024 ? await at(low, high - low + 8192) : undefined
      for (const [offset, position] of positions.entries()) {
        const local = block ? parseEntry(block.subarray(position - low), base + offset, mimes) : undefined
        yield local ?? (await entryAt(position, base + offset))
      }
    }
  }

  return {
    file,
    entries,
    clusters,
    version: `${major}.${minor}`,
    modern,
    entry,
    find,
    resolve,
    read,
    metadata,
    walk,
    close: () => handle.close(),
  }
}
