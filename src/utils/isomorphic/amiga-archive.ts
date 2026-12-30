export const maxWHDArchiveSize = 128 * 1024 * 1024
export const maxAmigaFloppyBytes = 11 * 1024 * 1024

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

export class ArchiveIndex {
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
