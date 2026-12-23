import { inflateRawSync } from 'node:zlib'

const EOCD = 0x06054b50
const CENTRAL = 0x02014b50
const LOCAL = 0x04034b50

export function readZipText(buffer: Buffer, namePattern: RegExp): string | null {
  let eocd = -1
  for (let index = buffer.length - 22; index >= Math.max(0, buffer.length - 65_557); index -= 1) {
    if (buffer.readUInt32LE(index) === EOCD) {
      eocd = index
      break
    }
  }
  if (eocd === -1) return null
  const count = buffer.readUInt16LE(eocd + 10)
  const centralOffset = buffer.readUInt32LE(eocd + 16)
  if (centralOffset > buffer.length) return null
  const entries: { method: number; compressedSize: number; localOffset: number; name: string }[] = []
  let offset = centralOffset
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== CENTRAL) return null
    const method = buffer.readUInt16LE(offset + 10)
    const compressedSize = buffer.readUInt32LE(offset + 20)
    const nameLength = buffer.readUInt16LE(offset + 28)
    const extraLength = buffer.readUInt16LE(offset + 30)
    const commentLength = buffer.readUInt16LE(offset + 32)
    const localOffset = buffer.readUInt32LE(offset + 42)
    if (offset + 46 + nameLength + extraLength + commentLength > buffer.length) return null
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8')
    entries.push({ method, compressedSize, localOffset, name })
    offset += 46 + nameLength + extraLength + commentLength
  }
  for (const entry of entries) {
    if (!namePattern.test(entry.name)) continue
    // The entry's payload must stop at the next local header or the central directory.
    const nextOffset = entries.reduce(
      (next, candidate) =>
        candidate.localOffset > entry.localOffset && candidate.localOffset < next ? candidate.localOffset : next,
      centralOffset,
    )
    if (entry.localOffset + 30 > buffer.length || buffer.readUInt32LE(entry.localOffset) !== LOCAL) return null
    const localName = buffer.readUInt16LE(entry.localOffset + 26)
    const localExtra = buffer.readUInt16LE(entry.localOffset + 28)
    const start = entry.localOffset + 30 + localName + localExtra
    const end = start + entry.compressedSize
    if (start > nextOffset || end > nextOffset || end > buffer.length) return null
    const data = buffer.subarray(start, end)
    if (entry.method === 0) return data.toString('utf8')
    if (entry.method === 8) {
      try {
        return inflateRawSync(data).toString('utf8')
      } catch {
        return null
      }
    }
    return null
  }
  return null
}
