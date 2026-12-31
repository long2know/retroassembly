import path from 'node:path'
import {
  esdeMediaKinds,
  getMountedFormat,
  type EsdeMetadata,
  type MountedSource,
} from '#@/constants/mounted-library.ts'
import type { PlatformName } from '#@/constants/platform.ts'
import { readEsdeGamelist } from './esde-gamelist.ts'
import { getEsdeFileId, isEsdeMediaExtension, openEsdeMedia, type IndexedEsdeMedia } from './esde-media.ts'
import {
  assertMountedRootAvailable,
  listMountedDirectory,
  type MountedConfiguration,
  type MountedRoot,
} from './mounted-files.ts'
import { isMountedPlaylistPath, type MountedScanItem } from './mounted-playlist.ts'

interface Game {
  romFileId: string
  source: MountedSource
}

interface System {
  name: string
  platform: PlatformName
  paths: Map<string, Game | null>
  stems: Map<string, Game | null>
}

// Null is a collision, distinct from not having seen a key.
function addUnique<K, V>(map: Map<K, V | null>, key: K, value: V) {
  map.set(key, map.has(key) ? null : value)
}

function stem(relative: string) {
  return relative.slice(0, -path.posix.extname(relative).length)
}

function indexGames(discovered: ReadonlyMap<string, MountedScanItem>) {
  const systems = new Map<string, System>()
  for (const [romFileId, { fileName, source, platform }] of discovered) {
    const name = source.path.split('/', 1)[0]
    const system = systems.get(name) ?? { name, paths: new Map(), platform, stems: new Map() }
    systems.set(name, system)
    const game = source.groupedBy ? null : { romFileId, source }
    const paths = [fileName]
    const folder = path.posix.dirname(fileName)
    if (source.playlist && path.posix.basename(folder).toLowerCase() === path.posix.basename(fileName).toLowerCase()) {
      paths.push(folder)
    }
    for (const relative of paths) {
      addUnique(system.paths, relative, game)
      addUnique(system.stems, stem(relative), game)
    }
  }
  return systems
}

function missing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

async function matchMetadata(root: MountedRoot, system: System, warnings: string[]) {
  const exact = new Map<Game, EsdeMetadata | null>()
  const converted = new Map<Game, EsdeMetadata | null>()
  try {
    await readEsdeGamelist(root, system.name, (relative, metadata) => {
      const match = system.paths.get(relative)
      if (match) {
        addUnique(exact, match, metadata)
      } else if (match === undefined && !isMountedPlaylistPath(relative)) {
        const extension = path.posix.extname(relative)
        const game = system.stems.get(stem(relative))
        if (
          game &&
          !isMountedPlaylistPath(game.source.path) &&
          getMountedFormat(system.platform, extension, system.name)
        ) {
          addUnique(converted, game, metadata)
        }
      }
    })
  } catch (error) {
    if (!missing(error)) {
      warnings.push(`ES-DE ${system.name}: skipped invalid or unreadable gamelist`)
    }
    return
  }
  // Only publish matches after the entire XML document has parsed successfully.
  for (const [{ source }, metadata] of new Map([...converted, ...exact])) {
    if (metadata && Object.values(metadata).some((value) => value !== undefined)) {
      source.esde = { metadata }
    }
  }
}

async function matchMedia(
  root: MountedRoot,
  system: System,
  { files, warnings }: { files: Map<string, IndexedEsdeMedia>; warnings: string[] },
) {
  const names = new Map(system.stems)
  for (const [relative, game] of system.paths) {
    if (game?.source.playlist) {
      addUnique(names, relative, game)
    }
  }
  const directories = new Set<string>()
  for (const [relative, game] of names) {
    if (!game) {
      continue
    }
    let directory = path.posix.dirname(relative)
    while (directory !== '.' && !directories.has(directory)) {
      directories.add(directory)
      directory = path.posix.dirname(directory)
    }
  }
  let invalid = false
  async function findMatches(kind: IndexedEsdeMedia['kind']) {
    const matches = new Map<Game, string | null>()
    // Visit only existing media directories leading to a title, not a path probe per ROM or disk.
    const pending = ['']
    while (pending.length) {
      const directory = pending.pop() ?? ''
      const prefix = directory ? `${directory}/` : ''
      const folder = `${system.name}/${kind}${directory ? `/${directory}` : ''}`
      let entries
      try {
        entries = await listMountedDirectory(root, folder)
      } catch (error) {
        if (!missing(error)) {
          invalid = true
        }
        continue
      }
      for (const entry of entries) {
        if (entry.isDirectory() && directories.has(prefix + entry.name)) {
          pending.push(prefix + entry.name)
        } else if (entry.isFile()) {
          const { name, ext } = path.posix.parse(entry.name)
          const game = names.get(prefix + name)
          if (game && isEsdeMediaExtension(kind, ext.toLowerCase())) {
            addUnique(matches, game, `${folder}/${entry.name}`)
          }
        }
      }
    }
    return matches
  }

  for (const kind of esdeMediaKinds) {
    const matches = await findMatches(kind)
    for (const [{ romFileId, source }, relative] of matches) {
      if (!relative) {
        continue
      }
      try {
        const { handle, revision } = await openEsdeMedia(root, { kind, path: relative })
        await handle.close()
        const file = { kind, path: relative, revision, romFileId }
        const fileId = getEsdeFileId(root, source, file)
        files.set(fileId, file)
        source.esde ??= {}
        source.esde.media ??= []
        source.esde.media.push({ fileId, kind })
      } catch {
        invalid = true
      }
    }
  }
  if (invalid) {
    warnings.push(`ES-DE ${system.name}: skipped invalid or unreadable media`)
  }
}

async function available(root: MountedRoot | undefined, label: string, warnings: string[]) {
  if (root) {
    try {
      await assertMountedRootAvailable(root)
      return root
    } catch {
      warnings.push(`ES-DE ${label} unavailable; skipped this scan`)
    }
  }
}

export async function scanEsde(
  configuration: MountedConfiguration,
  discovered: ReadonlyMap<string, MountedScanItem>,
  warnings: string[],
) {
  const files = new Map<string, IndexedEsdeMedia>()
  const gamelists = await available(configuration.esdeGamelists, 'gamelists', warnings)
  const media = await available(configuration.esdeMedia, 'media', warnings)
  if (gamelists || media) {
    for (const system of indexGames(discovered).values()) {
      if (gamelists) {
        await matchMetadata(gamelists, system, warnings)
      }
      if (media) {
        await matchMedia(media, system, { files, warnings })
      }
    }
  }
  return files
}
