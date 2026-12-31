import { DateTime } from 'luxon'
import { SaxesParser } from 'saxes'
import type { EsdeMetadata } from '#@/constants/mounted-library.ts'
import {
  getMountedFileRevision,
  openMountedFile,
  validateMountedRelativePath,
  type MountedRoot,
} from './mounted-files.ts'

const fields = new Set(['path', 'name', 'desc', 'releasedate', 'developer', 'publisher', 'genre', 'players'])
const maxGamelistSize = 32 * 1024 * 1024

function getGamePath(path: string) {
  const relative = path.startsWith('./') ? path.slice(2) : path
  if (/^[a-z][a-z0-9+.-]*:|%[a-f0-9]{2}|[\p{Cc}\uFEFF]/iu.test(relative)) {
    return
  }
  try {
    validateMountedRelativePath(relative)
    return relative
  } catch {}
}

function getGameMetadata(game: Map<string, string>): EsdeMetadata {
  const metadata: EsdeMetadata = {
    gameDescription: game.get('desc')?.trim() || undefined,
    gameDeveloper: game.get('developer')?.trim() || undefined,
    gameGenres: game.get('genre')?.trim().replaceAll(';', ',') || undefined,
    gameName: game.get('name')?.trim() || undefined,
    gamePublisher: game.get('publisher')?.trim() || undefined,
  }
  const release = game.get('releasedate')?.trim()
  if (release && /^\d{8}(?:T\d{6})?$/u.test(release)) {
    const date = DateTime.fromISO(release, { zone: 'utc' })
    if (date.isValid && date.year > 0) {
      metadata.gameReleaseDate = date.toMillis()
    }
  }
  const players = game
    .get('players')
    ?.trim()
    .match(/^(?<min>\d{1,3})(?:\s*-\s*(?<max>\d{1,3}))?$/u)?.groups
  if (players) {
    const maximum = Number(players.max ?? players.min)
    if (Number(players.min) > 0 && maximum >= Number(players.min)) {
      metadata.gamePlayers = maximum
    }
  }
  return metadata
}

export async function readEsdeGamelist(
  root: MountedRoot,
  system: string,
  accept: (relative: string, metadata: EsdeMetadata) => void,
) {
  const parser = new SaxesParser()
  const roots = new Set<string>()
  let depth = -1
  let inGameList = false
  let count = 0
  let attributes = 0
  let game: Map<string, string> | undefined
  let field: string | undefined

  function append(text: string) {
    if (!depth && text.trim()) {
      throw new Error('Unexpected text outside the ES-DE gamelist')
    }
    if (!game || !field) {
      return
    }
    const value = (game.get(field) ?? '') + text
    if (value.length > (field === 'desc' ? 65_536 : 4096)) {
      game = undefined
      return
    }
    game.set(field, value)
  }

  parser.on('doctype', () => {
    throw new Error('ES-DE gamelists cannot contain DTDs')
  })
  parser.on('attribute', () => {
    attributes += 1
    if (attributes > 64) {
      throw new Error('Too many XML attributes')
    }
  })
  parser.on('opentag', ({ name }) => {
    depth += 1
    attributes = 0
    if (depth > 16) {
      throw new Error('Invalid ES-DE gamelist structure')
    }
    if (depth === 1) {
      if ((name !== 'gameList' && name !== 'alternativeEmulator') || roots.has(name)) {
        throw new Error('Unexpected ES-DE gamelist root')
      }
      roots.add(name)
      inGameList = name === 'gameList'
    } else if (depth === 2 && inGameList && name === 'game') {
      count += 1
      if (count > 100_000) {
        throw new Error('Too many games in ES-DE gamelist')
      }
      game = new Map()
    } else if (depth === 3 && game && fields.has(name)) {
      if (game.has(name)) {
        game = undefined
        return
      }
      field = name
      game.set(name, '')
    } else if (field) {
      game = undefined
    }
  })
  parser.on('text', append)
  parser.on('cdata', append)
  parser.on('closetag', () => {
    if (depth === 3) {
      field = undefined
    } else if (depth === 2 && game) {
      const relative = getGamePath(game.get('path') ?? '')
      if (relative) {
        accept(relative, getGameMetadata(game))
      }
      game = undefined
    }
    depth -= 1
  })

  const { handle, revision, size } = await openMountedFile(root, `${system}/gamelist.xml`)
  try {
    const info = await handle.stat()
    if (size > maxGamelistSize || info.nlink !== 1) {
      throw new Error('Oversized or linked ES-DE gamelist')
    }
    const decoder = new TextDecoder('utf-8', { fatal: true })
    const buffer = new Uint8Array(64 * 1024)
    let offset = 0
    while (offset < size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - offset), offset)
      if (!bytesRead) {
        throw new Error('Incomplete ES-DE gamelist')
      }
      const chunk = decoder.decode(buffer.subarray(0, bytesRead), { stream: true })
      if (offset === 0) {
        // ES-DE may write alternativeEmulator alongside gameList. Keep the XML declaration
        // outside our wrapper so the parser still validates it and rejects DTDs.
        const declaration = /^<\?xml\s[^?]*\?>/u.exec(chunk)?.[0] ?? ''
        parser.write(declaration).write('<esde>').write(chunk.slice(declaration.length))
      } else {
        parser.write(chunk)
      }
      offset += bytesRead
    }
    parser.write(decoder.decode()).write('</esde>').close()
    if (!roots.has('gameList') || getMountedFileRevision(await handle.stat({ bigint: true })) !== revision) {
      throw new Error('Invalid or changed ES-DE gamelist')
    }
  } finally {
    await handle.close()
  }
}
