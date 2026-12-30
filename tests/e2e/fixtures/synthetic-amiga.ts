import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const syntheticAmigaDisk = 'Homebrew/Teal Signal.adf'
export const syntheticAmigaRomCount = 1

export async function writeSyntheticAmigaMount(root: string) {
  const file = path.join(root, 'amiga', syntheticAmigaDisk)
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
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, disk)
}
