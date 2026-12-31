import { createHash } from 'node:crypto'
import path from 'node:path'
import { HTTPException } from 'hono/http-exception'
import {
  mountedPlaylistMaxBytes,
  mountedPlaylistFormats,
  type MountedMediaFile,
  type MountedPlaylistFormat,
  type MountedPlaylistIssue,
  type MountedSource,
} from '#@/constants/mounted-library.ts'
import type { PlatformName } from '#@/constants/platform.ts'
import { maxAmigaFloppyBytes } from '#@/utils/isomorphic/amiga-archive.ts'
import { inferAmigaDiskNames, inspectMountedAmigaZip } from './mounted-amiga.ts'
import {
  getMountedFileId,
  getMountedFileRevision,
  openMountedFile,
  validateMountedRelativePath,
  type MountedRoot,
} from './mounted-files.ts'

export interface MountedScanItem {
  fileName: string
  platform: PlatformName
  size?: number
  source: MountedSource
}

type PlaylistResult = Pick<MountedSource, 'playlist' | 'playlistIssue' | 'unsupportedReason'>

interface PlaylistIndex {
  discsByPath: ReadonlyMap<string, MountedScanItem>
  isFloppyZip: (disc: MountedMediaFile) => Promise<boolean>
}

export function isMountedPlaylistPath(relative: string) {
  return path.posix.extname(relative).toLowerCase() === '.m3u'
}

function unsupportedPlaylist(code: MountedPlaylistIssue['code'], unsupportedReason: string, line?: number) {
  return { playlistIssue: { code, line }, unsupportedReason }
}

async function readPlaylist(root: MountedRoot, source: MountedMediaFile): Promise<string | PlaylistResult> {
  const { handle, revision, size } = await openMountedFile(root, source.path)
  try {
    if (revision !== source.revision) {
      throw new Error('Mounted playlist changed during scan; retry the scan')
    }
    if (size > mountedPlaylistMaxBytes) {
      return unsupportedPlaylist('TooLarge', 'The M3U exceeds 64 KiB. Use a smaller UTF-8 disc list.')
    }
    const bytes = new Uint8Array(size)
    let offset = 0
    while (offset < size) {
      const { bytesRead } = await handle.read(bytes, offset, size - offset, offset)
      if (!bytesRead) {
        break
      }
      offset += bytesRead
    }
    if (offset !== size || getMountedFileRevision(await handle.stat({ bigint: true })) !== revision) {
      throw new Error('Mounted playlist changed during scan; retry the scan')
    }
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      return unsupportedPlaylist('Encoding', 'The M3U is not valid UTF-8. Save the playlist as UTF-8 text.')
    }
  } finally {
    await handle.close()
  }
}

async function resolvePlaylist(
  text: string,
  { directory, format, revision }: { directory: string; format: MountedPlaylistFormat; revision: string },
  { discsByPath, isFloppyZip }: PlaylistIndex,
): Promise<PlaylistResult> {
  const amiga = format.core === 'puae'
  const label = amiga ? 'ADF, ADZ, DMS or single-floppy ZIP' : 'CHD'
  const discs: MountedMediaFile[] = []
  const seen = new Set<string>()
  for (const [index, rawLine] of text.split(/\r?\n/u).entries()) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) {
      continue
    }
    const entry = amiga && trimmed.startsWith('./') ? trimmed.slice(2) : trimmed
    const line = index + 1
    if (discs.length === format.maxDiscs) {
      return unsupportedPlaylist('TooMany', `List at most ${format.maxDiscs} ${label} discs in the M3U.`)
    }
    try {
      validateMountedRelativePath(entry)
      if (/^[a-z][a-z0-9+.-]*:|%[a-f0-9]{2}|[\p{Cc}\uFEFF]/iu.test(entry)) {
        throw new Error('Invalid playlist path')
      }
    } catch {
      return unsupportedPlaylist(
        'Path',
        `M3U line ${line}: use a relative, unescaped path inside the playlist directory.`,
        line,
      )
    }
    const extension = path.posix.extname(entry).toLowerCase()
    if (!format.extensions.includes(extension)) {
      return unsupportedPlaylist(
        'Format',
        `M3U line ${line}: only ${amiga ? label : format.extension} disc images are supported.`,
        line,
      )
    }
    const item = discsByPath.get(`${directory}/${entry}`)
    if (!item) {
      return unsupportedPlaylist(
        'Missing',
        `M3U line ${line}: ${label} not found. Check the exact filename, case and folders; links are not allowed.`,
        line,
      )
    }
    const { source: disc, size } = item
    if (seen.has(disc.revision)) {
      return unsupportedPlaylist('Duplicate', `M3U line ${line}: remove the duplicate disc entry.`, line)
    }
    if (amiga && (extension === '.zip' ? !(await isFloppyZip(disc)) : !size || size > maxAmigaFloppyBytes)) {
      return unsupportedPlaylist('Format', `M3U line ${line}: use one ${label} disk, up to 11 MiB.`, line)
    }
    discs.push({ path: disc.path, revision: disc.revision })
    seen.add(disc.revision)
  }
  if (discs.length < 2) {
    return unsupportedPlaylist('TooFew', `List at least two different ${label} discs in the M3U, in playback order.`)
  }
  return {
    playlist: {
      discs,
      revision: createHash('sha256')
        .update(JSON.stringify([format.revisionTag, revision, discs]))
        .digest('hex'),
    },
  }
}

export async function inspectMountedPlaylists(
  root: MountedRoot,
  discovered: Map<string, MountedScanItem>,
  previousZips: ReadonlyMap<string, boolean>,
) {
  const discs = new Map<string, MountedScanItem>()
  const playlists: { format: MountedPlaylistFormat; source: MountedSource }[] = []
  const folders = new Map<string, MountedScanItem[]>()
  for (const item of discovered.values()) {
    const { platform, source } = item
    const format = mountedPlaylistFormats[platform]
    if (!format) {
      continue
    }
    if (format.extensions.includes(path.posix.extname(source.path).toLowerCase())) {
      discs.set(source.path, item)
    } else if (isMountedPlaylistPath(source.path)) {
      playlists.push({ format, source })
    }
    const directory = path.posix.dirname(source.path)
    if (format.core === 'puae' && isMountedPlaylistPath(directory)) {
      const members = folders.get(directory) ?? []
      members.push(item)
      folders.set(directory, members)
    }
  }

  const inspectedZips = new Map<string, boolean>()
  async function isFloppyZip(disc: MountedMediaFile) {
    const valid =
      inspectedZips.get(disc.revision) ?? previousZips.get(disc.revision) ?? (await inspectMountedAmigaZip(root, disc))
    inspectedZips.set(disc.revision, valid)
    return valid
  }

  const index = { discsByPath: discs, isFloppyZip }
  for (const { format, source } of playlists) {
    const text = await readPlaylist(root, source)
    const options = { directory: path.posix.dirname(source.path), format, revision: source.revision }
    Object.assign(source, typeof text === 'string' ? await resolvePlaylist(text, options, index) : text)
  }

  for (const [directory, members] of folders) {
    const expected = `${directory}/${path.posix.basename(directory)}`
    const manifests = members.map(({ source }) => source).filter((member) => isMountedPlaylistPath(member.path))
    const matching = manifests.filter((member) => member.path.toLowerCase() === expected.toLowerCase())
    let descriptor = matching.length === 1 ? matching[0] : undefined
    const { platform, source: first } = members[0]
    const format = mountedPlaylistFormats[platform]
    if (!manifests.length && format && members.length >= 2 && members.length <= format.maxDiscs) {
      const names = await inferAmigaDiskNames(root, directory)
      if (!names) {
        continue
      }
      const options = { directory, format, revision: 'inferred' }
      const { playlist } = await resolvePlaylist(names.join('\n'), options, index)
      if (!playlist) {
        continue
      }
      descriptor = {
        artwork: first.artwork,
        available: true,
        metadata: first.metadata,
        path: expected,
        playlist: { ...playlist, inferred: true },
        revision: playlist.revision,
      }
      discovered.set(getMountedFileId('roms', expected), {
        fileName: expected.slice(expected.indexOf('/') + 1),
        platform,
        source: descriptor,
      })
    }
    if (descriptor?.playlist) {
      const groupedBy = getMountedFileId('roms', descriptor.path)
      for (const disc of descriptor.playlist.discs) {
        const member = discs.get(disc.path)
        if (member) {
          member.source.groupedBy = groupedBy
        }
      }
    }
  }
  return inspectedZips
}

export async function readInferredPlaylist(root: MountedRoot, source: MountedSource) {
  const { playlist } = source
  const directory = path.posix.dirname(source.path)
  if (!playlist?.inferred || source.path !== `${directory}/${path.posix.basename(directory)}`) {
    throw new HTTPException(404, { message: 'Mounted playlist not found' })
  }
  for (const disc of playlist.discs) {
    const { handle } = await openIndexedMountedMedia(root, disc)
    await handle.close()
  }
  let names
  try {
    names = await inferAmigaDiskNames(root, directory)
  } catch (error) {
    throw new HTTPException(503, { cause: error, message: 'Mounted source unavailable or unsafe; rescan required' })
  }
  if (
    names?.length !== playlist.discs.length ||
    names.some((name, index) => `${directory}/${name}` !== playlist.discs[index].path)
  ) {
    throw new HTTPException(409, { message: 'Mounted playlist changed; rescan the mounted library before loading' })
  }
  return `${names.join('\n')}\n`
}

export async function openIndexedMountedMedia(root: MountedRoot, media: MountedMediaFile) {
  let file
  try {
    file = await openMountedFile(root, media.path)
  } catch (error) {
    throw new HTTPException(503, { cause: error, message: 'Mounted source unavailable or unsafe; rescan required' })
  }
  if (file.revision !== media.revision) {
    await file.handle.close()
    throw new HTTPException(409, { message: 'Mounted file changed; rescan the mounted library before loading' })
  }
  return file
}
