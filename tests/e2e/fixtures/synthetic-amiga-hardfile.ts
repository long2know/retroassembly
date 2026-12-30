import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js'
import { controlProgram } from './synthetic-amiga-controls.ts'

const blockSize = 512
const blocks = 2048

function checksum(block: Buffer, word: number) {
  let sum = 0
  for (let offset = 0; offset < block.length; offset += 4) {
    sum += block.readUInt32BE(offset)
  }
  block.writeUInt32BE((2 ** 32 - (sum % 2 ** 32)) % 2 ** 32, word * 4)
}

function directoryHash(name: string) {
  let hash = name.length
  for (const byte of Buffer.from(name.toUpperCase())) {
    hash = (hash * 13 + byte) % 2048
  }
  return hash % 72
}

function executable(color: string) {
  // Disable interrupts before running the same color latch as the floppy.
  // Pad the hunk past 72 blocks to exercise extension lists on OFS and FFS.
  const program = Buffer.alloc(37 * 1024)
  program.write('33fc7fff00dff09a', 'hex')
  controlProgram(color).copy(program, 8)
  const header = Buffer.alloc(32)
  const words = program.length / 4
  for (const [index, value] of [1011, 0, 1, 0, 0, words, 1001, words].entries()) {
    header.writeUInt32BE(value, index * 4)
  }
  return Buffer.concat([header, program, Buffer.from('000003f2', 'hex')])
}

export function syntheticAmigaHardfile(color: string, ffs = false, slave?: Buffer) {
  const disk = Buffer.alloc(blockSize * blocks)
  disk.write('DOS')
  disk[3] = Number(ffs)
  const root = blocks / 2
  const bitmap = root + 1
  let lastUsed = root
  function block(number: number) {
    lastUsed = Math.max(number, lastUsed)
    return disk.subarray(number * blockSize, (number + 1) * blockSize)
  }
  function entry(id: number, parent: number, name: string) {
    const header = block(id)
    header.writeUInt32BE(2)
    header[432] = header.write(name, 433)
    header.writeInt32BE(parent ? 2 : 1, 508)
    if (parent) {
      header.writeUInt32BE(id, 4)
      header.writeUInt32BE(parent, 500)
      block(parent).writeUInt32BE(id, 24 + directoryHash(name) * 4)
    }
    return header
  }
  function file(header: Buffer, contents: Buffer) {
    const id = header.readUInt32BE(4)
    const capacity = ffs ? 512 : 488
    const count = Math.ceil(contents.length / capacity)
    header.writeInt32BE(-3, 508)
    header.writeUInt32BE(Math.min(count, 72), 8)
    header.writeUInt32BE(id + 1, 16)
    header.writeUInt32BE(contents.length, 324)
    const extension = id + 1 + count
    const list = count > 72 ? block(extension) : header
    if (count > 72) {
      header.writeUInt32BE(extension, 504)
      list.writeUInt32BE(16)
      list.writeUInt32BE(extension, 4)
      list.writeUInt32BE(count - 72, 8)
      list.writeUInt32BE(id, 500)
      list.writeInt32BE(-3, 508)
    }
    for (let i = 0; i < count; i += 1) {
      const sector = id + 1 + i
      const data = block(sector)
      const chunk = contents.subarray(i * capacity, (i + 1) * capacity)
      const pointers = i < 72 ? header : list
      pointers.writeUInt32BE(sector, 308 - (i % 72) * 4)
      if (ffs) {
        data.set(chunk)
      } else {
        data.writeUInt32BE(8)
        data.writeUInt32BE(id, 4)
        data.writeUInt32BE(i + 1, 8)
        data.writeUInt32BE(chunk.length, 12)
        data.writeUInt32BE(i + 1 === count ? 0 : sector + 1, 16)
        data.set(chunk, 24)
        checksum(data, 5)
      }
    }
    if (count > 72) {
      checksum(list, 5)
    }
    checksum(header, 5)
  }
  const volume = entry(root, 0, 'Homebrew')
  volume.writeUInt32BE(72, 12)
  volume.writeInt32BE(-1, 312)
  volume.writeUInt32BE(bitmap, 316)
  const folder = entry(root + 2, root, slave ? 'data' : 'S')
  if (slave) {
    file(entry(root + 3, root + 2, 'hue.bin'), Buffer.from(`0${color}`, 'hex'))
    file(entry(root + 5, root, 'Beacon.slave'), slave)
  } else {
    file(entry(root + 3, root + 2, 'Startup-Sequence'), Buffer.from('SYS:Beacon\n'))
    file(entry(root + 5, root, 'Beacon'), executable(color))
    if (ffs) {
      // A slave on a self-booting hardfile must not supersede its startup script.
      file(entry(lastUsed + 1, root, 'Unused.slave'), Buffer.from('Not the boot program'))
    }
  }
  checksum(folder, 5)
  checksum(volume, 5)

  const free = block(bitmap)
  for (let id = 2; id < blocks; id += 1) {
    if (id < root || id > lastUsed) {
      const offset = 4 + Math.floor((id - 2) / 32) * 4
      free.writeUInt32BE(free.readUInt32BE(offset) + 2 ** ((id - 2) % 32), offset)
    }
  }
  checksum(free, 0)
  return disk
}

export function syntheticAmigaRdb() {
  // Two cylinders of drive metadata, then a bootable OFS partition.
  const table = Buffer.alloc(64 * blockSize)
  const rdb = table.subarray(0, 256)
  const partition = table.subarray(blockSize, blockSize + 256)
  rdb.write('RDSK')
  partition.write('PART')
  for (const header of [rdb, partition]) {
    header.writeUInt32BE(64, 4)
    header.writeUInt32BE(7, 12)
  }
  rdb.writeUInt32BE(blockSize, 16)
  rdb.fill(0xff, 24, 64)
  rdb.writeUInt32BE(1, 28)
  rdb.writeUInt32BE(66, 64)
  rdb.writeUInt32BE(32, 68)
  rdb.writeUInt32BE(1, 72)
  rdb.writeUInt32BE(63, 132)
  rdb.writeUInt32BE(2, 136)
  rdb.writeUInt32BE(65, 140)
  rdb.writeUInt32BE(32, 144)
  rdb.writeUInt32BE(1, 152)
  partition.writeInt32BE(-1, 16)
  partition.writeUInt32BE(1, 20)
  partition[36] = partition.write('DH0', 37)
  const environment = [16, 128, 0, 1, 1, 32, 2, 0, 0, 2, 65, 30, 0, 0x7f_ff_ff_ff, 0xff_ff_ff_fe, 0, 0x44_4f_53_00]
  for (const [index, value] of environment.entries()) {
    partition.writeUInt32BE(value, 128 + index * 4)
  }
  checksum(rdb, 2)
  checksum(partition, 2)
  return Buffer.concat([table, syntheticAmigaHardfile('3d7')])
}

async function zippedHardfile(disk = syntheticAmigaHardfile('e75')) {
  const writer = new ZipWriter(new Uint8ArrayWriter(), { extendedTimestamp: false, rawLastModDate: 0x50_21_00_00 })
  await writer.add('Inner Folder/Copper (AGA).HDF', new Uint8ArrayReader(disk))
  return await writer.close()
}

export async function installedHardfile() {
  const { whdSlave } = await import('./synthetic-amiga.ts')
  return syntheticAmigaHardfile('9d2', true, whdSlave())
}

export const syntheticAmigaHardfileMedia = [
  { color: 'e75', create: zippedHardfile, fileName: 'Amiga - Hardfiles - HDF/Copper Signal (AGA) [!].zip' },
  { color: '3d7', create: syntheticAmigaRdb, fileName: 'Homebrew/Emerald Signal.hdf' },
  { color: '6ae', create: () => gzipSync(syntheticAmigaHardfile('6ae', true)), fileName: 'Homebrew/Sky Signal.hdz' },
  { color: '9d2', create: installedHardfile, fileName: 'Installed/Lime Signal.hdf' },
  {
    color: 'eb5',
    create: () => gzipSync(Buffer.concat([syntheticAmigaHardfile('eb5', true), Buffer.alloc(1)])),
    fileName: 'Homebrew/Padded Drive Signal.hdz',
    restart: true,
  },
  {
    color: 'b6e',
    create: async () => gzipSync(await zippedHardfile(syntheticAmigaHardfile('b6e', true))),
    fileName: 'Homebrew/Gzipped ZIP Signal.hdz',
    restart: true,
  },
]
export const syntheticAmigaHardfileRomCount = syntheticAmigaHardfileMedia.length

export async function writeSyntheticAmigaHardfileMount(root: string) {
  for (const { create, fileName } of syntheticAmigaHardfileMedia) {
    const file = path.join(root, 'amiga', fileName)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, await create())
  }
}
