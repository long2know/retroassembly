import { createHash } from 'node:crypto'
import path from 'node:path'
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm'
import { DateTime } from 'luxon'
import { createClient, type IdentifyParameter, type QueryParameter } from 'msleuth/client'
import { z } from 'zod'
import { getDirectories, getRunTimeEnv } from '#@/constants/env.ts'
import {
  getMountedCatalogPlatform,
  getMountedLibretroName,
  getMountedManualMetadataFields,
  type MountedArtworkOutcome,
  type MountedCatalogPlatform,
  type MountedIdentification,
  type MountedMatchCandidate,
  type MountedMatchIntent,
  type MountedMetadataField,
  type MountedSource,
} from '#@/constants/mounted-library.ts'
import { isAmigaPlatform, type PlatformName } from '#@/constants/platform.ts'
import { romTable, statusEnum } from '#@/databases/schema.ts'
import { getPinnedLibretroThumbnailUrl, libretroThumbnailsHost } from '#@/utils/isomorphic/cdn.ts'
import type { createDrizzle } from './drizzle.ts'
import { getMountedAmigaCatalog, type CatalogEntry, type MountedCatalogLoads } from './mounted-catalog.ts'
import type { MountedRoot } from './mounted-files.ts'
import { getMountedIdentification } from './mounted-identification.ts'
import { MountedRepairError } from './mounted-library-runtime.ts'
import {
  assertMountedMetadataNetworkAllowed,
  pendingMountedMetadata,
  readMountedProviderBytes,
} from './mounted-provider.ts'
import { getUngroupedRomCondition } from './rom-access.ts'
import { createFilesystemStorage } from './storage.ts'

type Library = ReturnType<typeof createDrizzle>['library']
type MountedRom = typeof romTable.$inferSelect

interface EnrichmentOptions {
  allowArtwork?: () => boolean
  assertCurrent?: () => Promise<void>
  catalogs?: MountedCatalogLoads
  launchboxId?: number
  libretroId?: string
  manual?: boolean
  name?: string
  retryArtwork?: boolean
  root?: MountedRoot
}

interface ArtworkOptions {
  allowArtwork?: () => boolean
  refreshArtwork?: boolean
  retryArtwork?: boolean
}

const nullableString = z.string().nullish()
const nullableNumber = z.union([z.number(), z.string()]).nullish()
const metadataSchema = z.object({
  launchbox: z
    .looseObject({
      databaseId: z.number().nullish(),
      developer: nullableString,
      genres: nullableString,
      maxPlayers: nullableNumber,
      name: nullableString,
      overview: nullableString,
      publisher: nullableString,
      releaseDate: nullableString,
      releaseYear: nullableNumber,
    })
    .nullish(),
  libretro: z
    .looseObject({
      developer: nullableString,
      genres: nullableString,
      id: nullableString,
      md5: nullableString,
      name: nullableString,
      publisher: nullableString,
      releaseyear: nullableNumber,
      users: nullableNumber,
    })
    .nullish(),
})

class NoProviderMatchError extends Error {
  override name = 'NoProviderMatchError'
}

type ProviderMetadata = z.infer<typeof metadataSchema>

async function requestMetadata(parameter: { identify: IdentifyParameter } | { query: QueryParameter }) {
  assertMountedMetadataNetworkAllowed()
  const env = getRunTimeEnv()
  const hosts = [
    env.RETROASSEMBLY_RUN_TIME_MSLEUTH_HOST,
    ...env.RETROASSEMBLY_RUN_TIME_MSLEUTH_FALLBACK_HOST.split(','),
  ].filter(Boolean)
  const signal = AbortSignal.timeout(15_000)
  let lastError: unknown = new Error('No metadata provider is configured')
  for (const host of hosts) {
    try {
      const client = createClient(host, {
        async fetch(input, init) {
          assertMountedMetadataNetworkAllowed()
          const response = await fetch(input, { ...init, redirect: 'error', signal })
          if (!response.ok) {
            await response.body?.cancel()
            throw new Error(`Metadata provider returned HTTP ${response.status}`)
          }
          return response
        },
      })
      return 'identify' in parameter ? await client.identify(parameter.identify) : await client.query(parameter.query)
    } catch (error) {
      lastError = error
    }
  }
  throw lastError
}

function coverFilename(name: string) {
  return `${name.replaceAll(/[&*/:`<>?\\|"]/gu, '_')}.png`
}

export function getMountedCoverUrl(platform: MountedCatalogPlatform, name: string) {
  return new URL(
    [getMountedLibretroName(platform), 'Named_Boxarts', coverFilename(name)]
      .map((segment) => encodeURIComponent(segment))
      .join('/'),
    libretroThumbnailsHost,
  )
}

function getImageExtension(mimeType: string, bytes: Buffer) {
  if (mimeType === 'image/png' && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    return 'png'
  }
  if (mimeType === 'image/jpeg' && bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) {
    return 'jpg'
  }
  if (
    mimeType === 'image/webp' &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'webp'
  }
  throw new Error('Cover provider image does not match its declared image type')
}

export async function cacheMountedCover(rom: MountedRom, name: string) {
  if (!rom.mountedSource) {
    throw new Error('Not a mounted ROM')
  }
  const platform = getMountedCatalogPlatform(rom.platform, rom.mountedSource.path)
  const url = getMountedCoverUrl(platform, name)
  const mirror = getPinnedLibretroThumbnailUrl(getMountedLibretroName(platform), coverFilename(name))
  const signal = AbortSignal.timeout(10_000)
  for (const provider of mirror ? [url, mirror] : [url]) {
    assertMountedMetadataNetworkAllowed()
    const response = await fetch(provider, { redirect: 'error', signal })
    if (response.status === 404) {
      await response.body?.cancel()
      continue
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`Cover provider returned HTTP ${response.status}`)
    }
    const mimeType = response.headers.get('Content-Type')?.split(';')[0]
    if (!mimeType || !['image/png', 'image/jpeg', 'image/webp'].includes(mimeType)) {
      await response.body?.cancel()
      throw new Error('Cover provider returned an unsupported image type')
    }
    const bytes = await readMountedProviderBytes(response, 10 * 1024 * 1024, 'Cover provider image')
    const extension = getImageExtension(mimeType, bytes)
    const coverKey = createHash('sha256').update(url.href).update(bytes).digest('hex').slice(0, 24)
    const id = `metadata/${rom.id}/${rom.mountedSource.revision}-${coverKey}.${extension}`
    const { storageDirectory } = getDirectories()
    const storage = createFilesystemStorage(storageDirectory)
    if (!(await storage.head(id))) {
      await storage.put(id, new Blob([bytes], { type: mimeType }))
    }
    return id
  }
}

function uniqueNames(...names: (string | null | undefined)[]) {
  return [...new Set(names.filter((name): name is string => Boolean(name?.trim())))]
}

function amigaCoverTitle(name: string) {
  // The Amiga thumbnail set uses base titles for releases tagged e.g. "(Disk 1)[a]".
  return name.replace(/(?:\s*(?:\([^()]*\)|\[[^\][]*\]))+$/u, '')
}

function providerCoverNames(metadata: ProviderMetadata, title: string | null) {
  return uniqueNames(metadata.libretro?.name, metadata.launchbox?.name, title)
}

function currentCoverNames(rom: MountedRom) {
  const source = rom.mountedSource
  const match = source?.artworkMatch ?? source?.catalogMatch
  if (match) {
    return match.coverNames ?? uniqueNames(match.name, match.shortName)
  }
  if (source && getMountedManualMetadataFields(source).includes('gameName')) {
    return uniqueNames(rom.gameName)
  }
  const stored = metadataSchema.safeParse(rom.rawGameMetadata || {})
  return providerCoverNames(stored.data || {}, rom.gameName)
}

function getArtworkTarget(rom: MountedRom, name?: string) {
  const platform = getMountedCatalogPlatform(rom.platform, rom.mountedSource?.path)
  return name ? createHash('sha256').update(getMountedCoverUrl(platform, name).href).digest('hex') : undefined
}

function hasManualArtwork(rom: MountedRom) {
  return (
    rom.mountedSource?.artwork === 'manual' ||
    rom.gameBoxartFileIds?.split(',').some((id) => !id.startsWith('metadata/'))
  )
}

async function resolveArtwork(rom: MountedRom, names: string[], options: ArtworkOptions) {
  const source = rom.mountedSource
  if (!source) {
    throw new Error('Not a mounted ROM')
  }
  const current = {
    artwork: source.artwork || 'pending',
    artworkAttemptedAt: source.artworkAttemptedAt,
    artworkError: source.artworkError,
    artworkTarget: source.artworkTarget,
    gameBoxartFileIds: rom.gameBoxartFileIds,
  }
  if (hasManualArtwork(rom)) {
    return {
      ...current,
      artwork: 'manual' as const,
      artworkError: undefined,
    }
  }
  const target = getArtworkTarget(rom, names[0])
  const previousTarget = source.artworkTarget || getArtworkTarget(rom, currentCoverNames(rom)[0])
  const changed = target !== previousTarget
  const artworkFailed = source.artwork === 'missing' || source.artwork === 'error'
  if (!changed && rom.gameBoxartFileIds && !options.refreshArtwork) {
    return { ...current, artwork: artworkFailed ? current.artwork : ('ready' as const), artworkTarget: target }
  }
  if ((!changed && !options.retryArtwork && artworkFailed) || options.allowArtwork?.() === false) {
    return changed
      ? { artwork: 'pending' as const, artworkTarget: target, gameBoxartFileIds: null }
      : { ...current, artworkTarget: target }
  }
  const attempt = {
    artworkAttemptedAt: Date.now(),
    artworkTarget: target,
    gameBoxartFileIds: changed ? null : rom.gameBoxartFileIds,
  }
  try {
    const candidates = isAmigaPlatform(rom.platform)
      ? uniqueNames(...names, ...names.map((name) => amigaCoverTitle(name))).slice(0, 3)
      : names
    for (const name of candidates) {
      const id = await cacheMountedCover(rom, name)
      if (id) {
        return { ...attempt, artwork: 'ready' as const, gameBoxartFileIds: id }
      }
    }
    return { ...attempt, artwork: 'missing' as const }
  } catch (error) {
    if (error instanceof MountedRepairError) {
      throw error
    }
    const artworkError = error instanceof Error ? error.message : String(error)
    console.warn(`Mounted artwork request failed: ${artworkError}`)
    return { ...attempt, artwork: 'error' as const, artworkError }
  }
}

async function updateMountedMetadata(library: Library, rom: MountedRom, values: Partial<typeof romTable.$inferInsert>) {
  const source = rom.mountedSource
  if (!source) {
    throw new MountedRepairError('source-unavailable')
  }
  const [updated] = await library
    .update(romTable)
    .set(values)
    .where(
      and(
        eq(romTable.id, rom.id),
        eq(romTable.status, statusEnum.normal),
        isNull(romTable.userId),
        eq(romTable.mountedSource, source),
        eq(romTable.updatedAt, rom.updatedAt),
      ),
    )
    .returning()
  if (!updated) {
    throw new MountedRepairError('metadata-stale')
  }
  return updated
}

async function findProviderMatch(
  platform: PlatformName,
  identification: MountedIdentification,
  match?: EnrichmentOptions,
) {
  if (match?.launchboxId || match?.libretroId) {
    const results = await requestMetadata({
      query: { conditions: [{ launchboxId: match.launchboxId, libretroId: match.libretroId }] },
    })
    const result = results?.[0]
    return result && metadataSchema.parse(result)
  }

  const payload =
    identification.mode === 'zip-entry' && identification.payloadName
      ? path.posix.basename(identification.payloadName)
      : undefined
  const names = match ? [match.name || identification.name] : uniqueNames(payload, identification.name)
  for (const [index, name] of names.entries()) {
    const results = await requestMetadata({
      identify: { files: [{ md5: !match && index === 0 ? identification.md5 : undefined, name }], platform },
    })
    const result = results?.[0]
    if (result) {
      const metadata = metadataSchema.parse(result)
      if (metadata.launchbox?.name || metadata.libretro?.name) {
        return metadata
      }
    }
  }
}

function catalogFields(
  entry: Pick<CatalogEntry, 'developer' | 'genres' | 'players' | 'publisher'>,
  year?: number,
  manualFields: ReadonlySet<MountedMetadataField> = new Set(),
) {
  return {
    gameDescription: manualFields.has('gameDescription') ? undefined : null,
    gameDeveloper: manualFields.has('gameDeveloper') ? undefined : (entry.developer ?? null),
    gameGenres: manualFields.has('gameGenres') ? undefined : (entry.genres ?? null),
    gamePlayers: manualFields.has('gamePlayers') ? undefined : (entry.players ?? null),
    gamePublisher: manualFields.has('gamePublisher') ? undefined : (entry.publisher ?? null),
    gameRating: null,
    gameReleaseDate: manualFields.has('gameReleaseDate') ? undefined : null,
    gameReleaseYear: manualFields.has('gameReleaseDate') ? null : (year ?? null),
    launchboxGameId: null,
    libretroGameId: null,
    rawGameMetadata: null,
  }
}

export async function enrichMountedRom(library: Library, rom: MountedRom, options: EnrichmentOptions = {}) {
  if (!rom.mountedSource?.available) {
    throw new Error('Mounted source is unavailable')
  }
  assertMountedMetadataNetworkAllowed()
  const match = options.manual || options.launchboxId || options.libretroId || options.name ? options : undefined
  if (rom.mountedSource.metadata === 'manual' && !match) {
    return rom
  }
  let source: MountedSource = rom.mountedSource
  let current = rom
  try {
    const identification = await getMountedIdentification(rom, options.root)
    if (source.identification !== identification) {
      const nextSource = { ...source, identification }
      current = await updateMountedMetadata(library, current, { mountedSource: nextSource })
      source = nextSource
    }
    if (identification.mode === 'ambiguous' && !match) {
      throw new Error(identification.error || 'Ambiguous ZIP requires an explicit manual metadata match')
    }
    if (isAmigaPlatform(rom.platform) && !match) {
      const catalog = await getMountedAmigaCatalog(
        getMountedCatalogPlatform(rom.platform, source.path),
        options.catalogs,
      )
      const result = catalog.match(identification, source.playlist)
      const next: MountedSource = {
        ...source,
        amigaCatalogVersion: 1,
        metadata: 'ready',
        metadataAttemptedAt: Date.now(),
        metadataError: undefined,
        metadataOutcome: result ? 'matched' : 'no-match',
      }
      if (!result) {
        await options.assertCurrent?.()
        return await updateMountedMetadata(library, current, { mountedSource: next })
      }
      const { confidence, coverNames, id, name, title, year } = result
      const { gameBoxartFileIds, ...artwork } = await resolveArtwork(
        current,
        source.artworkMatch ? currentCoverNames(current) : coverNames,
        { ...options, retryArtwork: options.retryArtwork || !source.catalogMatch },
      )
      await options.assertCurrent?.()
      return await updateMountedMetadata(library, current, {
        ...catalogFields(result, year),
        gameBoxartFileIds,
        gameName: title,
        mountedSource: {
          ...next,
          artworkError: undefined,
          ...artwork,
          catalogMatch: { coverNames, id, name },
          identification: { ...identification, confidence },
        },
      })
    }
    const metadata = (await findProviderMatch(rom.platform, identification, match)) || {}
    const { launchbox, libretro } = metadata
    const gameName = launchbox?.name || libretro?.name
    if (!gameName) {
      throw new NoProviderMatchError(
        'No provider match was found; edit the app metadata or retry with a different name',
      )
    }
    const artworkMatch = match ? undefined : source.artworkMatch
    const { gameBoxartFileIds, ...artwork } = await resolveArtwork(
      current,
      artworkMatch ? currentCoverNames(current) : providerCoverNames(metadata, gameName),
      options,
    )
    const date = launchbox?.releaseDate ? DateTime.fromISO(launchbox.releaseDate) : undefined
    const year = Number(launchbox?.releaseYear || libretro?.releaseyear)
    const players = Number(launchbox?.maxPlayers || libretro?.users)
    return await updateMountedMetadata(library, current, {
      gameBoxartFileIds,
      gameDescription: launchbox?.overview ?? null,
      gameDeveloper: launchbox?.developer || libretro?.developer || null,
      gameGenres: (launchbox?.genres || libretro?.genres)?.replaceAll(';', ',') ?? null,
      gameName,
      gamePlayers: Number.isSafeInteger(players) && players > 0 ? players : null,
      gamePublisher: launchbox?.publisher || libretro?.publisher || null,
      gameReleaseDate: date?.isValid ? date.toJSDate() : null,
      gameReleaseYear: Number.isSafeInteger(year) && year > 0 ? year : null,
      launchboxGameId: launchbox?.databaseId ?? null,
      libretroGameId: libretro?.id ?? null,
      mountedSource: {
        ...source,
        artworkError: undefined,
        ...artwork,
        artworkMatch,
        catalogMatch: undefined,
        identification: {
          ...identification,
          confidence:
            !match && identification.md5 && libretro?.md5?.toLowerCase() === identification.md5
              ? 'content'
              : 'filename',
        },
        manualMetadataFields: match ? [] : undefined,
        metadata: match ? 'manual' : 'ready',
        metadataAttemptedAt: Date.now(),
        metadataError: undefined,
        metadataOutcome: 'matched',
      },
      rawGameMetadata: { launchbox, libretro },
    })
  } catch (error) {
    if (error instanceof MountedRepairError && error.code !== 'catalog-provider') {
      throw error
    }
    const message = error instanceof Error ? error.message : String(error)
    await updateMountedMetadata(library, current, {
      mountedSource: {
        ...source,
        ...(isAmigaPlatform(rom.platform) && !match ? { amigaCatalogVersion: 1 } : {}),
        metadata: source.metadata === 'manual' ? 'manual' : 'error',
        metadataAttemptedAt: Date.now(),
        metadataError: message,
        metadataOutcome: error instanceof NoProviderMatchError ? 'no-match' : 'error',
      },
    })
    if (!(error instanceof NoProviderMatchError || error instanceof MountedRepairError)) {
      console.warn(`Mounted metadata request failed: ${message}`)
    }
    throw error
  }
}

function matchesEditionDetail(name: string, previous: unknown, candidate?: string) {
  if (candidate) {
    return previous === candidate
  }
  return (
    previous === undefined ||
    previous === null ||
    (typeof previous === 'string' && (name.includes(`(${previous})`) || name.includes(`[${previous}]`)))
  )
}

function isCurrentCatalogRelease(rom: MountedRom, candidate: MountedMatchCandidate) {
  const confirmed = rom.mountedSource?.catalogMatch
  if (confirmed) {
    return confirmed.id === candidate.id
  }

  const { data: previous } = metadataSchema.shape.libretro.safeParse(rom.rawGameMetadata?.libretro)
  return (
    previous?.name === candidate.name &&
    previous.platform === getMountedLibretroName(getMountedCatalogPlatform(rom.platform, rom.mountedSource?.path)) &&
    (!rom.libretroGameId || previous.id === rom.libretroGameId) &&
    matchesEditionDetail(candidate.name, previous.region, candidate.region) &&
    matchesEditionDetail(candidate.name, previous.revision, candidate.revision) &&
    (!candidate.shortName ||
      (typeof previous.romName === 'string' && path.posix.parse(previous.romName).name === candidate.shortName))
  )
}

export async function selectMountedCatalogMatch(
  library: Library,
  rom: MountedRom,
  {
    assertCurrent,
    entry,
    intent = 'match',
  }: { assertCurrent: () => Promise<void>; entry: CatalogEntry; intent?: MountedMatchIntent },
) {
  const source = rom.mountedSource
  if (!source?.available) {
    throw new MountedRepairError('source-unavailable')
  }
  const { candidate } = entry
  const coverOnly = intent === 'cover'
  const sameRelease = !coverOnly && isCurrentCatalogRelease(rom, candidate)
  const artworkMatch = sameRelease ? source.artworkMatch : undefined
  const selected = {
    coverNames: isAmigaPlatform(rom.platform) ? entry.coverNames : undefined,
    name: candidate.name,
    shortName: candidate.shortName,
  }
  const names = artworkMatch ? currentCoverNames(rom) : entry.coverNames
  const { gameBoxartFileIds, ...artwork } = await resolveArtwork(rom, names, {
    refreshArtwork: coverOnly,
    retryArtwork: true,
  })
  await assertCurrent()
  if (coverOnly) {
    if (artwork.artwork === 'ready' && gameBoxartFileIds) {
      await updateMountedMetadata(library, rom, {
        gameBoxartFileIds,
        mountedSource: {
          ...source,
          artworkError: undefined,
          ...artwork,
          artworkMatch: selected,
        },
      })
    }
    return { artwork: reportedArtwork(artwork.artwork) }
  }

  const manualFields = new Set(getMountedManualMetadataFields(source))
  const replacement = sameRelease ? {} : catalogFields(entry, candidate.year, manualFields)
  const identification =
    sameRelease || !source.identification ? source.identification : { ...source.identification, confidence: undefined }
  await updateMountedMetadata(library, rom, {
    ...replacement,
    gameBoxartFileIds,
    gameName: candidate.name,
    mountedSource: {
      ...source,
      artworkError: undefined,
      ...artwork,
      artworkMatch,
      catalogMatch: { id: candidate.id, ...selected },
      identification,
      manualMetadataFields: [...manualFields].filter((field) => field !== 'gameName'),
      metadata: 'manual',
      metadataAttemptedAt: Date.now(),
      metadataError: undefined,
      metadataOutcome: 'matched',
    },
  })
  return { artwork: reportedArtwork(artwork.artwork) }
}

function reportedArtwork(artwork?: MountedSource['artwork']): MountedArtworkOutcome {
  if (artwork === 'ready' || artwork === 'error' || artwork === 'manual' || artwork === 'missing') {
    return artwork
  }
  return 'no-title'
}

export async function retryMountedArtwork(
  library: Library,
  rom: MountedRom,
  { assertCurrent, catalogs }: Pick<EnrichmentOptions, 'assertCurrent' | 'catalogs'> = {},
) {
  const source = rom.mountedSource
  if (!source?.available) {
    throw new MountedRepairError('source-unavailable')
  }
  assertMountedMetadataNetworkAllowed()
  if (hasManualArtwork(rom)) {
    return { artwork: 'manual' as const }
  }
  let names = currentCoverNames(rom)
  const selection = source.artworkMatch ?? source.catalogMatch
  if (isAmigaPlatform(rom.platform) && names[0] && !selection?.coverNames) {
    const catalog = await getMountedAmigaCatalog(getMountedCatalogPlatform(rom.platform, source.path), catalogs)
    const id = source.artworkMatch ? undefined : source.catalogMatch?.id
    names = catalog.coverNames(names[0], id) ?? []
    if (selection && rom.gameBoxartFileIds && names.length) {
      names = uniqueNames(selection.name, ...names)
    }
  }
  if (!names.length) {
    return { artwork: 'no-title' as const }
  }
  const { gameBoxartFileIds, ...artwork } = await resolveArtwork(rom, names, {
    refreshArtwork: Boolean(assertCurrent),
    retryArtwork: true,
  })
  await assertCurrent?.()
  await updateMountedMetadata(library, rom, {
    gameBoxartFileIds,
    mountedSource: { ...source, artworkError: undefined, ...artwork },
  })
  return { artwork: reportedArtwork(artwork.artwork) }
}

export async function enrichMountedRoms(library: Library, retryErrors = true, options: EnrichmentOptions = {}) {
  const pending = await library
    .select()
    .from(romTable)
    .where(
      and(
        eq(romTable.status, statusEnum.normal),
        isNull(romTable.userId),
        isNotNull(romTable.mountedSource),
        sql`json_extract(${romTable.mountedSource}, '$.available') = 1`,
        getUngroupedRomCondition(library),
        pendingMountedMetadata(retryErrors),
      ),
    )
    .orderBy(sql`CASE WHEN json_extract(${romTable.mountedSource}, '$.metadata') = 'error' THEN 1 ELSE 0 END`)
    .limit(50)
  const job: EnrichmentOptions = { ...options, catalogs: new Map() }
  for (const rom of pending) {
    try {
      await enrichMountedRom(library, rom, job)
    } catch {
      // Each failed attempt is persisted without discarding earlier metadata or cached digests.
    }
  }
  return pending.length === 50
}
