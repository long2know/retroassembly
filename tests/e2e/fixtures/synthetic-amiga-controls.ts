import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const syntheticAmigaControlsPlaylist = 'Homebrew/Controls.m3u'
export const syntheticAmigaControlsDisk = 'Homebrew/Input One.adf'
export const syntheticAmigaControlsRomCount = 3

export function controlProgram(color: string) {
  // Latch the last input so that resuming and rebooting are visibly different.
  const code = [
    '33fc03ff00dff09633fc000000dff100', // stop display DMA, no bitplanes
    `303c0${color}`, // move.w #color,d0
    '323900dff00a', // move.w JOY0DAT,d1
    '343900dff00a', // loop: move.w JOY0DAT,d2
    'b4416704303c0da23202', // mouse movement, then update d1
    '0839000600bfe0016604303c0d2d', // CIA-A PRA bit 6: mouse left
    '0839000700bfe0016604303c02d4', // CIA-A PRA bit 7: joystick fire
    '0c3900bf00bfec016604303c02cf', // CIA-A serial register: A down
    '33c000dff18060be', // move.w d0,COLOR00; bra.s loop
  ]
  return Buffer.from(code.join(''), 'hex')
}

export function controlDisk(color: string) {
  const disk = Buffer.alloc(880 * 1024)
  disk.write('DOS')
  disk.writeUInt32BE(880, 8)
  controlProgram(color).copy(disk, 12)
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

export async function writeSyntheticAmigaControlsMount(root: string) {
  const playlist = path.join(root, 'amiga', syntheticAmigaControlsPlaylist)
  const dir = path.dirname(playlist)
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(root, 'amiga', syntheticAmigaControlsDisk), controlDisk('35d'))
  await writeFile(path.join(dir, 'Input Two.adf'), controlDisk('b43'))
  await writeFile(playlist, 'Input One.adf\nInput Two.adf\n')
}
