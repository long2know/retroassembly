import { attemptAsync } from 'es-toolkit'
import type { Nostalgist } from 'nostalgist'
import { ArchiveIndex, maxWHDArchiveSize } from './puae-archive.ts'
import { unpackPuaeImage } from './puae-image.ts'
import { getPuaeDiscProfile, getWHDInstall, PuaeBootError } from './puae-media.ts'

export const maxPuaeHardfileSize = maxWHDArchiveSize
export const maxPuaeCDSize = 768 * 1024 * 1024
const blockSize = 512

interface PuaeFileSystem {
  mkdirTree: (path: string) => void
  writeFile: (path: string, bytes: Uint8Array) => void
}

interface StorageSource {
  bytes: Uint8Array<ArrayBuffer>
  extension: '.chd' | '.hdf' | '.hdz' | '.iso'
  firmware: Map<string, Uint8Array<ArrayBuffer>>
  mountedPath?: string
  prepareInstall?: (install: ReturnType<typeof getWHDInstall>) => Promise<{
    mount: (fs: PuaeFileSystem) => void
    options: { rom: { fileContent: Blob; fileName: string } }
  }>
}

function check(valid: boolean) {
  if (!valid) {
    throw new Error('Invalid Amiga storage image')
  }
}

function text(view: DataView, offset: number, length: number) {
  check(offset + length <= view.byteLength)
  return String.fromCodePoint(...new Uint8Array(view.buffer, view.byteOffset + offset, length))
}

function verifyChecksum(block: DataView, words = blockSize / 4) {
  check(words <= blockSize / 4)
  let sum = 0
  for (let i = 0; i < words; i += 1) {
    sum += block.getUint32(i * 4)
  }
  check(sum % 2 ** 32 === 0)
}

function sector(view: DataView, index: number) {
  const offset = index * blockSize
  check(offset + blockSize <= view.byteLength)
  return new DataView(view.buffer, view.byteOffset + offset, blockSize)
}

function isAmigaDos(type: number) {
  // OFS/FFS, including international and directory-cache variants (DOS\0–DOS\5).
  return type >= 0x44_4f_53_00 && type <= 0x44_4f_53_05
}

function hardfileVolume(bytes: Uint8Array) {
  check(bytes.length <= maxPuaeHardfileSize)
  const disk = new DataView(bytes.buffer, bytes.byteOffset, bytes.length - (bytes.length % blockSize))
  if (isAmigaDos(disk.getUint32(0))) {
    return { bootable: true, reserved: 2, volume: disk }
  }

  // A rigid disk uses the PART DosEnvec cylinder geometry, not the whole image's midpoint.
  for (let i = 0; i < 16; i += 1) {
    const rdb = sector(disk, i)
    if (text(rdb, 0, 4) !== 'RDSK') {
      continue
    }
    check(rdb.getUint32(4) >= 37 && rdb.getUint32(16) === blockSize)
    verifyChecksum(rdb, rdb.getUint32(4))
    const partition = rdb.getUint32(28)
    const part = sector(disk, partition)
    check(text(part, 0, 4) === 'PART' && part.getUint32(4) >= 49)
    verifyChecksum(part, part.getUint32(4))
    const flags = part.getUint32(20) % 4
    check(part.getInt32(16) === -1 && flags < 2 && part.getUint32(128) >= 16)
    check(part.getUint32(132) === blockSize / 4 && part.getUint32(144) === 1)
    const cylinder = part.getUint32(140) * part.getUint32(148) * blockSize
    const start = part.getUint32(164) * cylinder
    const end = (part.getUint32(168) + 1) * cylinder
    check(start > Math.max(i, partition) * blockSize && start < end && end <= disk.byteLength)
    const volume = new DataView(disk.buffer, disk.byteOffset + start, end - start)
    check(isAmigaDos(volume.getUint32(0)) && volume.getUint32(0) === part.getUint32(192))
    return { bootable: flags === 1, reserved: part.getUint32(152), volume }
  }
  throw new Error('Expected a DOS volume or single RDB partition')
}

function readHardfile(bytes: Uint8Array) {
  const { bootable, reserved, volume } = hardfileVolume(bytes)
  const fast = volume.getUint8(3) % 2 === 1
  const used = new Uint8Array(volume.byteLength / blockSize)
  const rootId = Math.floor((used.length - 1 + reserved) / 2)
  const index = new ArchiveIndex()
  const files = new Map<string, Uint8Array>()
  const directories: string[] = []

  function claim(id: number, raw = false) {
    check(id >= reserved && id < used.length && !used[id])
    used[id] = 1
    const block = sector(volume, id)
    if (!raw) {
      verifyChecksum(block)
    }
    return block
  }

  function readFile(header: DataView, size: number) {
    const output = new Uint8Array(size)
    const dataOffset = fast ? 0 : 24
    const capacity = blockSize - dataOffset
    let offset = 0
    let sequence = 1
    let next = header.getUint32(16)
    let list = header
    for (;;) {
      // File headers and extension blocks each carry up to 72 reversed sector pointers.
      const count = list.getUint32(8)
      check(count === Math.min(72, Math.ceil((size - offset) / capacity)))
      for (let i = 0; i < count; i += 1) {
        const id = list.getUint32(308 - i * 4)
        const data = claim(id, fast)
        const length = Math.min(size - offset, capacity)
        if (!fast) {
          check(next === id && data.getUint32(0) === 8 && data.getUint32(4) === header.getUint32(4))
          check(data.getUint32(8) === sequence && data.getUint32(12) === length)
          next = data.getUint32(16)
          sequence += 1
        }
        output.set(new Uint8Array(data.buffer, data.byteOffset + dataOffset, length), offset)
        offset += length
      }
      const extension = list.getUint32(504)
      if (offset === size) {
        check(!extension && (fast || !next))
        return output
      }
      list = claim(extension)
      check(list.getUint32(0) === 16 && list.getUint32(4) === extension)
      check(list.getUint32(500) === header.getUint32(4) && list.getInt32(508) === -3)
    }
  }

  function walk(parent: number, table: DataView, prefix: string) {
    for (let slot = 0; slot < 72; slot += 1) {
      let id = table.getUint32(24 + slot * 4)
      while (id) {
        const entry = claim(id)
        check(entry.getUint32(0) === 2 && entry.getUint32(4) === id && entry.getUint32(500) === parent)
        const type = entry.getInt32(508)
        const directory = type === 2
        const length = entry.getUint8(432)
        check((directory || type === -3) && length > 0 && length <= 30)
        const name = text(entry, 433, length)
        check(!/[/\\]/u.test(name))
        const size = directory ? 0 : entry.getUint32(324)
        const path = index.add({ compressedSize: size, directory, filename: prefix + name, uncompressedSize: size })
        check(index.size <= volume.byteLength)
        if (directory) {
          directories.push(path)
          walk(id, entry, `${path}/`)
        } else {
          files.set(path, readFile(entry, size))
        }
        id = entry.getUint32(496)
      }
    }
  }

  check(reserved >= 2)
  const root = claim(rootId)
  check(root.getUint32(0) === 2 && root.getUint32(12) === 72 && root.getUint32(508) === 1)
  walk(rootId, root, '')
  const startup = [...files.keys()].find((name) => name.toLowerCase() === 's/startup-sequence')
  if (startup) {
    check(bootable && Boolean(files.get(startup)?.length))
    return { directories, files }
  }
  return { install: getWHDInstall(files) }
}

function validateIso(view: DataView) {
  const stride = view.byteLength % 2048 === 0 ? 2048 : 2352
  check(view.byteLength % stride === 0)
  const sector16 = 16 * stride
  const descriptor = stride === 2048 ? sector16 : sector16 + (view.getUint8(sector16 + 15) === 2 ? 24 : 16)
  const blocks = view.getUint32(descriptor + 80, true)
  check(text(view, descriptor, 7) === '\u0001CD001\u0001')
  check(view.getUint16(descriptor + 128, true) === 2048 && view.getUint16(descriptor + 130) === 2048)
  check(blocks > 16 && blocks <= view.byteLength / stride && blocks === view.getUint32(descriptor + 84))
}

function validateChd(view: DataView) {
  check(
    view.byteLength >= 124 && text(view, 0, 8) === 'MComprHD' && view.getUint32(8) === 124 && view.getUint32(12) === 5,
  )
  const logical = Number(view.getBigUint64(32))
  const map = Number(view.getBigUint64(40))
  const metadata = Number(view.getBigUint64(48))
  const hunk = view.getUint32(56)
  check(logical > 0 && logical <= 1024 ** 3 && logical % 2448 === 0 && view.getUint32(60) === 2448)
  check(hunk > 0 && hunk <= 1024 ** 2 && hunk % 2448 === 0 && map >= 124 && metadata >= 124)
  // Parent CHDs and codecs absent from the pinned libchdr are not standalone playable images.
  check(new Uint8Array(view.buffer, view.byteOffset + 104, 20).every((byte) => byte === 0))
  for (let offset = 16; offset < 32; offset += 4) {
    check(!view.getUint32(offset) || ['cdzl', 'cdlz', 'cdfl', 'zlib'].includes(text(view, offset, 4)))
  }
  const hunks = Math.ceil(logical / hunk)
  if (view.getUint32(16)) {
    const size = view.getUint32(map)
    check(size > 0 && size <= 16 * hunks + 4096 && map + 16 + size <= view.byteLength)
  } else {
    check(map + hunks * 4 <= view.byteLength)
    for (let i = 0; i < hunks; i += 1) {
      const data = view.getUint32(map + i * 4)
      check(!data || (data + 1) * hunk <= view.byteLength)
    }
  }
  const seen = new Set<number>()
  let hasData = false
  for (let offset = metadata; offset; offset = Number(view.getBigUint64(offset + 8))) {
    check(offset >= 124 && seen.size < 128 && !seen.has(offset))
    seen.add(offset)
    const length = view.getUint32(offset + 4) % 2 ** 24
    check(offset + 16 + length <= view.byteLength)
    if (['CHTR', 'CHT2'].includes(text(view, offset, 4))) {
      check(length <= 512)
      hasData ||= /^TRACK:1 TYPE:MODE[12]\w* SUBTYPE:\w+ FRAMES:[1-9]\d*/u.test(text(view, offset + 16, length))
    }
  }
  check(hasData)
}

export async function preparePuaeStorage<T extends Parameters<typeof Nostalgist.prepare>[0]>(
  options: T,
  { bytes, extension, firmware, mountedPath, prepareInstall }: StorageSource,
) {
  if (extension === '.iso' || extension === '.chd') {
    const disc = getPuaeDiscProfile(mountedPath)
    if (disc.bioses.some(({ name }) => !firmware.get(name)?.length)) {
      throw new PuaeBootError(disc.firmwareError)
    }
    try {
      check(bytes.length <= maxPuaeCDSize)
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      if (extension === '.iso') {
        validateIso(view)
      } else {
        validateChd(view)
      }
    } catch {
      throw new PuaeBootError(disc.imageError)
    }
    return { options: { ...options, rom: { fileContent: bytes, fileName: `Disc${extension}` } } }
  }

  const [, disk] = await attemptAsync(async () => {
    check(extension === '.hdf' || extension === '.hdz')
    return readHardfile(extension === '.hdz' ? await unpackPuaeImage(bytes, '.hdf') : bytes)
  })
  if (!disk) {
    throw new PuaeBootError('error.amigaHardfile')
  }
  if (disk.install) {
    if (!prepareInstall) {
      throw new PuaeBootError('error.amigaHardfile')
    }
    const install = await prepareInstall(disk.install)
    return { mount: install.mount, options: { ...options, rom: install.options.rom } }
  }

  // PUAE 2245d34's single-threaded WASM cannot open uaehf.device. Boot the disk’s
  // own Startup-Sequence via a writable in-memory directory, never a host path.
  const { directories, files } = disk
  const config = new Blob(['filesystem2=rw,DH0:Hardfile:"/Hardfile/",0\n'])
  return {
    mount(fs: PuaeFileSystem) {
      fs.mkdirTree('/Hardfile')
      for (const directory of directories) {
        fs.mkdirTree(`/Hardfile/${directory}`)
      }
      for (const [name, content] of files) {
        fs.writeFile(`/Hardfile/${name}`, content)
      }
    },
    options: { ...options, rom: { fileContent: config, fileName: 'Hardfile.uae' } },
  }
}
