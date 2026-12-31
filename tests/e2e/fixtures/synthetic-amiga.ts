import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js'
import {
  controlDisk,
  syntheticAmigaControlsRomCount,
  writeSyntheticAmigaControlsMount,
} from './synthetic-amiga-controls.ts'
import { syntheticAmigaHardfileRomCount, writeSyntheticAmigaHardfileMount } from './synthetic-amiga-hardfile.ts'

export const syntheticAmigaMedia = {
  adf: { create: bootDisk, fileName: 'Homebrew/Teal Signal.adf' },
  adz: { create: () => gzipSync(bootDisk('69f')), fileName: 'Homebrew/Ice Signal.adz' },
  cd32: { create: opticalImage, fileName: 'Phase Signal.iso', system: 'amigacd32' },
  cdtv: { create: opticalImage, fileName: 'Phase Signal.iso', system: 'cdtv' },
  dms: { create: storedDms, fileName: 'Homebrew/Deep Signal.dms' },
  floppyZip: {
    create: () => floppyZip(bootDisk('2ca')),
    fileName: 'Polar Signal (1992)(Demo Studio)[cr Group].zip',
    system: 'amiga600',
  },
  installer: { create: () => whdZip(true), fileName: 'Installers/Signal Installer.zip' },
  lha: { create: whdLha, fileName: 'Installed/Orchid Signal.lha' },
  paddedAdz: {
    create: () => gzipSync(Buffer.concat([controlDisk('73b'), Buffer.alloc(1)])),
    fileName: 'Homebrew/Padded Floppy Signal.adz',
    system: 'amiga1200',
  },
  zip: { create: whdZip, fileName: 'Installed/Amber Signal.zip' },
}

// The M3U order deliberately disagrees with both filename and disk-number sorting.
export const syntheticOrbitDisks = [
  { create: () => floppyZip(bootDisk('3ad', 'b4d')), fileName: 'Orbit (1992)(Demo Studio)(Disk 2 of 3)[cr Group].zip' },
  { create: () => floppyZip(bootDisk('e63')), fileName: 'Orbit (1992)(Demo Studio)(Disk 1 of 3)[cr Group].zip' },
  { create: () => gzipSync(bootDisk('ac5')), fileName: 'Orbit (1992)(Demo Studio)(Disk 3 of 3).adz' },
]
export const syntheticNebulaDisks = Array.from({ length: 20 }, (_, index) => ({
  create: () => gzipSync(index === 19 ? controlDisk('3d6') : bootDisk((0xa_40 + index).toString(16))),
  fileName: `Nebula (Disk ${index + 1} of 20).adz`,
}))

// The two ES-DE folders contribute one card each, not one per physical file.
export const syntheticAmigaRomCount =
  Object.keys(syntheticAmigaMedia).length + syntheticAmigaControlsRomCount + syntheticAmigaHardfileRomCount + 2

const installPath = 'Collection/Beacon'
const slavePath = `${installPath}/Beacon.slave`
const dataPath = `${installPath}/data/hue.bin`
const dosDate = 0x50_21_00_00

function bootDisk(color = '2bd', changeColor?: string) {
  const disk = Buffer.alloc(880 * 1024)
  disk.write('DOS')
  disk.writeUInt32BE(880, 8)
  // Original 68000 bootblock. On Orbit's first disk only, select DF0 and
  // latch a third color when CIA-A /CHNG goes low, without resetting the guest.
  const program = [
    '33fc03ff00dff09633fc000000dff100', // stop display DMA and clear bitplanes
    changeColor ? '33fc7fff00dff09a13fc00f700bfd100' : '', // disable interrupts, select DF0
    `33fc0${color}00dff180`, // write COLOR00
    changeColor ? `0839000200bfe00166f633fc0${changeColor}00dff180` : '', // poll PRA bit 2
    '60f6',
  ]
  Buffer.from(program.join(''), 'hex').copy(disk, 12)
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

async function floppyZip(disk: Buffer) {
  const writer = new ZipWriter(new Uint8ArrayWriter(), { extendedTimestamp: false, rawLastModDate: dosDate })
  await writer.add('Readme.txt', new Uint8ArrayReader(Buffer.from('Original synthetic floppy')))
  await writer.add('Disks/Beacon.ADF', new Uint8ArrayReader(disk))
  await writer.add('Disks/Beacon.nfo', new Uint8ArrayReader(Buffer.from('Boot from DF0')))
  return await writer.close()
}

function storedDms() {
  const disk = bootDisk('82e')
  const header = Buffer.alloc(56)
  header.write('DMS!')
  header.writeUInt16BE(79, 18)
  header.writeUInt32BE(disk.length, 20)
  header.writeUInt32BE(disk.length, 24)
  header.writeUInt16BE(1, 50)
  header.writeUInt16BE(crc16(header.subarray(4, 54)), 54)
  const records = [header]
  // DMS mode 0: each track record carries one uncompressed DD cylinder.
  const size = 22 * 512
  for (let cylinder = 0; cylinder < 80; cylinder += 1) {
    const data = disk.subarray(cylinder * size, (cylinder + 1) * size)
    const track = Buffer.alloc(20)
    track.write('TR')
    track.writeUInt16BE(cylinder, 2)
    for (const offset of [6, 8, 10]) {
      track.writeUInt16BE(size, offset)
    }
    let sum = 0
    for (const byte of data) {
      sum += byte
    }
    track.writeUInt16BE(sum % 65_536, 14)
    track.writeUInt16BE(crc16(data), 16)
    track.writeUInt16BE(crc16(track.subarray(0, 18)), 18)
    records.push(track, data)
  }
  return Buffer.concat(records)
}

function opticalImage() {
  // ISO-9660 volume descriptors only. No CD32 firmware or game content.
  const image = Buffer.alloc(18 * 2048)
  const volume = image.subarray(16 * 2048, 17 * 2048)
  volume.write('\u0001CD001\u0001')
  volume.write('PHASE SIGNAL'.padEnd(32), 40)
  volume.writeUInt32LE(18, 80)
  volume.writeUInt32BE(18, 84)
  volume.writeUInt16LE(2048, 128)
  volume.writeUInt16BE(2048, 130)
  image[17 * 2048] = 255
  image.write('CD001\u0001', 17 * 2048 + 1)
  return image
}

export function whdSlave() {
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

function crc16(data: Buffer) {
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
  header.writeUInt16LE(crc16(data), header.length - 2)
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
  for (const media of Object.values(syntheticAmigaMedia)) {
    const file = path.join(root, 'system' in media ? media.system : 'amiga', media.fileName)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, await media.create())
  }
  const orbit = path.join(root, 'amiga1200', 'Orbit.m3u')
  await mkdir(orbit, { recursive: true })
  await writeFile(path.join(orbit, 'Orbit.m3u'), syntheticOrbitDisks.map(({ fileName }) => fileName).join('\r\n'))
  for (const { create, fileName } of syntheticOrbitDisks) {
    await writeFile(path.join(orbit, fileName), await create())
  }
  const nebula = path.join(root, 'amiga', 'Nebula.m3u')
  await mkdir(nebula, { recursive: true })
  for (const { create, fileName } of syntheticNebulaDisks.toReversed()) {
    await writeFile(path.join(nebula, fileName), create())
  }
  await writeSyntheticAmigaControlsMount(root)
  await writeSyntheticAmigaHardfileMount(root)
}
