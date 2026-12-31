import { createHash } from 'node:crypto'
import path from 'node:path'
import { and, count, eq, isNotNull, isNull, sql } from 'drizzle-orm'
import { HTTPException } from 'hono/http-exception'
import { getRunTimeEnv } from '#@/constants/env.ts'
import {
  esdeFilePrefix,
  getMountedCatalogPlatform,
  getMountedFormat,
  hasMountedCatalogScope,
  isMountedPsxPbp,
  mountedPlaylistFormats,
  resolveMountedPlatform,
  type MountedLibrarySettings,
  type MountedMediaFile,
  type MountedMetadataProgress,
  type MountedSource,
} from '#@/constants/mounted-library.ts'
import { isAmigaPlatform, platformMap, type PlatformName } from '#@/constants/platform.ts'
import { mountedLibrarySettingsTable, romTable, statusEnum } from '#@/databases/schema.ts'
import type { createDrizzle } from './drizzle.ts'
import { getEsdeFileId, readEsdeMedia, type IndexedEsdeMedia } from './esde-media.ts'
import type { MountedCatalogLoads } from './mounted-catalog.ts'
import { scanEsde } from './mounted-esde.ts'
import {
  assertMountedRootAvailable,
  canonicalLocation,
  createMountedFileStream,
  getMountedConfiguration,
  getMountedFileId,
  getMountedFileInfo,
  openMountedFile,
  isContainedPath,
  walkMountedFiles,
  type MountedConfiguration,
} from './mounted-files.ts'
import {
  getMountedLibrary,
  MountedRepairError,
  setMountedLibrary,
  type MountedBios,
  type MountedScanStatus,
  type MountedMetadataMatch,
  type MountedMatchSelection,
  type PlaylistDiscRequest,
} from './mounted-library-runtime.ts'
import { inspectMountedPbp } from './mounted-pbp.ts'
import {
  inspectMountedPlaylists,
  isMountedPlaylistPath,
  openIndexedMountedMedia,
  readInferredPlaylist,
  type MountedScanItem,
} from './mounted-playlist.ts'
import { pendingMountedMetadata } from './mounted-provider.ts'
import { getUngroupedRomCondition } from './rom-access.ts'
import { getDisplayedRomFields } from './rom-fields.ts'

type Library = ReturnType<typeof createDrizzle>['library']
type ScanSnapshot = Omit<
  MountedScanStatus,
  'settings' | 'networkAllowed' | 'automaticMetadataEnabled' | 'platforms' | 'metadata'
>

interface MetadataJobOptions {
  automatic?: boolean
  platform?: PlatformName
  retryArtwork?: boolean
  retryErrors?: boolean
}

// https://docs.libretro.com/library/puae/#bios
const amigaForeverNames = new Map([
  ['kick33180.A500', 'amiga-os-120.rom'],
  ['kick34005.A500', 'amiga-os-130.rom'],
  ['kick37175.A500', 'amiga-os-204.rom'],
  ['kick37350.A600', 'amiga-os-205-a600.rom'],
  ['kick40063.A600', 'amiga-os-310-a600.rom'],
  ['kick39106.A1200', 'amiga-os-300-a1200.rom'],
  ['kick40068.A1200', 'amiga-os-310-a1200.rom'],
  ['kick40068.A4000', 'amiga-os-310-a4000.rom'],
  ['kick40060.CD32', 'amiga-os-310-cd32.rom'],
  ['kick40060.CD32.ext', 'amiga-os-310-cd32-ext.rom'],
  ['kick34005.CDTV', 'amiga-os-130-cdtv-ext.rom'],
])

function visibleMountedCondition(platform?: PlatformName) {
  return and(
    eq(romTable.status, statusEnum.normal),
    isNull(romTable.userId),
    isNotNull(romTable.mountedSource),
    sql`json_extract(${romTable.mountedSource}, '$.available') = 1`,
    platform ? eq(romTable.platform, platform) : undefined,
  )
}

function hiddenMountedCondition() {
  return and(eq(romTable.status, statusEnum.deleted), isNull(romTable.userId), isNotNull(romTable.mountedSource))
}

function matchSnapshot(rom: typeof romTable.$inferSelect) {
  return createHash('sha256').update(JSON.stringify(rom)).digest('hex')
}

export function createMountedLibrary(library: Library, configuration: MountedConfiguration) {
  library
    .insert(mountedLibrarySettingsTable)
    .values({
      automaticMetadata: configuration.metadataEnabled,
      id: 1,
      scanIntervalSeconds: configuration.scanInterval,
      updatedAt: new Date(),
    })
    .onConflictDoNothing()
    .run()
  const persistedSettings = library
    .select()
    .from(mountedLibrarySettingsTable)
    .where(eq(mountedLibrarySettingsTable.id, 1))
    .get()
  if (!persistedSettings) {
    throw new Error('Mounted library settings could not be loaded')
  }
  let settings: MountedLibrarySettings = {
    automaticMetadata: persistedSettings.automaticMetadata,
    scanIntervalSeconds: persistedSettings.scanIntervalSeconds,
  }
  let metadata: MountedMetadataProgress = { errors: 0, processed: 0, running: false, total: 0 }
  let bioses: Partial<Record<PlatformName, MountedBios[]>> = {}
  let biosFiles = new Map<string, { path: string; revision: string }>()
  let esdeFiles = new Map<string, IndexedEsdeMedia>()
  let playlistZips = new Map<string, boolean>()
  let scanning: Promise<MountedScanStatus> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let metadataTimer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  let status: ScanSnapshot = {
    biosCount: 0,
    indexed: 0,
    running: false,
    unavailable: 0,
    unsupported: 0,
    warnings: [],
  }

  async function discoverBios(warnings: string[]) {
    const mapped: Partial<Record<PlatformName, MountedBios[]>> = {}
    const files = new Map<string, { path: string; revision: string }>()
    if (!configuration.bios) {
      return { files, mapped }
    }
    const requirements = new Map<string, { md5?: string; name: string; platforms: Set<PlatformName> }[]>()
    for (const platform of Object.values(platformMap)) {
      const canonical = resolveMountedPlatform(platform.name)
      const names = canonical && canonical !== platform.name ? [platform.name, canonical] : [platform.name]
      for (const bios of platform.bioses || []) {
        const alias = isAmigaPlatform(platform.name) && bios.md5 ? amigaForeverNames.get(bios.name) : undefined
        for (const filename of alias ? [bios.name, alias] : [bios.name]) {
          const basename = filename.toLowerCase()
          const matches = requirements.get(basename) ?? []
          const existing = matches.find((match) => match.name === bios.name && match.md5 === bios.md5)
          if (existing) {
            existing.platforms = existing.platforms.union(new Set(names))
          } else {
            matches.push({ md5: bios.md5, name: bios.name, platforms: new Set(names) })
          }
          requirements.set(basename, matches)
        }
      }
    }
    for await (const relative of walkMountedFiles(configuration.bios)) {
      const matches = requirements.get(path.posix.basename(relative).toLowerCase())
      if (!matches) {
        continue
      }
      const { handle, revision, size } = await openMountedFile(configuration.bios, relative)
      let md5: string | undefined
      try {
        if (size === 0 || size > 32 * 1024 * 1024) {
          warnings.push(`BIOS ${relative}: empty or larger than the 32 MiB discovery limit`)
          continue
        }
        md5 = createHash('md5')
          .update(await handle.readFile())
          .digest('hex')
      } finally {
        await handle.close()
      }
      const fileId = getMountedFileId('bios', relative)
      for (const requirement of matches) {
        if (requirement.md5 && requirement.md5 !== md5) {
          warnings.push(`BIOS ${relative}: checksum does not match ${requirement.name}; not selected`)
          continue
        }
        for (const platform of requirement.platforms) {
          const platformBioses = mapped[platform] ?? []
          mapped[platform] = platformBioses
          if (!platformBioses.some((bios) => bios.fileName === requirement.name)) {
            platformBioses.push({ fileId, fileName: requirement.name, mounted: true })
            files.set(fileId, { path: relative, revision })
          }
        }
      }
    }
    return { files, mapped }
  }

  async function performScan() {
    status = { ...status, error: undefined, lastScanStartedAt: new Date().toISOString(), running: true }
    try {
      const warnings: string[] = []
      const discovered = new Map<string, MountedScanItem>()
      for await (const relative of walkMountedFiles(configuration.roms, '', true)) {
        const [system, ...segments] = relative.split('/')
        const platform = resolveMountedPlatform(system)
        if (!platform || segments.length === 0) {
          continue
        }
        const extension = path.posix.extname(relative)
        const format = getMountedFormat(platform, extension)
        if (!format) {
          continue
        }
        const fileId = getMountedFileId('roms', relative)
        const {
          pbpEndPatch,
          revision,
          size,
          unsupportedReason = format.unsupportedReason,
        }: Pick<MountedSource, 'pbpEndPatch' | 'revision' | 'unsupportedReason'> & { size?: number } = isMountedPsxPbp(
          platform,
          extension,
        )
          ? await inspectMountedPbp(configuration.roms, relative)
          : await getMountedFileInfo(configuration.roms, relative)
        const source: MountedSource = {
          artwork: automaticMetadataEnabled() ? 'pending' : 'disabled',
          available: true,
          metadata: automaticMetadataEnabled() ? 'pending' : 'disabled',
          path: relative,
          pbpEndPatch,
          revision,
          unsupportedReason,
        }
        discovered.set(fileId, { fileName: segments.join('/'), platform, size, source })
      }
      const inspectedZips = await inspectMountedPlaylists(configuration.roms, discovered, playlistZips)
      const discoveredMedia = await scanEsde(configuration, discovered, warnings)
      const discoveredBios = await discoverBios(warnings)
      await assertMountedRootAvailable(configuration.roms)
      if (configuration.bios) {
        await assertMountedRootAvailable(configuration.bios)
      }
      const unavailable = library.transaction(function reconcile(transaction) {
        const existing = transaction
          .select({
            fileId: romTable.fileId,
            id: romTable.id,
            mountedSource: romTable.mountedSource,
            platform: romTable.platform,
          })
          .from(romTable)
          .where(and(isNull(romTable.userId), isNotNull(romTable.mountedSource)))
          .all()
        const existingByFileId = new Map(existing.map((rom) => [rom.fileId, rom]))
        for (const [fileId, item] of discovered) {
          const rom = existingByFileId.get(fileId)
          if (!rom) {
            transaction
              .insert(romTable)
              .values({
                fileId,
                fileName: item.fileName,
                mountedSource: item.source,
                platform: item.platform,
                userId: null,
              })
              .onConflictDoNothing()
              .run()
            continue
          }
          const previous = rom.mountedSource
          if (!previous) {
            continue
          }
          const replaced = previous.revision !== item.source.revision
          const compatibilityChanged =
            previous.unsupportedReason !== item.source.unsupportedReason ||
            previous.groupedBy !== item.source.groupedBy ||
            previous.pbpEndPatch?.offset !== item.source.pbpEndPatch?.offset ||
            previous.pbpEndPatch?.end !== item.source.pbpEndPatch?.end ||
            previous.playlist?.revision !== item.source.playlist?.revision ||
            previous.playlistIssue?.code !== item.source.playlistIssue?.code ||
            previous.playlistIssue?.line !== item.source.playlistIssue?.line
          const esdeChanged = JSON.stringify(previous.esde) !== JSON.stringify(item.source.esde)
          if (
            replaced ||
            !previous.available ||
            compatibilityChanged ||
            esdeChanged ||
            rom.platform !== item.platform
          ) {
            const staleIdentification =
              previous.unsupportedReason &&
              !item.source.unsupportedReason &&
              !item.source.playlist &&
              previous.identification?.mode === 'name-only' &&
              !isMountedPsxPbp(item.platform, path.posix.extname(item.source.path))
            const mountedSource =
              replaced && previous.metadata !== 'manual'
                ? item.source
                : {
                    ...previous,
                    available: true,
                    esde: item.source.esde,
                    groupedBy: item.source.groupedBy,
                    pbpEndPatch: item.source.pbpEndPatch,
                    playlist: item.source.playlist,
                    playlistIssue: item.source.playlistIssue,
                    revision: item.source.revision,
                    unsupportedReason: item.source.unsupportedReason,
                    ...(replaced || staleIdentification ? { identification: undefined } : {}),
                  }
            transaction
              .update(romTable)
              .set({
                ...(replaced && previous.metadata !== 'manual'
                  ? {
                      gameBoxartFileIds: null,
                      gameDescription: null,
                      gameDeveloper: null,
                      gameGenres: null,
                      gameName: null,
                      gamePlayers: null,
                      gamePublisher: null,
                      gameRating: null,
                      gameReleaseDate: null,
                      gameReleaseYear: null,
                      gameThumbnailFileIds: null,
                      launchboxGameId: null,
                      libretroGameId: null,
                      rawGameMetadata: null,
                    }
                  : {}),
                mountedSource,
                platform: item.platform,
              })
              .where(eq(romTable.id, rom.id))
              .run()
          }
        }
        for (const rom of existing) {
          if (rom.mountedSource?.available && !discovered.has(rom.fileId)) {
            transaction
              .update(romTable)
              .set({ mountedSource: { ...rom.mountedSource, available: false, esde: undefined } })
              .where(eq(romTable.id, rom.id))
              .run()
          }
        }
        return existing.filter((rom) => !discovered.has(rom.fileId)).length
      })
      bioses = discoveredBios.mapped
      biosFiles = discoveredBios.files
      esdeFiles = discoveredMedia
      playlistZips = inspectedZips
      const finishedAt = new Date().toISOString()
      status = {
        biosCount: biosFiles.size,
        indexed: discovered.size,
        lastScanFinishedAt: finishedAt,
        lastScanStartedAt: status.lastScanStartedAt,
        lastSuccessfulScanAt: finishedAt,
        running: false,
        unavailable,
        unsupported: [...discovered.values()].filter((item) => item.source.unsupportedReason).length,
        warnings: warnings.slice(0, 100),
      }
      const snapshot = getStatus()
      console.info(
        `Mounted library: ${snapshot.indexed} indexed, ${snapshot.unavailable} unavailable, ${snapshot.unsupported} unsupported, ${snapshot.biosCount} BIOS files`,
      )
      for (const warning of status.warnings) {
        console.warn(`Mounted library: ${warning}`)
      }
      return snapshot
    } catch (error) {
      status = {
        ...status,
        error: error instanceof Error ? error.message : String(error),
        lastScanFinishedAt: new Date().toISOString(),
        running: false,
      }
      console.error('Mounted library scan failed; existing rows were preserved:', error)
      throw error
    }
  }

  async function scan() {
    if (scanning) {
      return await scanning
    }
    scanning = performScan()
    try {
      return await scanning
    } finally {
      scanning = undefined
    }
  }

  function listHiddenGames() {
    const { gameName } = getDisplayedRomFields()
    return library
      .select({
        available: sql`json_extract(${romTable.mountedSource}, '$.available') = 1`.mapWith(Boolean),
        fileName: romTable.fileName,
        gameName,
        id: romTable.id,
        platform: romTable.platform,
      })
      .from(romTable)
      .where(hiddenMountedCondition())
      .orderBy(sql`coalesce(${gameName}, ${romTable.fileName})`, romTable.id)
      .all()
  }

  async function assertMountedRevision(source: MountedSource) {
    if (source.playlist?.inferred) {
      await currentInferredPlaylist(source)
    } else {
      for (const media of [source, ...(source.playlist?.discs ?? [])]) {
        const { handle } = await openIndexedMountedMedia(configuration.roms, media)
        await handle.close()
      }
    }
  }

  async function restoreHiddenGame(id: string) {
    const target = and(eq(romTable.id, id), hiddenMountedCondition())
    const rom = library
      .select({ fileId: romTable.fileId, source: romTable.mountedSource })
      .from(romTable)
      .where(target)
      .get()
    if (!rom?.source) {
      throw new HTTPException(404, { message: 'Hidden mounted ROM not found' })
    }
    const { available, path: relative, playlist, revision } = rom.source
    if (!available) {
      throw new HTTPException(409, { message: 'Hidden mounted ROM is unavailable in the index; rescan required' })
    }
    try {
      if (rom.fileId !== getMountedFileId('roms', relative)) {
        throw new Error('Mounted file identity does not match the saved index')
      }
    } catch (error) {
      throw new HTTPException(503, { cause: error, message: 'Mounted source unavailable or unsafe; rescan required' })
    }
    await assertMountedRevision(rom.source)
    const restored = library
      .update(romTable)
      .set({ status: statusEnum.normal })
      .where(
        and(
          target,
          eq(romTable.fileId, rom.fileId),
          sql`json_extract(${romTable.mountedSource}, '$.available') = 1`,
          sql`json_extract(${romTable.mountedSource}, '$.path') = ${relative}`,
          sql`json_extract(${romTable.mountedSource}, '$.revision') = ${revision}`,
          sql`json_extract(${romTable.mountedSource}, '$.playlist.revision') IS ${playlist?.revision ?? null}`,
        ),
      )
      .returning({ id: romTable.id })
      .get()
    if (!restored) {
      throw new HTTPException(409, { message: 'Hidden mounted ROM changed; reload the hidden games list' })
    }
    return restored
  }

  function getIndexedEsdeMedia(id: string) {
    const root = configuration.esdeMedia
    const media = esdeFiles.get(id)
    if (!root || !media || stopped) {
      return
    }
    const source = library
      .select({ source: romTable.mountedSource })
      .from(romTable)
      .where(and(eq(romTable.fileId, media.romFileId), visibleMountedCondition()))
      .get()?.source
    if (
      source?.esde?.media?.some((item) => item.fileId === id && item.kind === media.kind) &&
      !source.groupedBy &&
      getMountedFileId('roms', source.path) === media.romFileId &&
      getEsdeFileId(root, source, media) === id
    ) {
      return { media, root, source }
    }
  }

  async function readFile(id: string, signal?: AbortSignal, headers?: Headers) {
    function requireMedia() {
      const indexed = getIndexedEsdeMedia(id)
      if (!indexed) {
        throw new HTTPException(404, { message: 'Mounted media not found' })
      }
      return indexed
    }
    if (id.startsWith(esdeFilePrefix)) {
      const { media, root, source } = requireMedia()
      await assertMountedRevision(source)
      return await readEsdeMedia(root, media, { assertCurrent: requireMedia, headers, signal })
    }
    if (!/^mounted\/(?:roms|bios)\/[a-f0-9]{64}$/u.test(id)) {
      throw new HTTPException(400, { message: 'Invalid mounted file ID' })
    }
    const bios = biosFiles.get(id)
    let relative = bios?.path
    let revision = bios?.revision
    let root = bios ? configuration.bios : configuration.roms
    if (!bios) {
      const [rom] = await library
        .select()
        .from(romTable)
        .where(
          and(
            eq(romTable.fileId, id),
            eq(romTable.status, statusEnum.normal),
            isNull(romTable.userId),
            isNotNull(romTable.mountedSource),
          ),
        )
        .limit(1)
      if (!rom?.mountedSource?.available || getMountedFileId('roms', rom.mountedSource.path) !== id) {
        throw new HTTPException(404, { message: 'Mounted file not found' })
      }
      if (rom.mountedSource.playlist?.inferred) {
        const content = new Blob([await currentInferredPlaylist(rom.mountedSource)])
        getIndexedPlaylistDisc(rom.id, rom.mountedSource.playlist.revision, 1)
        return { body: content.stream(), httpEtag: `"${rom.mountedSource.revision}"`, size: content.size }
      }
      if (
        rom.mountedSource.unsupportedReason &&
        isMountedPsxPbp(rom.platform, path.posix.extname(rom.mountedSource.path))
      ) {
        throw new HTTPException(422, { message: rom.mountedSource.unsupportedReason })
      }
      relative = rom.mountedSource.path
      revision = rom.mountedSource.revision
      root = configuration.roms
    }
    if (!root || !relative) {
      throw new HTTPException(404, { message: 'Mounted file not found' })
    }
    try {
      const file = await openMountedFile(root, relative)
      try {
        if (revision !== file.revision) {
          throw new HTTPException(409, { message: 'Mounted file changed; rescan the mounted library before loading' })
        }
        return {
          body: createMountedFileStream(file.handle, signal),
          httpEtag: `"${file.revision}"`,
          size: file.size,
        }
      } catch (error) {
        await file.handle.close()
        throw error
      }
    } catch (error) {
      if (error instanceof HTTPException) {
        throw error
      }
      throw new HTTPException(503, { cause: error, message: 'Mounted source unavailable or unsafe; rescan required' })
    }
  }

  function assertIndexedMember(platform: PlatformName, disc: MountedMediaFile) {
    const member = library
      .select({ source: romTable.mountedSource })
      .from(romTable)
      .where(and(eq(romTable.fileId, getMountedFileId('roms', disc.path)), visibleMountedCondition(platform)))
      .get()
    if (!member?.source || member.source.unsupportedReason || member.source.path !== disc.path) {
      throw new HTTPException(404, { message: 'Mounted playlist disc not found' })
    }
    if (member.source.revision !== disc.revision) {
      throw new HTTPException(409, { message: 'Mounted playlist disc changed; rescan the mounted library' })
    }
  }

  async function currentInferredPlaylist(source: MountedSource) {
    const text = await readInferredPlaylist(configuration.roms, source)
    const platform = resolveMountedPlatform(source.path.split('/', 1)[0])
    if (!platform || mountedPlaylistFormats[platform]?.core !== 'puae') {
      throw new HTTPException(404, { message: 'Mounted playlist not found' })
    }
    for (const disc of source.playlist?.discs ?? []) {
      assertIndexedMember(platform, disc)
    }
    return text
  }

  function getIndexedPlaylistDisc(id: string, revision: string, index: number) {
    const rom = library
      .select({ fileId: romTable.fileId, platform: romTable.platform, source: romTable.mountedSource })
      .from(romTable)
      .where(and(eq(romTable.id, id), visibleMountedCondition()))
      .get()
    const format = rom && mountedPlaylistFormats[rom.platform]
    if (
      stopped ||
      !format ||
      !rom?.source?.playlist ||
      rom.source.unsupportedReason ||
      !isMountedPlaylistPath(rom.source.path) ||
      rom.fileId !== getMountedFileId('roms', rom.source.path)
    ) {
      throw new HTTPException(404, { message: 'Mounted playlist not found' })
    }
    if (rom.source.playlist.revision !== revision) {
      throw new HTTPException(409, { message: 'Mounted playlist changed; reload the game before loading a disc' })
    }
    const disc = rom.source.playlist.discs[index - 1]
    if (!disc || index > format.maxDiscs || !format.extensions.includes(path.posix.extname(disc.path).toLowerCase())) {
      throw new HTTPException(404, { message: 'Mounted playlist disc not found' })
    }
    assertIndexedMember(rom.platform, disc)
    return { disc, source: rom.source }
  }

  async function openPlaylistDisc(id: string, revision: string, index: number) {
    const { disc, source } = getIndexedPlaylistDisc(id, revision, index)
    if (source.playlist?.inferred) {
      await currentInferredPlaylist(source)
    } else {
      const descriptor = await openIndexedMountedMedia(configuration.roms, source)
      await descriptor.handle.close()
    }
    const file = await openIndexedMountedMedia(configuration.roms, disc)
    try {
      getIndexedPlaylistDisc(id, revision, index)
      return { ...file, extension: path.posix.extname(disc.path) }
    } catch (error) {
      await file.handle.close()
      throw error
    }
  }

  async function assertPlaylistDiscCurrent(id: string, revision: string, index: number) {
    const { handle } = await openPlaylistDisc(id, revision, index)
    await handle.close()
  }

  async function readPlaylistDisc({ id, index, revision }: PlaylistDiscRequest, signal?: AbortSignal) {
    const { extension, handle, revision: discRevision, size } = await openPlaylistDisc(id, revision, index)
    try {
      return { body: createMountedFileStream(handle, signal), extension, httpEtag: `"${discRevision}"`, size }
    } catch (error) {
      await handle.close()
      throw new HTTPException(503, { cause: error, message: 'Mounted source unavailable or unsafe; rescan required' })
    }
  }

  function networkAllowed() {
    return (
      configuration.metadataEnabled && getRunTimeEnv().RETROASSEMBLY_RUN_TIME_SHARED_ROM_METADATA_ENABLED === 'true'
    )
  }

  async function assertMetadataRepairSource(rom: typeof romTable.$inferSelect) {
    if (!networkAllowed()) {
      throw new MountedRepairError('metadata-policy')
    }
    const source = rom.mountedSource
    if (!source?.available) {
      throw new MountedRepairError('source-unavailable')
    }
    try {
      if (source.playlist?.inferred) {
        await currentInferredPlaylist(source)
      } else {
        const file = await openIndexedMountedMedia(configuration.roms, source)
        await file.handle.close()
      }
    } catch (error) {
      if (error instanceof HTTPException && error.status === 409) {
        throw new MountedRepairError('metadata-stale', error)
      }
      throw new MountedRepairError('source-unavailable', error)
    }
  }

  async function assertCatalogSource(rom: typeof romTable.$inferSelect) {
    await assertMetadataRepairSource(rom)
    if (rom.mountedSource && !hasMountedCatalogScope(rom.platform, rom.mountedSource.path)) {
      throw new MountedRepairError('catalog-unsupported')
    }
    return getMountedCatalogPlatform(rom.platform, rom.mountedSource?.path)
  }

  function automaticMetadataEnabled() {
    return settings.automaticMetadata && networkAllowed()
  }

  function getStatus(): MountedScanStatus {
    const platforms = library
      .select({
        indexed: count(),
        platform: romTable.platform,
        unsupported: sql<number>`sum(CASE WHEN json_extract(${romTable.mountedSource}, '$.unsupportedReason') IS NOT NULL THEN 1 ELSE 0 END)`,
      })
      .from(romTable)
      .where(and(visibleMountedCondition(), getUngroupedRomCondition(library)))
      .groupBy(romTable.platform)
      .orderBy(romTable.platform)
      .all()
    const unavailable =
      library
        .select({ count: count() })
        .from(romTable)
        .where(
          and(
            eq(romTable.status, statusEnum.normal),
            isNull(romTable.userId),
            isNotNull(romTable.mountedSource),
            sql`json_extract(${romTable.mountedSource}, '$.available') = 0`,
          ),
        )
        .get()?.count || 0
    let indexed = 0
    let unsupported = 0
    for (const platform of platforms) {
      indexed += platform.indexed
      unsupported += platform.unsupported
    }
    return structuredClone({
      ...status,
      automaticMetadataEnabled: automaticMetadataEnabled(),
      indexed,
      metadata,
      networkAllowed: networkAllowed(),
      platforms,
      settings,
      unavailable,
      unsupported,
    })
  }

  function selectMetadataJob(operation: 'metadata' | 'artwork', options: MetadataJobOptions) {
    const candidates = library
      .select({ id: romTable.id })
      .from(romTable)
      .where(
        and(
          visibleMountedCondition(options.platform),
          getUngroupedRomCondition(library),
          sql`json_extract(${romTable.mountedSource}, '$.metadata') != 'manual'`,
          options.automatic ? pendingMountedMetadata(options.retryErrors) : undefined,
          operation === 'artwork' ? and(isNull(romTable.gameBoxartFileIds), isNotNull(romTable.gameName)) : undefined,
        ),
      )
      .orderBy(romTable.id)
      .all()
    metadata = {
      errors: 0,
      lastStartedAt: new Date().toISOString(),
      operation,
      processed: 0,
      running: true,
      total: candidates.length,
    }
    return candidates
  }

  async function runMetadataJob(
    operation: 'metadata' | 'artwork',
    options: MetadataJobOptions,
    candidates: { id: string }[],
  ) {
    try {
      const { enrichMountedRom, retryMountedArtwork } = await import('./mounted-metadata.ts')
      const catalogs: MountedCatalogLoads = new Map()
      for (const candidate of candidates) {
        if (stopped || !networkAllowed() || (options.automatic && !automaticMetadataEnabled())) {
          break
        }
        const rom = library
          .select()
          .from(romTable)
          .where(and(eq(romTable.id, candidate.id), visibleMountedCondition(options.platform)))
          .get()
        if (!rom || rom.mountedSource?.metadata === 'manual') {
          metadata.processed += 1
          continue
        }
        try {
          if (rom.mountedSource?.playlist?.inferred) {
            await assertMetadataRepairSource(rom)
          }
          let artwork: MountedSource['artwork']
          if (operation === 'artwork') {
            const result = await retryMountedArtwork(library, rom, { catalogs })
            artwork = result.artwork === 'no-title' ? undefined : result.artwork
          } else {
            const result = await enrichMountedRom(library, rom, {
              allowArtwork: options.automatic ? automaticMetadataEnabled : undefined,
              assertCurrent: isAmigaPlatform(rom.platform) ? () => assertMetadataRepairSource(rom) : undefined,
              catalogs,
              retryArtwork: options.retryArtwork,
              root: configuration.roms,
            })
            artwork = result.mountedSource?.artwork
          }
          if (artwork === 'error') {
            metadata.errors += 1
          }
        } catch (error) {
          metadata.errors += 1
          metadata.error = error instanceof Error ? error.message : String(error)
        }
        metadata.processed += 1
        if (metadata.processed % 50 === 0 && metadata.processed < metadata.total) {
          await new Promise(function pause(resolve) {
            setTimeout(resolve, 1000)
          })
        }
      }
    } catch (error) {
      metadata.error = error instanceof Error ? error.message : String(error)
      console.error('Mounted metadata job failed:', error)
    } finally {
      metadata.running = false
      metadata.lastFinishedAt = new Date().toISOString()
    }
  }

  function startMetadataJob(operation: 'metadata' | 'artwork', options: MetadataJobOptions = {}) {
    if (!networkAllowed()) {
      throw new HTTPException(403, { message: 'Mounted metadata network access is disabled by server policy' })
    }
    if (metadata.running) {
      return getStatus()
    }
    clearTimeout(metadataTimer)
    const candidates = selectMetadataJob(operation, options)
    metadataTimer = setTimeout(async function explicitMetadata() {
      metadataTimer = undefined
      await runMetadataJob(operation, options, candidates)
    }, 0)
    metadataTimer.unref()
    return getStatus()
  }

  async function beginMetadata() {
    metadataTimer = undefined
    await enrichPending()
  }

  function scheduleEnrichment() {
    if (automaticMetadataEnabled() && !stopped && !metadata.running && !metadataTimer) {
      metadataTimer = setTimeout(beginMetadata, 0)
      metadataTimer.unref()
    }
  }

  async function enrichPending(retryErrors = true) {
    if (!automaticMetadataEnabled() || metadata.running || stopped) {
      return
    }
    const options: MetadataJobOptions = { automatic: true, retryErrors }
    const candidates = selectMetadataJob('metadata', options)
    await runMetadataJob('metadata', options, candidates)
  }

  function scheduleScan() {
    clearTimeout(timer)
    timer = undefined
    if (!stopped && settings.scanIntervalSeconds) {
      timer = setTimeout(tick, settings.scanIntervalSeconds * 1000)
      timer.unref()
    }
  }

  async function tick() {
    try {
      await scan()
      scheduleEnrichment()
    } catch {
      // A failed or partial traversal preserves the previous index and records the error.
    } finally {
      scheduleScan()
    }
  }

  function updateSettings(update: Partial<MountedLibrarySettings>) {
    const next = { ...settings, ...update }
    if (
      typeof next.automaticMetadata !== 'boolean' ||
      !Number.isSafeInteger(next.scanIntervalSeconds) ||
      next.scanIntervalSeconds < 0 ||
      next.scanIntervalSeconds > 86_400
    ) {
      throw new HTTPException(400, { message: 'Invalid mounted library settings' })
    }
    library
      .update(mountedLibrarySettingsTable)
      .set({ ...next, updatedAt: new Date() })
      .where(eq(mountedLibrarySettingsTable.id, 1))
      .run()
    settings = next
    scheduleScan()
    if (!settings.automaticMetadata && !metadata.running) {
      clearTimeout(metadataTimer)
      metadataTimer = undefined
    }
    scheduleEnrichment()
    return getStatus()
  }

  async function assertWritableDirectory(directory: string) {
    const canonical = await canonicalLocation(directory)
    for (const root of [configuration.roms, configuration.bios, configuration.esdeGamelists, configuration.esdeMedia]) {
      if (root && (isContainedPath(root.directory, canonical) || isContainedPath(canonical, root.directory))) {
        throw new Error('Writable storage overlaps a mounted source')
      }
    }
  }

  return {
    async applyMatch(rom: typeof romTable.$inferSelect, { candidateId, intent, snapshot }: MountedMatchSelection) {
      const platform = await assertCatalogSource(rom)
      if (snapshot !== matchSnapshot(rom)) {
        throw new MountedRepairError('metadata-stale')
      }
      const { getMountedCatalogEntry } = await import('./mounted-catalog.ts')
      const entry = await getMountedCatalogEntry(platform, candidateId)
      const { selectMountedCatalogMatch } = await import('./mounted-metadata.ts')
      return await selectMountedCatalogMatch(library, rom, {
        assertCurrent: () => assertMetadataRepairSource(rom),
        entry,
        intent,
      })
    },
    assertPlaylistDiscCurrent,
    assertWritableDirectory,
    configuration,
    enrichPending,
    getBioses(platform: PlatformName) {
      return structuredClone(bioses[platform] || [])
    },
    getStatus,
    hasEsdeMedia(id: string) {
      return Boolean(getIndexedEsdeMedia(id))
    },
    async identify(rom: typeof romTable.$inferSelect, match: MountedMetadataMatch) {
      if (!networkAllowed()) {
        throw new HTTPException(403, { message: 'Mounted metadata network access is disabled by server policy' })
      }
      const catalog = getMountedCatalogPlatform(rom.platform, rom.mountedSource?.path)
      if (catalog === 'amigacd32' || catalog === 'cdtv') {
        throw new HTTPException(422, {
          message: `Use Find match to select a title from the ${catalog === 'cdtv' ? 'CDTV' : 'CD32'} catalog`,
        })
      }
      if (rom.mountedSource?.playlist?.inferred) {
        await assertMetadataRepairSource(rom)
      }
      const { enrichMountedRom } = await import('./mounted-metadata.ts')
      const updated = await enrichMountedRom(library, rom, {
        ...match,
        manual: true,
        retryArtwork: true,
        root: configuration.roms,
      })
      if (!updated.mountedSource?.esde?.metadata) {
        return updated
      }
      return library.select(getDisplayedRomFields()).from(romTable).where(eq(romTable.id, updated.id)).get() ?? updated
    },
    listHiddenGames,
    readFile,
    readPlaylistDisc,
    refreshMetadata(options: { platform?: PlatformName; retryArtwork?: boolean } = {}) {
      return startMetadataJob('metadata', options)
    },
    restoreHiddenGame,
    retryArtwork(options: { platform?: PlatformName } = {}) {
      return startMetadataJob('artwork', options)
    },
    async retryGameArtwork(rom: typeof romTable.$inferSelect) {
      await assertMetadataRepairSource(rom)
      const { retryMountedArtwork } = await import('./mounted-metadata.ts')
      return await retryMountedArtwork(library, rom, { assertCurrent: () => assertMetadataRepairSource(rom) })
    },
    scan,
    scheduleEnrichment,
    async searchMatches(rom: typeof romTable.$inferSelect, query: string) {
      const platform = await assertCatalogSource(rom)
      const { searchMountedCatalog } = await import('./mounted-catalog.ts')
      const candidates = await searchMountedCatalog(platform, query)
      return { candidates, snapshot: matchSnapshot(rom) }
    },
    start() {
      stopped = false
      scheduleEnrichment()
      scheduleScan()
    },
    stop() {
      stopped = true
      if (metadataTimer) {
        metadata.running = false
      }
      clearTimeout(timer)
      clearTimeout(metadataTimer)
      timer = undefined
      metadataTimer = undefined
    },
    updateSettings,
  }
}

export async function initializeMountedLibrary(library: Library) {
  const configuration = await getMountedConfiguration()
  if (!configuration) {
    setMountedLibrary(undefined)
    return
  }
  getMountedLibrary()?.stop()
  const instance = createMountedLibrary(library, configuration)
  setMountedLibrary(instance)
  await instance.scan()
  instance.start()
}
