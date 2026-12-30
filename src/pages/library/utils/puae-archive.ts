import { type FileEntry, Uint8ArrayReader, Uint8ArrayWriter, ZipReader } from '@zip.js/zip.js'

export const maxWHDArchiveSize = 128 * 1024 * 1024
type DecodeLha = (archive: Uint8Array, output: Uint8Array) => Promise<void>

interface ArchiveEntry {
  compressedSize: number
  directory: boolean
  filename: string
  uncompressedSize: number
}

function check(valid: boolean) {
  if (!valid) {
    throw new Error('Invalid WHDLoad archive')
  }
}

class ArchiveIndex {
  size = 0
  private readonly entries = new Set<string>()
  private readonly paths = new Map<string, string>()

  add({ compressedSize: packed, directory, filename, uncompressedSize: size }: ArchiveEntry) {
    this.size += size
    check(
      this.entries.size < 4096 &&
        Number.isSafeInteger(this.size) &&
        this.size <= maxWHDArchiveSize &&
        packed >= 0 &&
        size <= 1000 * Math.max(1, packed) &&
        (!directory || !size),
    )
    const name = filename.replaceAll('\\', '/').replace(/^(?:\.\/)+/u, '')
    const path = directory ? name.replace(/\/$/u, '') : name
    const parts = path.split('/')
    check(path.length <= 512 && parts.length <= 32 && !this.entries.has(path))
    this.entries.add(path)
    let prefix = ''
    for (const [index, part] of parts.entries()) {
      check(
        Boolean(part) &&
          part !== '.' &&
          part !== '..' &&
          !/[\p{Cc}\uFFFD:"|<>]|%[\da-f]{2}/iu.test(part) &&
          !Object.hasOwn(Object.prototype, part),
      )
      const item = prefix + part
      const key = item.normalize('NFC').toLowerCase()
      prefix = directory || index < parts.length - 1 ? `${item}/` : item
      // AmigaDOS is case-insensitive; include implicit folders and file/folder conflicts.
      check(!this.paths.has(key) || this.paths.get(key) === prefix)
      this.paths.set(key, prefix)
    }
    return path
  }
}

async function readZip(archive: Uint8Array) {
  const reader = new ZipReader(new Uint8ArrayReader(archive), {
    checkCrc32: true,
    checkOverlappingEntry: true,
    filenameValidation: 'balanced',
    strictness: 'strict',
  })
  try {
    const index = new ArchiveIndex()
    const entries: { entry: FileEntry; name: string }[] = []
    for await (const entry of reader.getEntriesGenerator()) {
      check(!entry.encrypted && !entry.symlink && [0, 8].includes(entry.compressionMethod))
      const name = index.add(entry)
      if (!entry.directory) {
        entries.push({ entry, name })
      }
    }
    const files = new Map<string, Uint8Array>()
    for (const { entry, name } of entries) {
      // zip.js bounds output by the declared size while streaming, before writing.
      files.set(name, await entry.getData(new Uint8ArrayWriter()))
    }
    return files
  } finally {
    await reader.close()
  }
}

async function readLha(archive: Uint8Array, decode: DecodeLha) {
  const index = new ArchiveIndex()
  const entries: { name: string; offset: number; size: number }[] = []
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength)
  const text = new TextDecoder('latin1')
  let start = 0
  while (start < archive.length - 1) {
    check(start + 24 <= archive.length)
    const method = text.decode(archive.subarray(start + 2, start + 7))
    const directory = method === '-lhd-'
    const packed = view.getUint32(start + 7, true)
    const size = view.getUint32(start + 11, true)
    const level = archive[start + 20]
    check(level <= 2 && /^-lh[04-7d]-$/u.test(method))
    const basicEnd = start + (level === 2 ? 26 : archive[start] + 2)
    const nameEnd = start + 22 + archive[start + 21]
    check(basicEnd <= archive.length && (level === 2 || nameEnd + 2 <= basicEnd))
    let name = level === 2 ? '' : text.decode(archive.subarray(start + 22, nameEnd))
    let folder = ''
    let mode = 0
    let data = basicEnd
    if (level === 0) {
      if (nameEnd + 2 < basicEnd && archive[nameEnd + 2] === 0x55) {
        check(nameEnd + 10 <= basicEnd)
        mode = view.getUint16(nameEnd + 8, true)
      }
    } else {
      check(level === 2 || nameEnd + 5 === basicEnd)
      const seen = new Set<number>()
      let length = view.getUint16(data - 2, true)
      while (length) {
        const type = archive[data]
        check(length >= 3 && data + length <= archive.length && !seen.has(type))
        seen.add(type)
        const field = archive.subarray(data + 1, data + length - 2)
        if (type === 1) {
          const extended = text.decode(field)
          check(!name || name === extended)
          name = extended
        } else if (type === 2) {
          folder = `${text.decode(field).replaceAll('\u00FF', '/').replace(/\/$/u, '')}/`
        } else if (type === 0x50) {
          check(field.length === 2)
          mode = view.getUint16(data + 1, true)
        }
        data += length
        length = view.getUint16(data - 2, true)
      }
      check(level !== 2 || data === start + view.getUint16(start, true))
    }
    // Level 1 alone counts the extension chain in the packed size.
    const end = (level === 1 ? basicEnd : data) + packed
    const compressed = end - data
    const fileType = Math.trunc(mode / 0x10_00)
    check(end <= archive.length && (!fileType || fileType === (directory ? 4 : 8)))
    check((method !== '-lh0-' || compressed === size) && (!directory || !compressed))
    const offset = index.size
    const path = index.add({ compressedSize: compressed, directory, filename: folder + name, uncompressedSize: size })
    if (!directory) {
      entries.push({ name: path, offset, size })
    }
    start = end
  }
  check(entries.length > 0 && (start === archive.length || archive[start] === 0))
  const output = new Uint8Array(index.size)
  await decode(archive, output)
  return new Map(entries.map(({ name, offset, size }) => [name, output.subarray(offset, offset + size)]))
}

export async function readWHDArchive(archive: Uint8Array, decodeLha?: DecodeLha) {
  check(archive.length > 0 && archive.length <= maxWHDArchiveSize)
  return decodeLha ? await readLha(archive, decodeLha) : await readZip(archive)
}
