import type { CoreName } from './core.ts'
import { isAmigaPlatform, isPlatformName, platformMap, type PlatformName } from './platform.ts'

export interface MountedLibrarySettings {
  automaticMetadata: boolean
  scanIntervalSeconds: number
}

export interface MountedIdentification {
  version: 1
  revision: string
  mode: 'file' | 'zip-entry' | 'arcade-set' | 'name-only' | 'ambiguous'
  name: string
  md5?: string
  payloadName?: string
  bytes?: number
  hashedAt?: number
  confidence?: 'content' | 'filename'
  error?: string
}

export interface MountedMetadataProgress {
  running: boolean
  operation?: 'metadata' | 'artwork'
  processed: number
  total: number
  errors: number
  lastStartedAt?: string
  lastFinishedAt?: string
  error?: string
}

export interface MountedLibraryStatus {
  biosCount: number
  error?: string
  indexed: number
  lastScanFinishedAt?: string
  lastScanStartedAt?: string
  lastSuccessfulScanAt?: string
  running: boolean
  unavailable: number
  unsupported: number
  warnings: string[]
  settings: MountedLibrarySettings
  networkAllowed: boolean
  automaticMetadataEnabled: boolean
  platforms: { platform: PlatformName; indexed: number; unsupported: number }[]
  metadata: MountedMetadataProgress
}

export interface MountedMediaFile {
  path: string
  revision: string
}

export interface MountedPlaylist {
  discs: MountedMediaFile[]
  inferred?: true
  revision: string
}

export interface MountedPlaylistFormat {
  core: CoreName
  extension: '.adf' | '.chd'
  extensions: readonly string[]
  maxDiscs: number
  revisionTag: string
}

export const mountedPlaylistMaxDiscs = 8
export const mountedAmigaMaxDiscs = 20
export const mountedAmigaFloppyExtensions = ['.adf', '.adz', '.dms']

export function isAmigaArchiveMedia(path: string) {
  return /\.(?:adf|adz|dms|hdf|hdz|iso|chd|ipf|fdi|scp|ima|img|raw|cue|bin|ccd|mds|mdf|nrg|uae|m3u8?|lha|lzh|7z|rar|zip)$/iu.test(
    path,
  )
}

const amigaPlaylist: MountedPlaylistFormat = {
  core: 'puae',
  extension: '.adf',
  extensions: [...mountedAmigaFloppyExtensions, '.zip'],
  maxDiscs: mountedAmigaMaxDiscs,
  revisionTag: 'mounted-amiga-m3u-v1',
}

export const mountedPlaylistFormats: Partial<Record<PlatformName, MountedPlaylistFormat>> = {
  amiga: amigaPlaylist,
  amiga600: amigaPlaylist,
  amiga1200: amigaPlaylist,
  amigacd32: amigaPlaylist,
  psx: {
    core: 'pcsx_rearmed',
    extension: '.chd',
    extensions: ['.chd'],
    maxDiscs: mountedPlaylistMaxDiscs,
    revisionTag: 'mounted-psx-m3u-v1',
  },
}

export interface MountedPlaylistState {
  disc: number
  revision: string
}

export interface MountedPlaylistIssue {
  code: 'Duplicate' | 'Encoding' | 'Format' | 'Missing' | 'Path' | 'TooFew' | 'TooLarge' | 'TooMany'
  line?: number
}

export interface MountedPbpEndPatch {
  offset: number
  end: number
}

export const mountedMetadataFields = [
  'gameDescription',
  'gameDeveloper',
  'gameGenres',
  'gameName',
  'gamePlayers',
  'gamePublisher',
  'gameReleaseDate',
] as const

export type MountedMetadataField = (typeof mountedMetadataFields)[number]

export const esdeMediaKinds = ['covers', '3dboxes', 'miximages', 'screenshots', 'videos', 'manuals'] as const

export interface EsdeMedia {
  kind: (typeof esdeMediaKinds)[number]
  fileId: string
}

export interface EsdeMetadata {
  gameDescription?: string
  gameDeveloper?: string
  gameGenres?: string
  gameName?: string
  gamePlayers?: number
  gamePublisher?: string
  gameReleaseDate?: number
}

export interface EsdeSource {
  media?: EsdeMedia[]
  metadata?: EsdeMetadata
}

export interface MountedMatchCandidate {
  id: string
  name: string
  region?: string
  revision?: string
  shortName?: string
  year?: number
}

export const mountedMatchIntents = ['match', 'cover'] as const
export type MountedMatchIntent = (typeof mountedMatchIntents)[number]

export type MountedArtworkOutcome = 'ready' | 'missing' | 'error' | 'manual' | 'no-title'

interface MountedArtworkMatch {
  name: string
  shortName?: string
  coverNames?: string[]
}

export interface MountedSource extends MountedMediaFile {
  available: boolean
  amigaCatalogVersion?: 1
  metadata: 'disabled' | 'pending' | 'ready' | 'error' | 'manual'
  metadataError?: string
  metadataAttemptedAt?: number
  metadataOutcome?: 'matched' | 'no-match' | 'error'
  artwork?: 'disabled' | 'pending' | 'ready' | 'missing' | 'error' | 'manual'
  artworkError?: string
  artworkAttemptedAt?: number
  artworkMatch?: MountedArtworkMatch
  artworkTarget?: string
  catalogMatch?: MountedArtworkMatch & { id?: string }
  esde?: EsdeSource
  groupedBy?: string
  manualMetadataFields?: MountedMetadataField[]
  identification?: MountedIdentification
  pbpEndPatch?: MountedPbpEndPatch
  playlist?: MountedPlaylist
  playlistIssue?: MountedPlaylistIssue
  unsupportedReason?: string
}

export function getMountedManualMetadataFields(source: MountedSource) {
  return source.manualMetadataFields ?? (source.metadata === 'manual' ? mountedMetadataFields : [])
}

export const mountedFilePrefix = 'mounted/'
export const esdeFilePrefix = 'mounted/esde/'
export const mountedPlaylistMaxBytes = 64 * 1024
export const mountedRevisionPattern = /^[a-f0-9]{64}$/u

export function isMountedFileId(id: string) {
  return id.startsWith(mountedFilePrefix)
}

export function isCompatiblePlaylistState(playlist?: MountedPlaylist, state?: MountedPlaylistState | null) {
  if (!playlist) {
    return !state
  }
  if (!state) {
    return false
  }
  return (
    state.revision === playlist.revision &&
    Number.isInteger(state.disc) &&
    state.disc >= 1 &&
    state.disc <= playlist.discs.length
  )
}

const systemAliases: Record<string, PlatformName> = {
  amiga500: 'amiga',
  amigawhdload: 'amiga',
  coleco: 'colecovision',
  'commodore amiga': 'amiga',
  famicom: 'nes',
  fbneo: 'arcade',
  gameboy: 'gb',
  gameboyadvance: 'gba',
  gameboycolor: 'gbc',
  genesis: 'genesis',
  lynx: 'atarilynx',
  mame: 'arcade',
  mame2003: 'arcade',
  'mame2003-plus': 'arcade',
  mastersystem: 'sms',
  md: 'genesis',
  megadrive: 'genesis',
  neogeo: 'arcade',
  pcenginecd: 'pcengine',
  ps1: 'psx',
  sfc: 'snes',
  sg1000: 'sg-1000',
  supergrafx: 'pcengine',
  tg16: 'pcengine',
  virtualboy: 'vb',
  whdload: 'amiga',
  ws: 'wonderswan',
  wsc: 'wonderswancolor',
}

export function resolveMountedPlatform(directory: string) {
  const name = directory.toLowerCase()
  if (Object.hasOwn(systemAliases, name)) {
    return systemAliases[name]
  }
  return isPlatformName(name) ? name : undefined
}

export function hasMountedCatalogScope(platform: PlatformName, sourcePath: string) {
  const system = sourcePath.split('/', 1)[0].toLowerCase()
  return platform !== 'pcengine' || (system !== 'pcenginecd' && system !== 'supergrafx')
}

export type MountedCatalogPlatform = Exclude<PlatformName, 'amiga600' | 'amiga1200'>

export function getMountedCatalogPlatform(platform: PlatformName, sourcePath = ''): MountedCatalogPlatform {
  if (platform === 'amiga600' || platform === 'amiga1200') {
    return 'amiga'
  }
  if (platform === 'amiga') {
    const system = sourcePath.split('/', 1)[0].toLowerCase()
    if (system === 'amigacd32' || system === 'cdtv') {
      return system
    }
  }
  return platform
}

export function getMountedLibretroName(platform: MountedCatalogPlatform) {
  return platformMap[platform].libretroName
}

const knownRomExtensions = new Set([
  ...Object.values(platformMap).flatMap((platform) => platform.fileExtensions),
  '.7z',
  '.rar',
  '.img',
  '.rom',
  '.smd',
  '.v64',
])

export function isMountedPsxPbp(platform: PlatformName, extension: string) {
  return platform === 'psx' && extension.toLowerCase() === '.pbp'
}

export function getMountedFormat(platform: PlatformName, extension: string) {
  const ext = extension.toLowerCase()
  if (platform === 'cdtv') {
    if (platformMap.cdtv.fileExtensions.includes(ext)) {
      return { supported: true }
    }
    if (isAmigaArchiveMedia(ext) || knownRomExtensions.has(ext)) {
      return {
        supported: false,
        unsupportedReason: 'CDTV accepts only standalone CHD or ISO images. No source conversion is performed.',
      }
    }
  } else if (isAmigaPlatform(platform)) {
    if (ext === '.ipf') {
      return {
        supported: false,
        unsupportedReason: 'IPF disks require CAPSIMG, which is not available in the browser version of PUAE.',
      }
    }
    if (mountedAmigaFloppyExtensions.includes(ext) || ext === '.hdf' || ext === '.hdz') {
      return { supported: true }
    }
  }
  if (
    platformMap[platform].fileExtensions.includes(ext) ||
    (ext === '.m3u' && mountedPlaylistFormats[platform]) ||
    isMountedPsxPbp(platform, ext)
  ) {
    return { supported: true }
  }
  if (['.cue', '.m3u', '.m3u8', '.iso', '.ccd', '.gdi', '.pbp'].includes(ext)) {
    return {
      supported: false,
      unsupportedReason: isAmigaPlatform(platform)
        ? 'Use a floppy M3U playlist or a standalone CHD or ISO under amigacd32 or cdtv. No source conversion is performed.'
        : 'This mounted disc/playlist format is not supported. PlayStation mounts accept standalone CHD, compatible single-disc PBP, or M3U listing only CHDs. No source conversion is performed.',
    }
  }
  if (knownRomExtensions.has(extension.toLowerCase())) {
    return {
      supported: false,
      unsupportedReason: `The ${extension} format is not supported for ${platform} by this browser integration. The source is indexed without conversion and cannot be launched.`,
    }
  }
}
