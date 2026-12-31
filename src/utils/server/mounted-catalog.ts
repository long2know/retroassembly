import { createHash, randomUUID } from 'node:crypto'
import { open, rm } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { getDirectories } from '#@/constants/env.ts'
import {
  getMountedLibretroName,
  type MountedCatalogPlatform,
  type MountedMatchCandidate,
} from '#@/constants/mounted-library.ts'
import { createAmigaCatalog } from './mounted-amiga-catalog.ts'
import { getMountedLibrary, MountedRepairError } from './mounted-library-runtime.ts'
import { assertMountedMetadataNetworkAllowed, readMountedProviderBytes } from './mounted-provider.ts'

const revision = '90601bff67dba7057381292f17e08ed2cecbd6dc'
const maxCachedCatalogs = 3
const maxCatalogLoads = 2
const maxResults = 12

const editionDetail = z
  .unknown()
  .optional()
  .transform((value) => (typeof value === 'string' ? value.trim().slice(0, 80) : undefined))
function boundedInteger(min: number, max: number) {
  return z
    .unknown()
    .optional()
    .transform((value) =>
      typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : undefined,
    )
}

const recordSchema = z.object({
  description: z.string().optional(),
  developer: z.string().optional(),
  genre: z.string().optional(),
  md5: editionDetail,
  name: z.string().trim().min(1).max(300),
  publisher: z.string().optional(),
  region: editionDetail,
  releaseyear: boundedInteger(1900, 2100),
  revision: editionDetail,
  rom_name: z.string().optional(),
  users: boundedInteger(1, 100),
})

export type CatalogRecord = z.infer<typeof recordSchema>

export interface CatalogEntry {
  candidate: MountedMatchCandidate
  coverNames: string[]
  aliases: string[]
  developer?: string
  genres?: string
  publisher?: string
  players?: number
}

interface Catalog {
  amiga?: ReturnType<typeof createAmigaCatalog>
  entries: Map<string, CatalogEntry>
}
export type MountedCatalogLoads = Map<MountedCatalogPlatform, Promise<Catalog>>
const cachedCatalogs = new Map<MountedCatalogPlatform, Catalog>()
const pendingCatalogs: MountedCatalogLoads = new Map()

function normalize(name: string) {
  return (
    name
      .normalize('NFKD')
      .toLowerCase()
      .replaceAll(/\p{Mark}/gu, '')
      .match(/[\p{Letter}\p{Number}]+/gu) || []
  )
}

function catalogEntry(platform: MountedCatalogPlatform, record: CatalogRecord): CatalogEntry {
  const { name } = record
  const shortName = platform === 'arcade' && record.rom_name ? path.posix.parse(record.rom_name).name : undefined
  const normalizedName = normalize(name).join(' ')
  const details = [record.region, record.revision].map((detail) =>
    detail && !normalizedName.includes(normalize(detail).join(' ')) ? detail : undefined,
  )
  const [region, gameRevision] = details
  const id = createHash('sha256')
    .update(JSON.stringify([revision, platform, name, shortName, region, gameRevision]))
    .digest('hex')
  const baseTitle = name.replace(/(?:\s+\([^()]*\)|\s+\[[^\][]*\])+$/u, '')
  const aliases = [
    name,
    baseTitle,
    record.description,
    record.rom_name,
    shortName,
    `${name} ${details.filter(Boolean).join(' ')}`,
  ].flatMap((alias) => (alias ? [normalize(alias).join(' ')] : []))
  return {
    aliases,
    candidate: { id, name, region, revision: gameRevision, shortName, year: record.releaseyear },
    coverNames: shortName && shortName !== name ? [name, shortName] : [name],
    developer: record.developer,
    genres: record.genre,
    players: record.users,
    publisher: record.publisher,
  }
}

async function loadCatalog(platform: MountedCatalogPlatform) {
  const system = getMountedLibretroName(platform)
  const url = `https://raw.githubusercontent.com/libretro/libretro-database/${revision}/rdb/${encodeURIComponent(system)}.rdb`
  assertMountedMetadataNetworkAllowed()
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15_000) })
  if (!response.ok || response.headers.get('Content-Type')?.split(';')[0] !== 'application/octet-stream') {
    await response.body?.cancel()
    throw new Error(`Unexpected catalog response (HTTP ${response.status})`)
  }
  // Commodore - Amiga.rdb at the pinned revision is 11,023,578 bytes.
  const maxCatalogSize = (platform === 'amiga' ? 11 : 10) * 1024 * 1024
  const bytes = await readMountedProviderBytes(response, maxCatalogSize, 'Libretro catalog')

  const { dataDirectory } = getDirectories()
  // Check the actual staging path: app data may also contain the read-only gamelists directory.
  const filename = path.join(dataDirectory, `.libretro-catalog-${randomUUID()}.rdb`)
  await getMountedLibrary()?.assertWritableDirectory(filename)
  const file = await open(filename, 'wx', 0o600)
  try {
    try {
      await file.writeFile(bytes)
    } finally {
      await file.close()
    }
    const { Libretrodb } = await import('libretrodb')
    const parsed = await Libretrodb.from(filename, { indexHashes: false })
    const entries = new Map<string, CatalogEntry>()
    const amiga =
      platform === 'amiga' || platform === 'amigacd32' || platform === 'cdtv' ? createAmigaCatalog(platform) : undefined
    for (const raw of parsed.getEntries()) {
      const { data: record } = recordSchema.safeParse(raw)
      if (record) {
        const entry = catalogEntry(platform, record)
        // Index individual disks before the manual picker merges identically named releases.
        amiga?.add(record, entry)
        const existing = entries.get(entry.candidate.id)
        if (existing) {
          const preferred = !existing.candidate.year && entry.candidate.year ? entry : existing
          preferred.aliases = [...new Set([...existing.aliases, ...entry.aliases])]
          entries.set(entry.candidate.id, preferred)
        } else {
          entries.set(entry.candidate.id, entry)
        }
      }
    }
    if (!entries.size) {
      throw new Error('Libretro catalog contains no recognized game records')
    }
    return { amiga, entries }
  } finally {
    await rm(filename, { force: true })
  }
}

async function getCatalog(platform: MountedCatalogPlatform) {
  assertMountedMetadataNetworkAllowed()
  const cached = cachedCatalogs.get(platform)
  if (cached) {
    cachedCatalogs.delete(platform)
    cachedCatalogs.set(platform, cached)
    return cached
  }
  const pending = pendingCatalogs.get(platform)
  if (pending) {
    return await pending
  }
  if (pendingCatalogs.size >= maxCatalogLoads) {
    throw new MountedRepairError('catalog-provider')
  }

  async function remember() {
    try {
      const catalog = await loadCatalog(platform)
      cachedCatalogs.set(platform, catalog)
      if (cachedCatalogs.size > maxCachedCatalogs) {
        const oldest = cachedCatalogs.keys().next().value
        if (oldest) {
          cachedCatalogs.delete(oldest)
        }
      }
      return catalog
    } catch (error) {
      if (error instanceof MountedRepairError) {
        throw error
      }
      console.warn('Unable to load the mounted game catalog:', error)
      throw new MountedRepairError('catalog-provider', error)
    } finally {
      pendingCatalogs.delete(platform)
    }
  }

  const loading = remember()
  pendingCatalogs.set(platform, loading)
  return await loading
}

function scoreAlias(alias: string, tokens: string[], query: string) {
  if (alias === query) {
    return 4
  }
  if (alias.startsWith(query)) {
    return 3
  }
  if (alias.includes(query)) {
    return 2
  }
  return tokens.every((token) => alias.includes(token)) ? 1 : 0
}

export async function searchMountedCatalog(platform: MountedCatalogPlatform, query: string) {
  const tokens = normalize(query)
  if (!tokens.length) {
    return []
  }
  const catalog = await getCatalog(platform)
  const normalizedQuery = tokens.join(' ')
  const matches: { candidate: MountedMatchCandidate; score: number }[] = []
  for (const { aliases, candidate } of catalog.entries.values()) {
    const score = Math.max(...aliases.map((alias) => scoreAlias(alias, tokens, normalizedQuery)))
    if (score > 0) {
      matches.push({ candidate, score })
    }
  }
  return matches
    .toSorted(
      (a, b) =>
        b.score - a.score ||
        a.candidate.name.localeCompare(b.candidate.name, 'en') ||
        a.candidate.id.localeCompare(b.candidate.id),
    )
    .slice(0, maxResults)
    .map(({ candidate }) => candidate)
}

export async function getMountedCatalogEntry(platform: MountedCatalogPlatform, candidateId: string) {
  const catalog = await getCatalog(platform)
  const entry = catalog.entries.get(candidateId)
  if (!entry) {
    throw new MountedRepairError('invalid-candidate')
  }
  const coverNames = catalog.amiga?.coverNames(entry.candidate.name, candidateId)
  return coverNames ? { ...entry, coverNames } : entry
}

export async function getMountedAmigaCatalog(platform: MountedCatalogPlatform, loads?: MountedCatalogLoads) {
  assertMountedMetadataNetworkAllowed()
  // A failed download must not trigger another download for every game in this job.
  const loading = loads?.get(platform) ?? getCatalog(platform)
  loads?.set(platform, loading)
  const { amiga } = await loading
  if (!amiga) {
    throw new MountedRepairError('catalog-unsupported')
  }
  return amiga
}
