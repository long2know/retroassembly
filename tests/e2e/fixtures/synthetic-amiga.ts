import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js'
import { syntheticAmigaControlsRomCount, writeSyntheticAmigaControlsMount } from './synthetic-amiga-controls.ts'

export const syntheticAmigaMedia = {
  adf: { create: bootDisk, fileName: 'Homebrew/Teal Signal.adf' },
  installer: { create: () => whdZip(true), fileName: 'Installers/Signal Installer.zip' },
  lha: { create: whdLha, fileName: 'Installed/Orchid Signal.lha' },
  zip: { create: whdZip, fileName: 'Installed/Amber Signal.zip' },
}
export const syntheticAmigaRomCount = Object.keys(syntheticAmigaMedia).length + syntheticAmigaControlsRomCount

const installPath = 'Collection/Beacon'
const slavePath = `${installPath}/Beacon.slave`
const dataPath = `${installPath}/data/hue.bin`
const dosDate = 0x50_21_00_00

function bootDisk() {
  const disk = Buffer.alloc(880 * 1024)
  disk.write('DOS')
  disk.writeUInt32BE(880, 8)
  // Original 68000 bootblock: stop display DMA, clear bitplanes and loop writing COLOR00 = $2bd.
  Buffer.from('33fc03ff00dff09633fc000000dff10033fc02bd00dff18060f6', 'hex').copy(disk, 12)
  let sum = 0
  for (let offset = 0; offset < 1024; offset += 4) {
    sum += disk.readUInt32BE(offset)
    if (sum > 0xff_ff_ff_ff) {
      sum -= 0xff_ff_ff_ff
    }
  }
  disk.writeUInt32BE(0xff_ff_ff_ff - sum, 4)
  return disk
}

function whdSlave() {
  // WHDLoad v17, one AmigaDOS HUNK_CODE. Both installs run the same program;
  // the display color must come from the installed data, not the slave.
  const code = Buffer.alloc(128)
  code.writeUInt32BE(0x70_ff_4e_75)
  code.write('WHDLOADS', 4)
  code.writeUInt16BE(17, 12)
  code.writeUInt32BE(0x08_00_00, 16)
  code.writeUInt16BE(52, 24)
  // Preserve resload in A2, load hue.bin via resload_LoadFile(A0=name, A1=$4000).
  // Stop DMA, clear bitplanes, and loop copying the first word to COLOR00.
  const program = Buffer.from('244841fa002443f840004eaa000833fc03ff00dff09633fc000000dff10033f8400000dff18060f6', 'hex')
  program.copy(code, 52)
  let cursor = 52 + program.length
  cursor += code.write('hue.bin', cursor) + 1
  for (const [offset, text] of [
    [26, 'data'],
    [36, 'Beacon'],
    [38, 'Homebrew'],
    [40, 'QA'],
  ] as const) {
    code.writeUInt16BE(cursor, offset)
    cursor += code.write(text, cursor) + 1
  }
  const header = Buffer.alloc(32)
  const words = code.length / 4
  for (const [index, value] of [1011, 0, 1, 0, 0, words, 1001, words].entries()) {
    header.writeUInt32BE(value, index * 4)
  }
  return Buffer.concat([header, code, Buffer.from('000003f2', 'hex')])
}

async function whdZip(installerOnly = false) {
  const writer = new ZipWriter(new Uint8ArrayWriter(), { extendedTimestamp: false, rawLastModDate: dosDate })
  await writer.add(slavePath, new Uint8ArrayReader(whdSlave()))
  const name = installerOnly ? `${installPath}/Install` : dataPath
  const data = installerOnly ? Buffer.from('(message "Insert disk")') : Buffer.from([0x0e, 0xc3])
  await writer.add(name, new Uint8ArrayReader(data))
  return await writer.close()
}

function lhaCrc16(data: Buffer) {
  // CRC-16/ARC shift register, least significant bit first (taps $a001).
  const bits = new Uint8Array(16)
  for (const byte of data) {
    for (let bit = 0; bit < 8; bit += 1) {
      const feedback = (bits[0] + Math.trunc(byte / 2 ** bit)) % 2
      bits.copyWithin(0, 1)
      bits[15] = feedback
      bits[13] = (bits[13] + feedback) % 2
      bits[0] = (bits[0] + feedback) % 2
    }
  }
  return Number.parseInt(bits.toReversed().join(''), 2)
}

function lhaEntry(name: string, data: Buffer, compressed?: Buffer) {
  const header = Buffer.alloc(24 + name.length)
  header[0] = header.length - 2
  header.write(compressed ? '-lh5-' : '-lh0-', 2)
  header.writeUInt32LE((compressed ?? data).length, 7)
  header.writeUInt32LE(data.length, 11)
  header.writeUInt32LE(dosDate, 15)
  header[19] = 0x20
  header[21] = name.length
  header.write(name, 22)
  header.writeUInt16LE(lhaCrc16(data), header.length - 2)
  for (const byte of header.subarray(2)) {
    header[1] += byte
  }
  return Buffer.concat([header, compressed ?? data])
}

function whdLha() {
  // One LH5 block with single-symbol Huffman tables: 32 literals of $0b.
  const data = Buffer.alloc(32, 0x0b)
  const compressed = Buffer.from([0, data.length, 0, 0, 0, 0xb0, 0])
  return Buffer.concat([lhaEntry(slavePath, whdSlave()), lhaEntry(dataPath, data, compressed), Buffer.alloc(1)])
}

export async function writeSyntheticAmigaMount(root: string) {
  for (const { create, fileName } of Object.values(syntheticAmigaMedia)) {
    const file = path.join(root, 'amiga', fileName)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, await create())
  }
  await writeSyntheticAmigaControlsMount(root)
}
