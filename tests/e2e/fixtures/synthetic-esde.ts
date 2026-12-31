import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { syntheticAmigaMedia } from './synthetic-amiga.ts'
import { syntheticCover } from './synthetic-catalog.ts'

export const esdeGames = [
  {
    images: ['covers', 'screenshots'],
    stem: 'Homebrew/Beacon (1989)(Signal Lab)[cr Group][t Group]',
    system: 'amiga600',
  },
  { images: ['3dboxes', 'miximages', 'screenshots'], stem: 'Shelf/Box Signal', system: 'amiga1200' },
  { images: ['miximages', 'screenshots'], stem: 'Shelf/Mixed Signal', system: 'amiga1200' },
  { images: ['screenshots'], stem: 'Shelf/Screen Signal', system: 'amiga1200' },
] as const

// Original geometric WebP (128×96) and two-frame VP8 WebM (96×64), encoded once so CI needs no media tools.
const screenshot = Buffer.from(
  'UklGRm4AAABXRUJQVlA4TGEAAAAvf8AXAC9AFmDibzOZnd0BFIyito0YPqVQ9EdpzwdBtk2GMYWzXuNQt5n/yO+oSqFxwDoohCTJOYVTWIVTOIX3l8k5f0X0fwLMN6FEHSEAsJW6fuY7Rx2rHVe3YCp2HO6eAA==',
  'base64',
)
const video = Buffer.from(
  `GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwH/////////EU2bdKtNu4tTq4QVSalmU6yBoU27i1Or
  hBZUrmtTrIG7TbuMU6uEElTDZ1OsggEI7AEAAAAAAABoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
  AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmlSrX
  sYMPQkBNgIRMYXZmV0GETGF2ZhZUrmvIrgEAAAAAAAA/14EBc8WIAAAAAAAAAAGcgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPj
  g4QdzWUA4JCwgWC6gUCagQJVsIRVuYEBElTDZ6xzc6ljwItjxYgAAAAAAAAAAWfImEWjh0VOQ09ERVJEh4tMYXZjIGxpYnZw
  eB9DtnXy54EAo9WBAACA8AQAnQEqYABAAABHCIWFiIWEiAICAnXUAfwB5SogfwBA4Rqs8zFcXWAOUMEFnbDiAP7+riqfKz1d
  6+w2+nd6d3+Bj/jnu8+DXpK3pK3/pAAAo5aBAfQA0QEABRCsABgAGFgv9AAIhSgA`,
  'base64',
)

export async function writeSyntheticEsde(root: string, manual: Buffer) {
  async function write(relative: string, data: string | Buffer) {
    const file = path.join(root, relative)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, data)
  }

  const disk = syntheticAmigaMedia.adz.create()
  for (const { images, stem, system } of esdeGames) {
    await write(`roms/${system}/${stem}.adz`, disk)
    for (const kind of images) {
      const extension = kind === 'screenshots' ? 'webp' : 'png'
      const image = kind === 'screenshots' ? screenshot : syntheticCover(kind === '3dboxes' ? 2 : 1)
      await write(`downloaded_media/${system}/${kind}/${stem}.${extension}`, image)
    }
  }

  const { stem, system } = esdeGames[0]
  await write(
    `gamelists/${system}/gamelist.xml`,
    `<gameList><game>
      <path>./${stem}.zip</path>
      <name>Signal Relay</name>
      <desc>Match the lights &amp; guide the beacon home.</desc>
      <developer>Signal Lab</developer><publisher>Beacon Works</publisher>
      <releasedate>19890723T000000</releasedate><genre>Puzzle</genre><players>1-2</players>
    </game></gameList>`,
  )
  await write(`downloaded_media/${system}/videos/${stem}.webm`, video)
  await write(`downloaded_media/${system}/manuals/${stem}.pdf`, manual)
}
