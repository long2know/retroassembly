import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import fs, {
  link,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  writeFile,
  type FileHandle,
} from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import path from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { gzipSync } from 'node:zlib'
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js'
import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { Hono } from 'hono'
import { contextStorage } from 'hono/context-storage'
import { matchRoutes } from 'react-router'
import { z } from 'zod'
import { app as api } from '#@/api/app.ts'
import { inGameSaveAccountHeader, inGameSaveSize } from '#@/constants/in-game-save.ts'
import {
  esdeMediaKinds,
  getMountedFormat,
  mountedPlaylistMaxBytes,
  resolveMountedPlatform,
  type MountedSource,
} from '#@/constants/mounted-library.ts'
import { platformMap } from '#@/constants/platform.ts'
import { getRomPlayback } from '#@/controllers/preference/rom-core-preference.ts'
import { getRoms } from '#@/controllers/roms/get-roms.ts'
import {
  favoriteTable,
  inGameSaveTable,
  launchRecordTable,
  libraryModeEnum,
  romCorePreferenceTable,
  romTable,
  sessionTable,
  stateTable,
  statusEnum,
  userPreferenceTable,
  userTable,
} from '#@/databases/schema.ts'
import { auth } from '#@/middlewares/auth.ts'
import { baseUrl } from '#@/middlewares/base-url.ts'
import { globals } from '#@/middlewares/globals.ts'
import { createMountedPbpPreparation, fetchMountedPbp } from '#@/pages/library/utils/mounted-pbp.ts'
import { getRomUrl } from '#@/pages/library/utils/rom.ts'
import { routes } from '#@/pages/routes.ts'
import { createDrizzle } from '#@/utils/server/drizzle.ts'
import {
  getMountedConfiguration,
  getMountedFileId,
  getMountedPath,
  validateMountedRelativePath,
  validateMountedRoot,
} from '#@/utils/server/mounted-files.ts'
import { getMountedIdentification } from '#@/utils/server/mounted-identification.ts'
import { setMountedLibrary } from '#@/utils/server/mounted-library-runtime.ts'
import { createMountedLibrary } from '#@/utils/server/mounted-library.ts'
import { cacheMountedCover, enrichMountedRom, getMountedCoverUrl } from '#@/utils/server/mounted-metadata.ts'
import { requireRom } from '#@/utils/server/rom-access.ts'
import { createFilesystemStorage, createStorage } from '#@/utils/server/storage.ts'
import { createSupabase } from '#@/utils/server/supabase.ts'
import { syntheticCatalog, syntheticCover } from '../e2e/fixtures/synthetic-catalog.ts'
import { createSyntheticBatteryNesRom, createSyntheticNesRom } from '../e2e/fixtures/synthetic-nes.ts'
import { createSyntheticPsxPbp } from '../e2e/fixtures/synthetic-psx.ts'

const playlistBinding = z.object({ disc: z.number(), revision: z.string() })
const playlistResponse = z.object({
  discs: z.array(z.object({ path: z.string(), revision: z.string() })),
  inferred: z.boolean().optional(),
  revision: z.string(),
})

const romResponse = z.object({
  fileId: z.string(),
  fileName: z.string(),
  gameBoxartFileIds: z.string().nullable(),
  gameName: z.string().nullable(),
  id: z.string(),
  isFavorite: z.union([z.boolean(), z.number()]),
  mountedSource: z
    .object({
      artwork: z.string().optional(),
      available: z.boolean(),
      esde: z
        .object({ media: z.array(z.object({ fileId: z.string(), kind: z.enum(esdeMediaKinds) })).optional() })
        .optional(),
      metadata: z.string(),
      metadataError: z.string().optional(),
      path: z.string(),
      pbpEndPatch: z.object({ end: z.number(), offset: z.number() }).optional(),
      playlist: playlistResponse.optional(),
      playlistIssue: z.object({ code: z.string(), line: z.number().optional() }).optional(),
      revision: z.string(),
      unsupportedReason: z.string().optional(),
    })
    .nullable(),
  platform: z.string(),
  userId: z.string().nullable(),
})
const romListResponse = z.object({
  pagination: z.object({ total: z.number() }),
  roms: z.array(romResponse),
})

const defaultFiles = { 'roms/NES/Nested/雪 & Hero.NES': 'original ROM' }

function createFixtureApp(library: ReturnType<typeof createDrizzle>['library']) {
  const app = new Hono()
  app.use(contextStorage())
  app.use(baseUrl())
  app.use(async (c, next) => {
    c.set('db', { library })
    c.set('storage', createStorage())
    c.set('supabase', createSupabase())
    await next()
  })
  app.use(globals(), auth())
  app.get('/api/v1/fixture/playback/:id', async (c) =>
    c.json(await getRomPlayback(await requireRom(c.req.param('id')))),
  )
  app.get('/api/v1/fixture/favorites', async (c) => c.json(await getRoms({ favorite: true })))
  app.get('/api/v1/fixture/amiga600', async (c) =>
    c.json(await getRoms({ gameFilter: c.req.query('filter'), orderBy: 'released', platform: 'amiga600' })),
  )
  app.route('', api)
  return app
}

async function expectStatus(pending: Promise<Response>, status: number) {
  const response = await pending
  assert.equal(response.status, status, await response.clone().text())
  return response
}

function compareInventory(first: string[], second: string[]) {
  return JSON.stringify(first).localeCompare(JSON.stringify(second), 'en')
}

function getFetchUrl(input: Parameters<typeof fetch>[0]) {
  return new URL(input instanceof Request ? input.url : String(input))
}

async function getIdentifyName(input: Parameters<typeof fetch>[0], init?: RequestInit) {
  let body: unknown
  if (input instanceof Request) {
    body = await input.clone().json()
  } else {
    if (typeof init?.body !== 'string') {
      throw new TypeError('Expected a JSON identification request')
    }
    body = JSON.parse(init.body)
  }
  const parsed = z.object({ files: z.array(z.object({ name: z.string() })) }).parse(body)
  const [file] = parsed.files
  assert.ok(file)
  return file.name
}

async function writeFixture(root: string, relative: string, bytes: string | Uint8Array) {
  const filename = path.join(root, relative)
  await mkdir(path.dirname(filename), { recursive: true })
  await writeFile(filename, bytes)
}

async function seedLegacyHiddenRom(library: ReturnType<typeof createDrizzle>['library'], id: string) {
  await library.update(romTable).set({ status: statusEnum.deleted }).where(eq(romTable.id, id))
}

function playlistSaveForm(
  romId: string,
  type: 'auto' | 'manual',
  { core = 'pcsx_rearmed', disc, revision }: { core?: string; disc?: string; revision?: string } = {},
) {
  const body = new FormData()
  body.set('core', core)
  body.set('rom', romId)
  body.set('state', new File(['state'], 'fixture.state'))
  body.set('thumbnail', new File(['thumbnail'], 'fixture.png'))
  body.set('type', type)
  if (disc !== undefined) {
    body.set('disc', disc)
  }
  if (revision !== undefined) {
    body.set('playlistRevision', revision)
  }
  return { body, method: 'POST' }
}

function trackFileHandles(
  t: TestContext,
  configure?: (handle: FileHandle, filename: Parameters<typeof fs.open>[0]) => void,
) {
  const opened: { closeCalls: number; handle: FileHandle }[] = []
  const nativeOpen = fs.open
  async function trackOpen(...args: Parameters<typeof fs.open>) {
    const handle = await nativeOpen(...args)
    const record = { closeCalls: 0, handle }
    const { close } = handle
    async function trackClose() {
      record.closeCalls += 1
      await close()
    }
    t.mock.method(handle, 'close', trackClose)
    opened.push(record)
    configure?.(handle, args[0])
    return handle
  }
  t.mock.method(fs, 'open', trackOpen)
  syncBuiltinESMExports()
  t.after(function restoreFileHandleMocks() {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  return opened
}

async function sourceSnapshot(root: string, relative = '') {
  const result: Record<string, { bytes: string; changed: number; modified: number }> = {}
  for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
    const filename = relative ? `${relative}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      Object.assign(result, await sourceSnapshot(root, filename))
    } else if (entry.isFile()) {
      const info = await stat(path.join(root, filename))
      result[filename] = {
        bytes: createHash('sha256')
          .update(await readFile(path.join(root, filename)))
          .digest('hex'),
        changed: info.ctimeMs,
        modified: info.mtimeMs,
      }
    }
  }
  return result
}

async function fixture(
  t: TestContext,
  files: Record<string, string | Uint8Array> = defaultFiles,
  esde: { gamelists?: boolean; media?: boolean } = {},
) {
  const root = path.resolve('tests/.mounted-library-fixtures', randomUUID())
  const { resolve } = path
  t.mock.method(path, 'resolve', (...segments: string[]) => {
    const absolute = resolve(...segments)
    return absolute === '/app/emulation/storage/downloaded_media'
      ? path.join(root, 'emulation/storage/downloaded_media')
      : absolute
  })
  const connections: ReturnType<typeof createDrizzle>['library'][] = []
  t.after(async () => {
    setMountedLibrary(undefined)
    for (const connection of connections) {
      connection.$client.close()
    }
    await rm(root, { force: true, recursive: true })
  })
  const data = path.join(root, 'data')
  const storage = path.join(data, 'storage')
  const roms = path.join(root, 'roms')
  const bios = path.join(root, 'bios')
  for (const directory of [storage, roms, bios]) {
    await mkdir(directory, { recursive: true })
  }
  for (const [filename, bytes] of Object.entries(files)) {
    await writeFixture(root, filename, bytes)
  }
  t.mock.property(process, 'env', {
    ...process.env,
    RETROASSEMBLY_RUN_TIME_DATA_DIRECTORY: data,
    RETROASSEMBLY_RUN_TIME_ENABLE_SHARED_ROM_LIBRARY: 'true',
    RETROASSEMBLY_RUN_TIME_ESDE_GAMELISTS_DIRECTORY: esde.gamelists ? path.join(root, 'gamelists') : '',
    RETROASSEMBLY_RUN_TIME_ESDE_MEDIA_DIRECTORY: esde.media ? path.join(root, 'downloaded_media') : '',
    RETROASSEMBLY_RUN_TIME_MSLEUTH_FALLBACK_HOST: '',
    RETROASSEMBLY_RUN_TIME_MSLEUTH_HOST: 'https://metadata.fixture.invalid/',
    RETROASSEMBLY_RUN_TIME_OIDC_CLIENT_ID: '',
    RETROASSEMBLY_RUN_TIME_OIDC_CLIENT_SECRET: '',
    RETROASSEMBLY_RUN_TIME_OIDC_ISSUER: '',
    RETROASSEMBLY_RUN_TIME_SHARED_BIOS_DIRECTORY: bios,
    RETROASSEMBLY_RUN_TIME_SHARED_LIBRARY_ONLY: 'true',
    RETROASSEMBLY_RUN_TIME_SHARED_ROM_DIRECTORY: roms,
    RETROASSEMBLY_RUN_TIME_SHARED_ROM_METADATA_ENABLED: 'false',
    RETROASSEMBLY_RUN_TIME_SHARED_ROM_SCAN_INTERVAL: '0',
    RETROASSEMBLY_RUN_TIME_STORAGE_DIRECTORY: storage,
    RETROASSEMBLY_RUN_TIME_STORAGE_HOST: '',
    RETROASSEMBLY_RUN_TIME_SUPABASE_ANON_KEY: '',
    RETROASSEMBLY_RUN_TIME_SUPABASE_URL: '',
    RETROASSEMBLY_RUN_TIME_SUPERVISER_USER_IDS: '',
  })
  const { library } = createDrizzle()
  connections.push(library)
  migrate(library, { migrationsFolder: 'src/databases/migrations' })
  await library.insert(userTable).values([
    { createdAt: new Date(2), id: 'bob', libraryMode: libraryModeEnum.shared, username: 'Bob' },
    { createdAt: new Date(1), id: 'alice', username: 'Alice' },
  ])
  for (const user of ['alice', 'bob']) {
    await library.insert(sessionTable).values({
      expiresAt: new Date(Date.now() + 3_600_000),
      token: `fixture-${user}`,
      userId: user,
    })
  }
  const configuration = await getMountedConfiguration()
  assert.ok(configuration)
  const mounted = createMountedLibrary(library, configuration)
  setMountedLibrary(mounted)
  await mounted.scan()
  const app = createFixtureApp(library)

  async function request(url: string, init?: RequestInit, user = 'alice') {
    const headers = new Headers(init?.headers)
    if (user) {
      headers.set('Authorization', `Bearer fixture-${user}`)
      if (url.includes('/in-game-save?') && !headers.has(inGameSaveAccountHeader)) {
        headers.set(inGameSaveAccountHeader, user)
      }
    }
    return await app.request(`/api/v1${url}`, { ...init, headers })
  }

  async function list(user = 'alice') {
    const response = await request('/roms', undefined, user)
    assert.equal(response.status, 200)
    return romListResponse.parse(await response.json())
  }

  async function setCore(romId: string, core: string | null, user = 'alice') {
    return await request(
      `/preference/roms/${romId}/core`,
      { body: JSON.stringify({ core }), headers: { 'Content-Type': 'application/json' }, method: 'PUT' },
      user,
    )
  }

  async function playback(romId: string, user = 'alice') {
    const response = await expectStatus(request(`/fixture/playback/${romId}`, undefined, user), 200)
    return z
      .object({
        core: z.string(),
        gameCorePreference: z.object({ override: z.string().nullable(), platformCore: z.string() }).nullable(),
        state: z.object({ core: z.string(), id: z.string(), playlist: playlistBinding.nullable() }).optional(),
      })
      .parse(await response.json())
  }

  return { bios, configuration, data, library, list, mounted, playback, request, roms, root, setCore, storage }
}

const mountedStatusResponse = z.object({
  automaticMetadataEnabled: z.boolean(),
  indexed: z.number(),
  metadata: z.object({
    errors: z.number(),
    operation: z.enum(['metadata', 'artwork']).optional(),
    processed: z.number(),
    running: z.boolean(),
    total: z.number(),
  }),
  networkAllowed: z.boolean(),
  platforms: z.array(z.object({ indexed: z.number(), platform: z.string(), unsupported: z.number() })),
  settings: z.object({ automaticMetadata: z.boolean(), scanIntervalSeconds: z.number() }),
  unsupported: z.number(),
})

function inGameSaveUrl(
  rom: { id: string; mountedSource?: { revision: string } | null },
  bytes: Uint8Array,
  core = 'fceumm',
) {
  const digest = createHash('sha256').update(bytes).digest('hex')
  const query = new URLSearchParams({ core, romDigest: digest })
  if (rom.mountedSource) {
    query.set('revision', rom.mountedSource.revision)
  }
  return `/roms/${rom.id}/in-game-save?${query}`
}

function putSave(data: string, version: string | null): RequestInit {
  return { body: JSON.stringify({ data, version }), headers: { 'Content-Type': 'application/json' }, method: 'PUT' }
}

async function savedJson(pending: Promise<Response>): Promise<unknown> {
  const response = await expectStatus(pending, 200)
  return await response.json()
}

const syncedVersion = z.object({ version: z.uuidv4() })

async function createSyntheticZip(files: Record<string, string | Uint8Array>) {
  const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false })
  for (const [filename, value] of Object.entries(files)) {
    const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value
    await writer.add(filename, new Uint8ArrayReader(bytes), { directory: filename.endsWith('/'), level: 0 })
  }
  return await writer.close()
}

async function getIdentifyInput(input: Parameters<typeof fetch>[0], init?: RequestInit) {
  const request = input instanceof Request ? input.clone() : new Request(input, init)
  return z
    .object({ files: z.array(z.object({ md5: z.string().optional(), name: z.string() })), platform: z.string() })
    .parse(await request.json())
}

function enableFixtureMetadata(f: Awaited<ReturnType<typeof fixture>>) {
  process.env.RETROASSEMBLY_RUN_TIME_SHARED_ROM_METADATA_ENABLED = 'true'
  f.mounted.stop()
  const mounted = createMountedLibrary(f.library, { ...f.configuration, metadataEnabled: true })
  setMountedLibrary(mounted)
  return mounted
}

async function finishMetadataJob(mounted: ReturnType<typeof createMountedLibrary>) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const status = mounted.getStatus()
    if (!status.metadata.running) {
      return status
    }
    await delay(10)
  }
  assert.fail('Mounted metadata job did not finish')
}

const displayedMetadata = z.object({
  gameDescription: z.string().nullable(),
  gameDeveloper: z.string().nullable(),
  gameGenres: z.string().nullable(),
  gameName: z.string().nullable(),
  gamePlayers: z.number().nullable(),
  gamePublisher: z.string().nullable(),
  gameReleaseDate: z.string().nullable(),
})

function gamelist(...entries: string[]) {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<gameList>${entries.join('\n')}</gameList>`
}

function game(path: string, name: string) {
  return `<game><path>${path}</path><name>${name}</name></game>`
}

await describe('optional ES-DE sources', async () => {
  await it('resolves same-name titles and covers by original folder across all mounted platforms and aliases', async (t) => {
    const systems = [...Object.keys(platformMap), 'mame', 'fbneo', 'md', 'ps1']
    const files: Record<string, string | Uint8Array> = {}
    const cover = syntheticCover()
    const media = 'emulation/storage/downloaded_media'
    for (const system of systems) {
      const platform = resolveMountedPlatform(system)
      assert.ok(platform)
      const extensions = platformMap[platform].fileExtensions
      const file = `Shelf/Signal${extensions.includes('.zip') ? '.zip' : extensions[0]}`
      files[`roms/${system}/${file}`] = system
      files[`data/esde-gamelists/${system}/gamelist.xml`] = gamelist(game(`./${file}`, `Signal for ${system}`))
      files[`${media}/${system}/covers/Shelf/Signal.png`] = Buffer.concat([cover, Buffer.from(system)])
    }
    const f = await fixture(t, files)
    const { roms } = await f.list()
    const bySystem = new Map(roms.map((rom) => [rom.mountedSource?.path.split('/')[0], rom]))
    assert.equal(roms.length, systems.length)
    for (const system of systems) {
      const rom = bySystem.get(system)
      assert.equal(rom?.gameName, `Signal for ${system}`, system)
      assert.equal(rom?.platform, resolveMountedPlatform(system), system)
      const id = rom?.mountedSource?.esde?.media?.find(({ kind }) => kind === 'covers')?.fileId
      assert.ok(id, system)
      const response = await expectStatus(f.request(`/files/${encodeURIComponent(id)}`), 200)
      assert.deepEqual(
        Buffer.from(await response.arrayBuffer()),
        files[`${media}/${system}/covers/Shelf/Signal.png`],
        system,
      )
    }
  })

  await it('uses only the conventional Emulation media child, unless an explicit directory wins', async (t) => {
    const cover = syntheticCover()
    const f = await fixture(t, {
      'downloaded_media/nes/covers/One.png': syntheticCover(2),
      'emulation/downloaded_media/nes/miximages/One.png': cover,
      'emulation/gamelists/nes/gamelist.xml': gamelist(game('One.nes', 'Ignored')),
      'emulation/roms/nes/Other.nes': 'not the configured ROM root',
      'emulation/storage/downloaded_media/nes/covers/One.png': cover,
      'emulation/storage/saves/nes/screenshots/One.png': cover,
      'roms/nes/One.nes': 'mounted ROM',
    })
    const conventional = path.join(f.root, 'emulation/storage/downloaded_media')
    assert.equal(f.configuration.esdeMedia?.directory, conventional)
    assert.equal(f.configuration.esdeGamelists, undefined)
    await assert.rejects(stat(path.join(f.data, 'esde-gamelists')), { code: 'ENOENT' })
    assert.equal(f.configuration.roms.directory, f.roms)
    assert.equal(f.configuration.bios?.directory, f.bios)
    const { roms } = await f.list()
    assert.equal(roms.length, 1)
    assert.equal(roms[0].gameName, null)
    const media = roms[0].mountedSource?.esde?.media
    assert.ok(media)
    assert.deepEqual(
      media.map((item) => item.kind),
      ['covers'],
    )
    const response = await expectStatus(f.request(`/files/${encodeURIComponent(media[0].fileId)}`), 200)
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), cover)

    const explicit = path.join(f.root, 'downloaded_media')
    process.env.RETROASSEMBLY_RUN_TIME_ESDE_MEDIA_DIRECTORY = explicit
    const configured = await getMountedConfiguration()
    assert.equal(configured?.esdeMedia?.directory, explicit)
    process.env.RETROASSEMBLY_RUN_TIME_ESDE_MEDIA_DIRECTORY = path.join(f.root, 'missing')
    await assert.rejects(getMountedConfiguration(), { code: 'ENOENT' })
    process.env.RETROASSEMBLY_RUN_TIME_ESDE_MEDIA_DIRECTORY = ''

    async function expectNoMedia() {
      const configuration = await getMountedConfiguration()
      assert.equal(configuration?.roms.directory, f.roms)
      assert.equal(configuration?.esdeMedia, undefined)
    }
    const offline = path.join(f.root, 'offline')
    await rename(conventional, offline)
    await expectNoMedia()
    await symlink(offline, conventional)
    await expectNoMedia()
    await rm(conventional)
    await rename(offline, conventional)
    process.env.RETROASSEMBLY_RUN_TIME_STORAGE_DIRECTORY = conventional
    await expectNoMedia()
  })

  await it('uses a copied app-data gamelist with the Emulation bind, without serving XML or blocking catalog and storage writes', async (t) => {
    const f = await fixture(t, {
      'data/esde-gamelists/atari7800/gamelist.xml': gamelist(game('./Signal.a78', 'Copper beacon')),
      'emulation/storage/downloaded_media/atari7800/covers/Signal.png': syntheticCover(),
      'roms/atari7800/Signal.a78': 'mounted cartridge',
    })
    const root = path.join(f.data, 'esde-gamelists')
    assert.equal(f.configuration.esdeGamelists?.directory, root)
    const before = await sourceSnapshot(root)
    const {
      roms: [rom],
    } = await f.list()
    assert.equal(rom.gameName, 'Copper beacon')
    assert.equal(rom.mountedSource?.esde?.media?.[0].kind, 'covers')
    const search = romListResponse.parse(await savedJson(f.request('/roms/search?query=beacon')))
    assert.equal(search.roms[0].id, rom.id)
    const relative = 'atari7800/gamelist.xml'
    await expectStatus(f.request(`/files/${encodeURIComponent(`esde-gamelists/${relative}`)}`), 404)
    await assert.rejects(createFilesystemStorage(root).delete(relative), /overlaps/u)
    await assert.rejects(
      createFilesystemStorage(f.data).put(`esde-gamelists/${relative}`, new Blob(['changed'])),
      /overlaps/u,
    )
    const storage = createFilesystemStorage(f.storage)
    await storage.put('attachments/example', new Blob(['stored']))
    assert.equal(await readFile(path.join(f.storage, 'attachments/example'), 'utf8'), 'stored')

    const mounted = enableFixtureMetadata(f)
    await mounted.scan()
    const provider = t.mock.method(globalThis, 'fetch', () =>
      Promise.resolve(
        new Response(syntheticCatalog('atari7800'), { headers: { 'Content-Type': 'application/octet-stream' } }),
      ),
    )
    const matches = await savedJson(f.request(`/roms/${rom.id}/match?query=copper`))
    const { candidates } = z.object({ candidates: z.array(z.object({ name: z.string() })) }).parse(matches)
    assert.ok(candidates.some((entry) => entry.name.startsWith('Copper Circuit')))
    assert.equal(provider.mock.callCount(), 1)
    const entries = await readdir(f.data)
    assert.ok(!entries.some((entry) => entry.endsWith('.rdb')))
    assert.deepEqual(await sourceSnapshot(root), before)
  })

  await it('limits the data exception to the implicit non-linked gamelist child outside managed storage', async (t) => {
    const f = await fixture(t, {
      'data/esde-gamelists/nes/gamelist.xml': gamelist(game('One.nes', 'Local')),
      'gamelists/nes/gamelist.xml': gamelist(game('One.nes', 'Explicit')),
      'roms/nes/One.nes': 'mounted ROM',
    })
    const root = path.join(f.data, 'esde-gamelists')
    const explicit = path.join(f.root, 'gamelists')
    process.env.RETROASSEMBLY_RUN_TIME_ESDE_GAMELISTS_DIRECTORY = explicit
    const configured = await getMountedConfiguration()
    assert.equal(configured?.esdeGamelists?.directory, explicit)
    for (const directory of [root, f.data, f.storage]) {
      process.env.RETROASSEMBLY_RUN_TIME_ESDE_GAMELISTS_DIRECTORY = directory
      await assert.rejects(getMountedConfiguration(), /overlaps/u)
    }
    process.env.RETROASSEMBLY_RUN_TIME_ESDE_GAMELISTS_DIRECTORY = ''
    for (const directory of [root, f.data, path.join(root, 'files')]) {
      process.env.RETROASSEMBLY_RUN_TIME_STORAGE_DIRECTORY = directory
      const blocked = await getMountedConfiguration()
      assert.ok(blocked)
      assert.equal(blocked.esdeGamelists, undefined)
    }
    process.env.RETROASSEMBLY_RUN_TIME_STORAGE_DIRECTORY = f.storage
    await rename(root, path.join(f.data, 'other'))
    await symlink(explicit, root)
    const linked = await getMountedConfiguration()
    assert.ok(linked)
    assert.equal(linked.esdeGamelists, undefined)
  })

  await it('projects only seven public fields offline, filters before pagination and preserves deliberate edits', async (t) => {
    const network = t.mock.method(globalThis, 'fetch', () => assert.fail('Local scans must be offline'))
    const stem = 'Airborne Ranger (1988)(MicroProse)[cr ESI][t +3 Tristar]'
    const xml = gamelist(
      `<game id="7"><path>./${stem}.zip</path><name>Airborne Ranger</name>
      <desc>Multiline &amp; text\n<![CDATA[Second <line>]]> &#x2605;</desc><releasedate>19890101T000000</releasedate>
      <developer>MicroProse</developer><publisher>Studio</publisher><genre>Action</genre><players>1-2</players>
      <favorite>true</favorite><playcount>32</playcount><lastplayed>PRIVATE</lastplayed><rating>0.9</rating>
      <image>https://private.invalid/art.png</image><video>file:///PRIVATE</video></game>`,
      game('./not-present.zip', 'Not a game'),
    )
    const f = await fixture(
      t,
      {
        'gamelists/amiga600/gamelist.xml': xml,
        'roms/amiga600/A.adf': 'unmatched',
        [`roms/amiga600/${stem}.ADZ`]: 'converted',
      },
      { gamelists: true },
    )
    const before = await sourceSnapshot(path.join(f.root, 'gamelists'))
    const result = romListResponse.parse(await savedJson(f.request('/fixture/amiga600')))
    assert.equal(result.pagination.total, 2)
    const [rom] = result.roms
    assert.equal(rom.gameName, 'Airborne Ranger')
    assert.equal(rom.mountedSource?.metadata, 'disabled')
    assert.equal(rom.mountedSource?.esde?.media, undefined)
    const url = `/roms/${rom.id}`
    const expected = {
      gameDescription: 'Multiline & text\nSecond <line> ★',
      gameDeveloper: 'MicroProse',
      gameGenres: 'Action',
      gameName: 'Airborne Ranger',
      gamePlayers: 2,
      gamePublisher: 'Studio',
      gameReleaseDate: '1989-01-01T00:00:00.000Z',
    }
    const detail = await savedJson(f.request(url, {}, 'bob'))
    assert.deepEqual(displayedMetadata.parse(detail), expected)
    assert.doesNotMatch(JSON.stringify(detail), /PRIVATE|private\.invalid|playcount|lastplayed/u)
    assert.equal(Boolean(romResponse.parse(detail).isFavorite), false)
    assert.deepEqual(await f.library.select().from(launchRecordTable), [])
    function stored() {
      return f.library.select().from(romTable).where(eq(romTable.id, rom.id)).get()
    }
    const original = stored()
    assert.equal(original?.gameName, null)
    assert.equal(original?.gameRating, null)
    assert.equal(original?.rawGameMetadata, null)
    await f.mounted.scan()
    assert.deepEqual(stored(), original)
    assert.deepEqual(await sourceSnapshot(path.join(f.root, 'gamelists')), before)

    const body = new FormData()
    for (const [field, value] of Object.entries(expected)) {
      body.set(field, field === 'gameReleaseDate' ? '01/01/1989' : String(value))
    }
    body.set('gamePublisher', '')
    body.set('gameDeveloper', 'Hand-edited studio')
    const edited = await savedJson(f.request(url, { body, method: 'PATCH' }))
    assert.deepEqual(displayedMetadata.parse(edited), {
      ...expected,
      gameDeveloper: 'Hand-edited studio',
      gamePublisher: null,
    })
    assert.deepEqual(stored()?.mountedSource?.manualMetadataFields, ['gameDeveloper', 'gamePublisher'])
    assert.equal(stored()?.gameDescription, null)
    await writeFixture(
      f.root,
      'gamelists/amiga600/gamelist.xml',
      xml.replace('Airborne Ranger</name>', 'New Local Title</name>'),
    )
    await f.mounted.scan()
    for (const query of ['/fixture/amiga600?filter=LOCAL', '/roms/search?query=Local']) {
      const { roms } = romListResponse.parse(await savedJson(f.request(query)))
      assert.deepEqual(
        roms.map((item) => item.gameName),
        ['New Local Title'],
      )
    }
    const updated = displayedMetadata.parse(await savedJson(f.request(url)))
    assert.equal(updated.gameDeveloper, 'Hand-edited studio')
    assert.equal(updated.gamePublisher, null)
    await rm(path.join(f.root, 'gamelists/amiga600/gamelist.xml'))
    await f.mounted.scan()
    const removed = displayedMetadata.parse(await savedJson(f.request(url)))
    assert.equal(removed.gameName, null)
    assert.equal(removed.gameDescription, null)
    assert.equal(removed.gameDeveloper, 'Hand-edited studio')
    assert.equal(network.mock.callCount(), 0)
  })

  await it('keeps provider results, confirmed matches, manual cover removals and attachments separate from both mounts', async (t) => {
    const xml = gamelist(`<game><path>./One.nes</path><name>Local title</name><desc>Local notes</desc>
      <publisher>Local publisher</publisher><developer>Local studio</developer></game>`)
    const f = await fixture(
      t,
      {
        'downloaded_media/nes/covers/One.png': syntheticCover(1),
        'gamelists/nes/gamelist.xml': xml,
        'roms/nes/One.nes': 'game',
      },
      { gamelists: true, media: true },
    )
    const {
      roms: [local],
    } = await f.list()
    assert.equal(local.gameName, 'Local title')
    const id = local.mountedSource?.esde?.media?.[0].fileId
    assert.ok(id)
    const url = `/roms/${local.id}`
    const mounted = enableFixtureMetadata(f)
    await mounted.scan()
    let provider = 'Provider title'
    t.mock.method(globalThis, 'fetch', (input) => {
      if (getFetchUrl(input).origin === 'https://metadata.fixture.invalid') {
        return Promise.resolve(Response.json([{ launchbox: { developer: 'Provider studio', name: provider } }]))
      }
      return Promise.resolve(new Response(syntheticCover(2), { headers: { 'Content-Type': 'image/png' } }))
    })
    mounted.refreshMetadata()
    const status = await finishMetadataJob(mounted)
    assert.equal(status.metadata.errors, 0)
    const refreshed = await savedJson(f.request(url))
    assert.equal(displayedMetadata.parse(refreshed).gameDescription, 'Local notes')
    assert.equal(displayedMetadata.parse(refreshed).gameDeveloper, 'Provider studio')
    assert.equal(displayedMetadata.parse(refreshed).gameName, provider)
    assert.match(romResponse.parse(refreshed).gameBoxartFileIds || '', /^metadata\//u)
    const search = romListResponse.parse(await savedJson(f.request('/roms/search?query=publisher')))
    assert.equal(search.roms[0].id, local.id)
    provider = 'Explicit match'
    const identified = await savedJson(
      f.request(`${url}/identify`, {
        body: JSON.stringify({ name: provider }),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      }),
    )
    assert.equal(displayedMetadata.parse(identified).gameDescription, 'Local notes')
    const forged = new FormData()
    forged.set('gameThumbnailFileIds', id)
    await expectStatus(f.request(url, { body: forged, method: 'PATCH' }), 400)
    const upload = new FormData()
    upload.set('file', new File(['user art'], 'art.jpg'))
    await expectStatus(f.request(`${url}/thumbnail`, { body: upload, method: 'POST' }), 200)
    await expectStatus(f.request(`${url}/boxart`, { method: 'DELETE' }), 200)
    await writeFixture(f.root, 'gamelists/nes/gamelist.xml', xml.replace('Local notes', 'Updated local notes'))
    await mounted.scan()
    const row = f.library.select().from(romTable).get()
    assert.equal(row?.gameName, provider)
    assert.equal(row?.gameDescription, null)
    assert.equal(row?.rawGameMetadata?.launchbox.name, provider)
    assert.equal(row?.gameBoxartFileIds, null)
    assert.equal(row?.mountedSource?.artwork, 'manual')
    assert.equal(row?.mountedSource?.esde?.media?.[0].fileId, id)
    assert.match(row?.gameThumbnailFileIds || '', /^attachments\/alice\/[^,]+$/u)
    assert.equal(displayedMetadata.parse(await savedJson(f.request(url))).gameDescription, 'Updated local notes')

    process.env.RETROASSEMBLY_RUN_TIME_ESDE_GAMELISTS_DIRECTORY = ''
    process.env.RETROASSEMBLY_RUN_TIME_ESDE_MEDIA_DIRECTORY = ''
    const config = await getMountedConfiguration()
    assert.ok(config)
    const restarted = createMountedLibrary(f.library, config)
    setMountedLibrary(restarted)
    await restarted.scan()
    const reverted = await savedJson(f.request(url))
    assert.equal(displayedMetadata.parse(reverted).gameDescription, null)
    assert.equal(displayedMetadata.parse(reverted).gameName, provider)
    assert.equal(romResponse.parse(reverted).mountedSource?.esde, undefined)
    await expectStatus(f.request(`/files/${encodeURIComponent(id)}`), 404)
  })

  await it('streams only signed-in, indexed media from the standalone media tree with ranges, not public redirects', async (t) => {
    const base = 'Group/灯 & Sound'
    const cover = syntheticCover()
    const video = Buffer.concat([Buffer.from('000000186674797069736f6d', 'hex'), Buffer.alloc(200_000, 7)])
    const pdf = '%PDF-1.7\nSynthetic document\n%%EOF'
    const f = await fixture(
      t,
      {
        [`downloaded_media/ps1/3dboxes/${base}.JPG`]: Buffer.from('ffd8ffdb', 'hex'),
        [`downloaded_media/ps1/covers/${base}.png`]: cover,
        [`downloaded_media/ps1/manuals/${base}.pdf`]: pdf,
        [`downloaded_media/ps1/miximages/${base}.webp`]: 'RIFF....WEBP',
        [`downloaded_media/ps1/screenshots/${base}.PNG`]: cover,
        [`downloaded_media/ps1/videos/${base}.mp4`]: video,
        [`roms/ps1/${base}.CHD`]: 'disc',
      },
      { media: true },
    )
    const {
      roms: [rom],
    } = await f.list()
    const media = rom.mountedSource?.esde?.media
    assert.ok(media)
    assert.equal(rom.gameName, null)
    assert.equal(rom.gameBoxartFileIds, null)
    assert.deepEqual(
      media.map((item) => item.kind),
      ['covers', '3dboxes', 'miximages', 'screenshots', 'videos', 'manuals'],
    )
    const root = path.join(f.root, 'downloaded_media')
    const before = await sourceSnapshot(root)
    process.env.RETROASSEMBLY_RUN_TIME_STORAGE_HOST = 'https://public.fixture.invalid/'
    const urls = media.map(({ fileId }) => {
      assert.match(fileId, /^mounted\/esde\/[a-f0-9]{64}\.(?:png|jpg|webp|mp4|pdf)$/u)
      return `/files/${encodeURIComponent(fileId)}`
    })
    const coverUrl = urls[0]
    const videoUrl = urls[4]
    const pdfUrl = urls[5]
    await expectStatus(f.request(coverUrl, {}, ''), 400)
    await expectStatus(f.request(`/files/${encodeURIComponent('mounted/esde/ps1/covers/anything.png')}`), 404)
    const image = await expectStatus(f.request(coverUrl, {}, 'bob'), 200)
    assert.equal(image.headers.get('Content-Type'), 'image/png')
    assert.equal(image.headers.get('Cache-Control'), 'private, no-store')
    assert.equal(image.headers.get('Cross-Origin-Resource-Policy'), 'same-origin')
    assert.equal(image.headers.get('X-Content-Type-Options'), 'nosniff')
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), cover)
    const head = await expectStatus(f.request(videoUrl, { method: 'HEAD' }), 200)
    assert.equal(head.headers.get('Content-Type'), 'video/mp4')
    assert.equal(head.headers.get('Accept-Ranges'), 'bytes')
    assert.equal(head.headers.get('Content-Length'), String(video.length))
    assert.equal(await head.text(), '')
    const part = await expectStatus(f.request(videoUrl, { headers: { Range: 'bytes=4-70000' } }), 206)
    assert.equal(part.headers.get('Content-Range'), `bytes 4-70000/${video.length}`)
    assert.equal(part.headers.get('Content-Length'), '69997')
    assert.deepEqual(Buffer.from(await part.arrayBuffer()), video.subarray(4, 70_001))
    const tail = await expectStatus(f.request(pdfUrl, { headers: { Range: 'bytes=-5' } }), 206)
    assert.equal(tail.headers.get('Content-Type'), 'application/pdf')
    assert.equal(await tail.text(), '%%EOF')
    const end = await expectStatus(f.request(pdfUrl, { headers: { Range: 'bytes=9-' } }), 206)
    assert.equal(await end.text(), pdf.slice(9))
    const invalid = await expectStatus(f.request(pdfUrl, { headers: { Range: 'bytes=1234-' } }), 416)
    assert.equal(invalid.headers.get('Content-Range'), `bytes */${pdf.length}`)
    await f.mounted.scan()
    assert.deepEqual(await sourceSnapshot(root), before)
    assert.deepEqual(await readdir(f.storage), [])
    await writeFixture(root, `ps1/covers/${base}.png`, syntheticCover(2))
    await expectStatus(f.request(coverUrl), 409)
    await f.mounted.scan()
    await expectStatus(f.request(coverUrl), 404)
    await writeFixture(f.roms, `ps1/${base}.CHD`, 'another disc')
    await expectStatus(f.request(videoUrl), 409)
    await f.mounted.scan()
    await expectStatus(f.request(videoUrl), 404)
    const {
      roms: [revised],
    } = await f.list()
    const current = revised.mountedSource?.esde?.media?.[0].fileId
    assert.ok(current)
    await seedLegacyHiddenRom(f.library, rom.id)
    await expectStatus(f.request(`/files/${encodeURIComponent(current)}`), 404)
  })

  await it('matches exact original systems and subfolders, rejects collisions and converts only unique stems', async (t) => {
    const image = syntheticCover()
    const emulator = '<alternativeEmulator><label>Ignored emulator</label></alternativeEmulator>'
    const f = await fixture(
      t,
      {
        'downloaded_media/Amiga1200/covers/Folder/Exact.png': image,
        'downloaded_media/Amiga1200/covers/Folder/Many.jpg': Buffer.from('ffd8ffdb', 'hex'),
        'downloaded_media/Amiga1200/covers/Folder/Many.png': image,
        'downloaded_media/amiga1200/covers/Folder/Only.png': image,
        'downloaded_media/Amiga1200/covers/Only.png': image,
        'downloaded_media/Amiga1200/covers/Other/Exact.png': image,
        'downloaded_media/nes/covers/Folder/A.png': image,
        'gamelists/Amiga1200/gamelist.xml': gamelist(
          game('./Folder/Only.zip', 'Converted'),
          game('./Folder/Exact.adz', 'Exact'),
          game('./Folder/Exact.zip', 'Not unique'),
          game('./Folder/Many.adz', 'First'),
          game('./Folder/Many.adz', 'Second'),
          game('./Folder/Many.zip', 'Do not fall back'),
          game('./Folder/Two.adz', 'Two ADZ'),
          game('./Folder/Two.hdz', 'Two HDZ'),
          game('./folder/Case.zip', 'Wrong case'),
          game('./Folder/Case.txt', 'Not a ROM'),
        ).replace('<gameList>', `${emulator}\n<gameList>`),
        'gamelists/amiga1200/gamelist.xml': gamelist(game('Folder/Case.zip', 'Wrong system case')),
        'gamelists/amigacd32/gamelist.xml': gamelist(emulator, game('Disc.zip', 'CD32')),
        'gamelists/nes/gamelist.xml': gamelist(game('Folder/A.nes', 'Other alias')),
        'gamelists/psx/gamelist.xml': gamelist(game('./Disc.CHD', 'PlayStation')),
        'roms/Amiga1200/Folder/Case.zip': 'case',
        'roms/Amiga1200/Folder/Exact.adz': 'A',
        'roms/Amiga1200/Folder/Exact.hdz': 'B',
        'roms/Amiga1200/Folder/Many.adz': 'C',
        'roms/Amiga1200/Folder/Only.HDZ': 'D',
        'roms/Amiga1200/Folder/Two.zip': 'E',
        'roms/Amiga1200/Other/Exact.adz': 'other',
        'roms/amigacd32/Disc.chd': 'CD32',
        'roms/famicom/Folder/A.nes': 'Famicom',
        'roms/psx/Disc.zip': 'PSX',
      },
      { gamelists: true, media: true },
    )
    const { roms } = await f.list()
    assert.equal(roms.length, 10)
    assert.doesNotMatch(JSON.stringify(await f.library.select().from(romTable)), /Ignored emulator/u)
    assert.deepEqual(roms.flatMap((rom) => (rom.gameName ? [rom.gameName] : [])).toSorted(), [
      'CD32',
      'Converted',
      'Exact',
      'PlayStation',
    ])
    assert.equal(roms.find((rom) => rom.gameName === 'Exact')?.fileName, 'Folder/Exact.adz')
    assert.deepEqual(
      roms.filter((rom) => rom.mountedSource?.esde?.media).map((rom) => rom.fileName),
      ['Other/Exact.adz'],
    )
  })

  await it('matches real and inferred M3U folders, not grouped members, and binds media to every disk revision', async (t) => {
    const f = await fixture(
      t,
      {
        'downloaded_media/amiga/covers/Orbit.m3u.png': syntheticCover(),
        'downloaded_media/amiga/covers/Orbit.m3u/Parts/First.png': syntheticCover(),
        'downloaded_media/amiga/covers/Relay.png': syntheticCover(),
        'gamelists/amiga/gamelist.xml': gamelist(
          game('./Orbit.m3u', 'Real set'),
          game('./Orbit.m3u/Parts/First.adf', 'Do not import'),
          game('./Relay.m3u', 'Inferred set'),
          game('./Relay.m3u/Relay (Disk 2 of 2).adz', 'Also ignored'),
        ),
        'roms/amiga/Orbit.m3u/Orbit.m3u': './Parts/First.adf\nSecond.adz',
        'roms/amiga/Orbit.m3u/Parts/First.adf': 'first',
        'roms/amiga/Orbit.m3u/Second.adz': 'second',
        'roms/amiga/Relay.m3u/Relay (Disk 1 of 2).adz': 'one',
        'roms/amiga/Relay.m3u/Relay (Disk 2 of 2).adz': 'two',
      },
      { gamelists: true, media: true },
    )
    const { roms } = await f.list()
    assert.deepEqual(
      roms.map((rom) => rom.gameName),
      ['Real set', 'Inferred set'],
    )
    const allRows = f.library.select().from(romTable).all()
    const grouped = allRows.filter((row) => row.mountedSource?.groupedBy)
    assert.equal(grouped.length, 4)
    assert.ok(grouped.every((row) => !row.mountedSource?.esde))
    for (const rom of roms) {
      const source = rom.mountedSource
      const fileId = source?.esde?.media?.[0].fileId
      const disc = source?.playlist?.discs[0]
      assert.ok(fileId && disc)
      const url = `/files/${encodeURIComponent(fileId)}`
      const image = await expectStatus(f.request(url), 200)
      assert.deepEqual(Buffer.from(await image.arrayBuffer()), syntheticCover())
      await writeFixture(f.roms, disc.path, 'replacement')
      await expectStatus(f.request(url), 409)
    }
  })

  await it('drops unsafe or malformed sidecars without changing ROM visibility or trusting XML media paths', async (t) => {
    const xml = 'gamelists/nes/gamelist.xml'
    const image = 'downloaded_media/nes/covers/One.png'
    const entry = game('One.nes', 'Local')
    const f = await fixture(
      t,
      {
        [image]: syntheticCover(),
        'downloaded_media/nes/3dboxes/One.svg': '<svg/>',
        'downloaded_media/nes/manuals/One.pdf': '<html>not PDF</html>',
        'downloaded_media/nes/miximages/One.webp': 'not a webp',
        'downloaded_media/nes/screenshots/One.jpg': syntheticCover(),
        'downloaded_media/nes/videos/One.mp4': '<html>not video</html>',
        'outside.png': syntheticCover(),
        'roms/nes/One.nes': 'usable ROM',
        [xml]: gamelist(entry),
      },
      { gamelists: true, media: true },
    )
    const before = await sourceSnapshot(f.roms)
    const {
      roms: [original],
    } = await f.list()
    assert.equal(original.gameName, 'Local')
    const media = original.mountedSource?.esde?.media
    assert.equal(media?.length, 1)
    const url = `/files/${encodeURIComponent(media[0].fileId)}`
    await rm(path.join(f.root, image))
    await symlink(path.join(f.root, 'outside.png'), path.join(f.root, image))
    await expectStatus(f.request(url), 503)
    for (const value of [
      `<!DOCTYPE gameList [<!ENTITY x "Custom">]><gameList>${entry}</gameList>`,
      gamelist(game('One.nes', '&undeclared;')),
      gamelist(entry, '<game>'),
      `${gamelist(entry)}<gameList/>`,
      `${gamelist(entry)}<unexpected/>`,
      gamelist(entry, '<nested>'.repeat(17) + '</nested>'.repeat(17)),
      gamelist(
        game('../One.nes', 'unsafe'),
        game('./%2e%2e/One.nes', 'encoded'),
        game('./folder/../One.nes', 'traversal'),
        game('/One.nes', 'absolute'),
        game('https://example.invalid/One.nes', 'external'),
        '<game><path>One.nes</path><image>../outside.png</image><players>4-1</players><releasedate>19990231T000000</releasedate></game>',
      ),
    ]) {
      await writeFixture(f.root, xml, value)
      const scan = await f.mounted.scan()
      assert.equal(scan.indexed, 1)
      const {
        roms: [current],
      } = await f.list()
      assert.equal(current.id, original.id)
      assert.equal(current.mountedSource?.esde, undefined)
    }
    await expectStatus(f.request(url), 404)
    await writeFixture(f.root, xml, gamelist(entry))
    await fs.truncate(path.join(f.root, xml), 33 * 1024 * 1024)
    await f.mounted.scan()
    assert.equal(f.library.select().from(romTable).get()?.mountedSource?.esde, undefined)
    await writeFixture(f.root, xml, gamelist(entry))
    await rename(path.join(f.root, 'downloaded_media'), path.join(f.root, 'offline'))
    const scan = await f.mounted.scan()
    assert.match(scan.warnings.join(','), /ES-DE media unavailable/u)
    const {
      roms: [current],
    } = await f.list()
    assert.equal(current.gameName, 'Local')
    const response = await expectStatus(f.request(`/roms/${current.id}/content`), 200)
    assert.equal(await response.text(), 'usable ROM')
    assert.deepEqual(await sourceSnapshot(f.roms), before)
  })

  await it('rejects configured ES-DE roots inside writable data, other roots or symlinks', async (t) => {
    const f = await fixture(t, { ...defaultFiles, 'gamelists/NES/gamelist.xml': gamelist() }, { gamelists: true })
    const root = path.join(f.root, 'gamelists')
    await assert.rejects(f.mounted.assertWritableDirectory(path.join(root, 'cache')), /overlaps/u)
    process.env.RETROASSEMBLY_RUN_TIME_ESDE_MEDIA_DIRECTORY = f.data
    await assert.rejects(getMountedConfiguration(), /overlaps/u)
    for (const directory of [f.roms, f.bios, root]) {
      process.env.RETROASSEMBLY_RUN_TIME_ESDE_MEDIA_DIRECTORY = directory
      await assert.rejects(getMountedConfiguration(), /disjoint/u)
    }
    const linked = path.join(f.root, 'alias')
    await symlink(root, linked)
    process.env.RETROASSEMBLY_RUN_TIME_ESDE_MEDIA_DIRECTORY = linked
    await assert.rejects(getMountedConfiguration(), /Symbolic/u)
  })
})

await describe('mounted shared library', async () => {
  await it('stores cartridge RAM privately with atomic creation and update preconditions', async (t) => {
    const filename = 'Battery.nes'
    const bytes = createSyntheticBatteryNesRom()
    const f = await fixture(t, { [`roms/nes/${filename}`]: bytes })
    const {
      roms: [rom],
    } = await f.list()
    assert.equal(rom.fileName, filename)
    const url = inGameSaveUrl(rom, bytes)
    const blank = await expectStatus(f.request(url), 200)
    assert.equal(blank.headers.get('Cache-Control'), 'private, no-store')
    assert.deepEqual(await blank.json(), { data: null, version: null })
    const payloads = [0x12, 0x34, 0x56, 0x78].map((byte) => Buffer.alloc(inGameSaveSize, byte).toString('base64'))

    async function race(first: string, second: string, version: string | null) {
      const contenders = [first, second]
      const responses = await Promise.all(contenders.map((data) => f.request(url, putSave(data, version))))
      assert.deepEqual(
        responses.map((response) => response.status).toSorted((a, b) => a - b),
        [200, 409],
      )
      assert.ok(responses.every((response) => response.headers.get('Cache-Control') === 'private, no-store'))
      const winner = responses.findIndex((response) => response.ok)
      const accepted = syncedVersion.parse(await responses[winner].json())
      assert.notEqual(accepted.version, version)
      assert.deepEqual(await savedJson(f.request(url)), {
        data: contenders[winner],
        version: accepted.version,
      })
      return { data: contenders[winner], version: accepted.version }
    }

    const first = await race(payloads[0], payloads[1], null)
    const second = await race(payloads[2], payloads[3], first.version)
    await expectStatus(f.request(url, putSave(first.data, first.version)), 409)
    const changedAccount = putSave(first.data, null)
    const headers = new Headers(changedAccount.headers)
    headers.set(inGameSaveAccountHeader, 'alice')
    await expectStatus(f.request(url, { headers }, 'bob'), 409)
    await expectStatus(f.request(url, { ...changedAccount, headers }, 'bob'), 409)
    assert.deepEqual(await savedJson(f.request(url, undefined, 'bob')), {
      data: null,
      version: null,
    })
    await expectStatus(f.request(url, putSave(first.data, second.version), 'bob'), 409)
    await expectStatus(f.request(url, putSave(first.data, null), 'bob'), 200)
    assert.deepEqual(await savedJson(f.request(url)), second)
    assert.deepEqual(await savedJson(f.request(`/roms/${rom.id}/states`)), [])
    const unauthorized = await expectStatus(f.request(url, undefined, ''), 400)
    assert.equal(unauthorized.headers.get('Cache-Control'), 'private, no-store')
  })

  await it('rejects invalid payloads, hidden or revised mounts, and mismatched core selections', async (t) => {
    const relative = 'roms/nes/Battery.nes'
    const bytes = createSyntheticBatteryNesRom()
    const plain = createSyntheticNesRom()
    const f = await fixture(t, { [relative]: bytes, 'roms/nes/Plain.nes': plain })
    const { roms } = await f.list()
    const rom = roms.find(({ fileName }) => fileName === 'Battery.nes')
    const noBattery = roms.find(({ fileName }) => fileName === 'Plain.nes')
    assert.ok(rom && noBattery)
    const url = inGameSaveUrl(rom, bytes)
    const data = Buffer.alloc(inGameSaveSize, 0xa5).toString('base64')
    await expectStatus(f.request(inGameSaveUrl(noBattery, plain), putSave(data, null)), 422)
    await expectStatus(f.request(inGameSaveUrl(rom, bytes, 'nestopia')), 400)
    await expectStatus(f.request(inGameSaveUrl({ id: rom.id }, bytes)), 409)
    await expectStatus(f.request(`${url}&userId=bob`), 400)
    await expectStatus(f.request(url.replace(/romDigest=.*/u, 'romDigest=invalid')), 400)
    await expectStatus(f.request(url, putSave('abcd', null)), 400)
    await expectStatus(f.request(url, putSave(data, 'not-a-version')), 400)
    await expectStatus(
      f.request(url, { ...putSave(data, null), body: JSON.stringify({ data, userId: 'bob', version: null }) }),
      400,
    )
    for (const length of [undefined, '1']) {
      const headers = new Headers({ 'Content-Type': 'application/json' })
      if (length) {
        headers.set('Content-Length', length)
      }
      await expectStatus(f.request(url, { ...putSave('A'.repeat(12_000), null), headers }), 413)
    }
    assert.deepEqual(await f.library.select().from(inGameSaveTable), [])
    const { version } = syncedVersion.parse(await savedJson(f.request(url, putSave(data, null))))
    await expectStatus(f.setCore(rom.id, 'nestopia'), 200)
    await expectStatus(f.request(url), 409)
    await expectStatus(f.request(url, putSave(data, version)), 409)
    await expectStatus(f.setCore(rom.id, null), 200)
    assert.deepEqual(await savedJson(f.request(url)), { data, version })

    const changed = Buffer.from(bytes)
    changed[1000] = 0x11
    await writeFixture(f.root, relative, changed)
    await expectStatus(f.request(url), 409)
    await expectStatus(f.request(url, putSave(data, version)), 409)
    await f.mounted.scan()
    const updated = await f.list()
    const updatedRom = updated.roms.find(({ id }) => id === rom.id)
    assert.ok(updatedRom?.mountedSource && rom.mountedSource)
    assert.notEqual(updatedRom.mountedSource.revision, rom.mountedSource.revision)
    const newUrl = inGameSaveUrl(updatedRom, changed)
    assert.deepEqual(await savedJson(f.request(newUrl)), { data: null, version: null })
    await expectStatus(f.request(url), 409)
    await expectStatus(f.request(inGameSaveUrl(rom, changed), putSave(data, null)), 409)
    await expectStatus(f.request(newUrl, putSave(data, version)), 409)
    await expectStatus(f.request(newUrl, putSave(data, null)), 200)
    await seedLegacyHiddenRom(f.library, rom.id)
    await expectStatus(f.request(newUrl), 404)
    await expectStatus(f.request(newUrl, putSave(data, null)), 404)
  })

  await it('uses uploaded file contents even when the ROM ID and storage ID do not change', async (t) => {
    const bytes = createSyntheticBatteryNesRom()
    const fileId = 'roms/famicom/private.nes'
    const f = await fixture(t, { [`data/storage/${fileId}`]: bytes })
    process.env.RETROASSEMBLY_RUN_TIME_SHARED_LIBRARY_ONLY = 'false'
    process.env.RETROASSEMBLY_RUN_TIME_MSLEUTH_HOST = ''
    const romId = 'private-upload'
    await f.library.insert(romTable).values({
      fileId,
      fileName: 'Private.nes',
      id: romId,
      platform: 'famicom',
      userId: 'bob',
    })
    await f.library.update(userTable).set({ libraryMode: libraryModeEnum.isolated }).where(eq(userTable.id, 'bob'))
    const url = inGameSaveUrl({ id: romId }, bytes)
    const data = Buffer.alloc(inGameSaveSize, 0x7e).toString('base64')
    await expectStatus(f.request(url), 404)
    await expectStatus(f.request(url, putSave(data, null)), 404)
    const saved = await expectStatus(f.request(url, putSave(data, null), 'bob'), 200)
    const { version } = syncedVersion.parse(await saved.json())
    assert.deepEqual(await savedJson(f.request(url, undefined, 'bob')), { data, version })

    const altered = Buffer.from(bytes)
    altered[12_000] = 0x11
    await writeFixture(f.root, `data/storage/${fileId}`, altered)
    await expectStatus(f.request(url, undefined, 'bob'), 409)
    await expectStatus(f.request(url, putSave(data, version), 'bob'), 409)
    const currentUrl = inGameSaveUrl({ id: romId }, altered)
    assert.deepEqual(await savedJson(f.request(currentUrl, undefined, 'bob')), {
      data: null,
      version: null,
    })

    const replacement = Buffer.from(bytes)
    replacement[1000] = 0x11
    const form = new FormData()
    form.set('file', new File([replacement], 'Private.nes'))
    form.set('platform', 'famicom')
    const replacedRom = z
      .object({ fileId: z.string(), id: z.string() })
      .parse(await savedJson(f.request('/roms', { body: form, method: 'POST' }, 'bob')))
    assert.equal(replacedRom.id, romId)
    assert.notEqual(replacedRom.fileId, fileId)
    await expectStatus(f.request(currentUrl, undefined, 'bob'), 409)
    const replaced = inGameSaveUrl({ id: romId }, replacement)
    assert.deepEqual(await savedJson(f.request(replaced, undefined, 'bob')), {
      data: null,
      version: null,
    })
    await rm(path.join(f.storage, replacedRom.fileId))
    await expectStatus(f.request(replaced, undefined, 'bob'), 404)
  })

  await it('round-trips nested card URLs through the actual router without double encoding', () => {
    for (const fileName of ['Homebrew/Immutable Pulse.nes', 'Favorites/雪 & 100% #1?.NES']) {
      for (const isDemo of [false, true]) {
        const rom = { fileName, id: 'mounted-game', platform: 'nes' }
        const url = getRomUrl(rom, isDemo)
        const pattern = isDemo ? routes.demoPlatformRom : routes.libraryPlatformRom
        const [matched] = matchRoutes([{ path: pattern }], url) || []
        assert.ok(matched)
        assert.equal(matched.params.fileName, fileName)
        assert.equal(matched.params.platform, 'nes')
        const parsed = new URL(url, 'http://fixture.local')
        assert.equal(parsed.searchParams.get('rom_id'), isDemo ? null : rom.id)
        assert.equal(parsed.pathname.includes('%252F'), false)
      }
    }
  })

  await it('indexes nested ES-DE aliases without changing names, source bytes, or per-user ownership', async (t) => {
    const f = await fixture(t, {
      'roms/constructor/ignored.nes': 'not a platform alias',
      'roms/FAMICOM/Family/Hero.NES': 'nes bytes',
      'roms/fbneo/game.zip': 'synthetic archive; not a compatible ROM set claim',
      'roms/genesis/Europe/Same.gen': 'third game at an identical aliased path',
      'roms/MASTERSYSTEM/Collections/日本語 & 100%.SMS': 'sms bytes',
      'roms/md/USA/Same.GEN': 'second game',
      'roms/MEGADRIVE/Europe/Same.gen': 'first game',
      'roms/NES/gamelist.xml': '<gameList/>',
      'roms/ps3/not-a-supported-browser-game.iso': 'ignored system',
      'roms/SFC/お気に入り/Hero.sfc': 'snes bytes',
    })
    const before = await sourceSnapshot(f.roms)
    const alice = await f.list()
    const bob = await f.list('bob')
    assert.deepEqual(
      bob.roms.map((rom) => rom.id),
      alice.roms.map((rom) => rom.id),
    )
    assert.equal(alice.pagination.total, 7)
    assert.deepEqual(
      alice.roms.map((rom) => [rom.platform, rom.fileName]).toSorted(compareInventory),
      [
        ['sms', 'Collections/日本語 & 100%.SMS'],
        ['genesis', 'Europe/Same.gen'],
        ['genesis', 'USA/Same.GEN'],
        ['genesis', 'Europe/Same.gen'],
        ['nes', 'Family/Hero.NES'],
        ['snes', 'お気に入り/Hero.sfc'],
        ['arcade', 'game.zip'],
      ].toSorted(compareInventory),
    )
    const sameNames = alice.roms.filter((rom) => rom.platform === 'genesis' && rom.fileName === 'Europe/Same.gen')
    assert.equal(sameNames.length, 2)
    assert.notEqual(getRomUrl(sameNames[0]), getRomUrl(sameNames[1]))
    for (const sameName of sameNames) {
      assert.equal(new URL(getRomUrl(sameName), 'http://fixture.local').searchParams.get('rom_id'), sameName.id)
    }
    for (const rom of alice.roms) {
      assert.equal(rom.userId, null)
      assert.match(rom.fileId, /^mounted\/roms\/[a-f0-9]{64}$/u)
      assert.equal(rom.mountedSource?.metadata, 'disabled')
    }
    const sms = alice.roms.find((rom) => rom.platform === 'sms')
    assert.ok(sms)
    const searched = await f.request('/roms/search?query=%E6%97%A5%E6%9C%AC%E8%AA%9E', {}, 'bob')
    assert.equal(searched.status, 200)
    assert.ok(romListResponse.parse(await searched.json()).roms.some((rom) => rom.id === sms.id))
    const response = await f.request(`/files/${encodeURIComponent(sms.fileId)}`, {}, 'bob')
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('Content-Type'), 'application/octet-stream')
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store')
    assert.equal(await response.text(), 'sms bytes')
    const head = await f.request(`/files/${encodeURIComponent(sms.fileId)}`, { method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.equal(head.headers.get('Content-Length'), '9')
    assert.equal(await head.text(), '')
    const content = await f.request(`/roms/${sms.id}/content`)
    assert.equal(content.status, 200)
    assert.equal(await content.text(), 'sms bytes')
    assert.deepEqual(await sourceSnapshot(f.roms), before)
    assert.deepEqual(await readdir(f.storage), [])
    const users = await f.library.select().from(userTable)
    assert.equal(users.length, 2)
    const anonymous = await f.request(`/roms/${sms.id}`, {}, '')
    assert.notEqual(anonymous.status, 200)
  })

  await it('indexes Amiga disks and serves WHDLoad packages intact without selecting an archive member', async (t) => {
    const disk = 'synthetic floppy image'
    const zip = await createSyntheticZip({
      'Orbit/Data/Intro.adf': 'a disk in the installation, not the game identity',
      'Orbit/Orbit.info': 'icon',
      'Orbit/Orbit.slave': 'synthetic loader',
    })
    const f = await fixture(t, {
      'roms/amiga/Disks/Signal.AdF': disk,
      'roms/Amiga/WHDLoad/Orbit.ZIP': zip,
      'roms/Amiga500/Signal.adf': disk,
      'roms/AMIGA1200/Relay.LHA': 'synthetic archive',
      'roms/WHDLoad/Orbit.zip': zip,
    })
    const before = await sourceSnapshot(f.roms)
    const status = await f.mounted.scan()
    assert.deepEqual(status.platforms, [
      { indexed: 4, platform: 'amiga', unsupported: 0 },
      { indexed: 1, platform: 'amiga1200', unsupported: 0 },
    ])
    const rows = await f.library.select().from(romTable)
    const floppy = rows.find((rom) => rom.fileName === 'Disks/Signal.AdF')
    const installed = rows.find((rom) => rom.fileName === 'WHDLoad/Orbit.ZIP')
    const lha = rows.find((rom) => rom.fileName === 'Relay.LHA')
    assert.ok(floppy && installed && lha)
    const identification = await getMountedIdentification(floppy, f.configuration.roms)
    assert.equal(identification.md5, createHash('md5').update(disk).digest('hex'))
    for (const rom of [installed, lha]) {
      const result = await getMountedIdentification(rom, f.configuration.roms)
      assert.equal(result.mode, 'name-only')
      assert.equal(result.name, path.posix.basename(rom.fileName))
      assert.equal(result.payloadName, undefined)
      assert.equal(result.md5, undefined)
    }
    const response = await expectStatus(f.request(`/roms/${installed.id}/content`, {}, 'bob'), 200)
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), zip)
    assert.deepEqual(await sourceSnapshot(f.roms), before)
  })

  await it('keeps the five Amiga shelves distinct and recognizes additional media on mounts only', async (t) => {
    const systems = ['amiga', 'AMIGA600', 'Amiga1200', 'AmigaCD32']
    const same = 'Nested/Series/Signal.adf'
    const media = [
      'amiga/1.adz',
      'amiga/2.DMS',
      'AMIGA600/3.hdf',
      'Amiga1200/4.HDZ',
      'AmigaCD32/5.iso',
      'AmigaCD32/Nested/6.CHD',
      'CDTV/7.iso',
      'CDTV/Nested/8.chd',
    ]
    const f = await fixture(t, {
      ...Object.fromEntries(systems.map((system) => [`roms/${system}/${same}`, system])),
      ...Object.fromEntries(media.map((relative) => [`roms/${relative}`, relative])),
      'roms/amiga/Needs CAPS.ipf': 'preservation format',
      'roms/amiga/Not CD32.iso': 'outside CD32',
      'roms/Amiga600/Not CD32.chd': 'outside CD32',
      'roms/CDTV/Not optical.adf': 'floppy',
      'roms/nes/Ignore.adz': 'unrelated',
      'roms/psx/Ignore.hdf': 'unrelated',
      'roms/snes/Ignore.ipf': 'unrelated',
    })
    const before = await sourceSnapshot(f.roms)
    const { roms } = await f.list()
    assert.deepEqual(f.mounted.getStatus().platforms, [
      { indexed: 5, platform: 'amiga', unsupported: 2 },
      { indexed: 2, platform: 'amiga1200', unsupported: 0 },
      { indexed: 3, platform: 'amiga600', unsupported: 1 },
      { indexed: 3, platform: 'amigacd32', unsupported: 0 },
      { indexed: 3, platform: 'cdtv', unsupported: 1 },
    ])
    const copies = roms.filter(({ fileName }) => fileName === same)
    assert.equal(new Set(copies.map(({ id }) => id)).size, 4)
    for (const system of systems) {
      const copy = copies.find(({ mountedSource }) => mountedSource?.path === `${system}/${same}`)
      assert.ok(copy)
      assert.equal(copy.platform, system.toLowerCase())
      const content = await expectStatus(f.request(`/roms/${copy.id}/content`), 200)
      assert.equal(await content.text(), system)
    }
    const rows = f.library.select().from(romTable).all()
    for (const relative of media) {
      const row = rows.find(({ mountedSource }) => mountedSource?.path === relative)
      assert.ok(row?.mountedSource)
      assert.equal(row.mountedSource.unsupportedReason, undefined, relative)
      const identification = await getMountedIdentification(row, f.configuration.roms)
      assert.equal(identification.mode, 'name-only', relative)
      assert.equal(identification.md5, undefined)
      const content = await expectStatus(f.request(`/roms/${row.id}/content`), 200)
      assert.equal(await content.text(), relative)
    }
    const ipf = roms.find(({ fileName }) => fileName.endsWith('.ipf'))
    assert.ok(ipf)
    assert.match(ipf.mountedSource?.unsupportedReason || '', /CAPSIMG/u)
    const launch = new FormData()
    launch.set('core', 'puae')
    launch.set('rom', ipf.id)
    await expectStatus(f.request('/launch_records', { body: launch, method: 'POST' }), 422)
    process.env.RETROASSEMBLY_RUN_TIME_SHARED_LIBRARY_ONLY = 'false'
    for (const platform of ['amiga600', 'amiga1200', 'amigacd32', 'cdtv']) {
      const form = new FormData()
      form.set('platform', platform)
      form.set('file', new File(['upload'], platform === 'cdtv' ? 'Signal.iso' : 'Signal.adf'))
      await expectStatus(f.request('/roms', { body: form, method: 'POST' }), 400)
      await expectStatus(f.request('/preference/bioses', { body: form, method: 'POST' }), 400)
    }
    for (const extension of ['.adz', '.dms', '.hdf', '.hdz', '.iso', '.chd', '.ipf']) {
      const form = new FormData()
      form.set('file', new File(['upload'], `Signal${extension}`))
      form.set('platform', 'amiga')
      const response = await expectStatus(f.request('/roms', { body: form, method: 'POST' }), 400)
      assert.deepEqual(await response.json(), {
        message: `File extension ${extension} is not supported for platform amiga`,
      })
    }
    assert.deepEqual(await sourceSnapshot(f.roms), before)
  })

  await it('moves unchanged combined Amiga rows in place, including hidden games and per-user history', async (t) => {
    const f = await fixture(t, {
      'roms/amiga/Amiga Hardfiles/Beacon.hdz': 'classic',
      'roms/amiga600/Hidden.adz': 'hidden',
      'roms/amiga1200/Amiga Hardfiles/Beacon.hdz': 'aga',
      'roms/amigacd32/Signal.iso': 'disc',
      'roms/cdtv/Signal.iso': 'multimedia',
    })
    const rows = f.library.select().from(romTable).all()
    const drive = rows.find((rom) => rom.platform === 'amiga1200')
    const hidden = rows.find((rom) => rom.platform === 'amiga600')
    assert.ok(drive && hidden)
    await f.library.update(romTable).set({ platform: 'amiga' }).where(eq(romTable.platform, 'amiga1200'))
    await f.library
      .update(romTable)
      .set({ platform: 'amiga', status: statusEnum.deleted })
      .where(eq(romTable.id, hidden.id))
    await f.library.insert(userPreferenceTable).values([
      { ui: { platforms: ['amiga', 'nes'] }, userId: 'alice' },
      { ui: { platforms: ['nes'] }, userId: 'bob' },
    ])
    await f.library.insert(favoriteTable).values({ romId: drive.id, userId: 'alice' })
    await f.library
      .insert(launchRecordTable)
      .values({ core: 'puae', platform: 'amiga', romId: drive.id, userId: 'alice' })
    await expectStatus(f.request('/states', playlistSaveForm(drive.id, 'manual', { core: 'puae' })), 200)
    const playback = await f.playback(drive.id)
    assert.ok(playback.state)
    await f.mounted.scan()
    const preferences = z.object({ ui: z.object({ platforms: z.array(z.string()) }) })
    const alice = preferences.parse(await savedJson(f.request('/preference')))
    assert.deepEqual(alice.ui.platforms.toSorted(), ['amiga', 'amiga1200', 'amigacd32', 'cdtv', 'nes'])
    const bob = preferences.parse(await savedJson(f.request('/preference', {}, 'bob')))
    assert.deepEqual(bob.ui.platforms, ['nes'])
    assert.deepEqual(await f.playback(drive.id), playback)
    const otherProfile = await f.playback(drive.id, 'bob')
    assert.equal(otherProfile.state, undefined)
    const history = z.object({
      roms: z.array(z.object({ id: z.string(), isFavorite: z.boolean(), platform: z.string() })),
    })
    assert.deepEqual(history.parse(await savedJson(f.request('/launch_records'))).roms, [
      { id: drive.id, isFavorite: true, platform: 'amiga1200' },
    ])
    const after = f.library.select().from(romTable).all()
    assert.equal(after.length, rows.length)
    for (const original of rows) {
      const current = after.find((row) => row.id === original.id)
      assert.equal(current?.platform, original.platform)
      assert.equal(current?.fileId, original.fileId)
      assert.deepEqual(current?.mountedSource, original.mountedSource)
      assert.equal(current?.status, original.id === hidden.id ? statusEnum.deleted : statusEnum.normal)
    }
    await expectStatus(
      f.request('/preference', {
        body: JSON.stringify({ ui: { platforms: ['amiga'] } }),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      }),
      200,
    )
    await f.mounted.scan()
    assert.deepEqual(preferences.parse(await savedJson(f.request('/preference'))).ui.platforms, ['amiga'])
    assert.deepEqual(history.parse(await savedJson(f.request('/launch_records'))).roms, [])
  })

  await it('separates CD32 catalog candidates and cover retries from the Amiga computer catalog', async (t) => {
    const f = await fixture(t, {
      'roms/amiga/Private/Signal.adf': 'Amiga computer',
      'roms/AMIGACD32/Private/Signal.iso': 'CD32 disc',
    })
    enableFixtureMetadata(f)
    const rows = f.library.select().from(romTable).all()
    const cd = rows.find(({ fileName }) => fileName.endsWith('.iso'))
    const computer = rows.find(({ fileName }) => fileName.endsWith('.adf'))
    assert.ok(cd && computer)
    const requests: string[] = []
    t.mock.method(globalThis, 'fetch', (input: Parameters<typeof fetch>[0]) => {
      const url = getFetchUrl(input)
      requests.push(decodeURIComponent(url.href))
      if (url.origin === 'https://raw.githubusercontent.com') {
        return Promise.resolve(
          new Response(syntheticCatalog('nes'), { headers: { 'Content-Type': 'application/octet-stream' } }),
        )
      }
      if (url.origin === 'https://cdn.jsdelivr.net') {
        return Promise.resolve(new Response(syntheticCover(), { headers: { 'Content-Type': 'image/png' } }))
      }
      return Promise.resolve(new Response(null, { status: 404 }))
    })
    const enriched = await enrichMountedRom(f.library, cd, { root: f.configuration.roms })
    const database =
      'https://raw.githubusercontent.com/libretro/libretro-database/90601bff67dba7057381292f17e08ed2cecbd6dc/rdb/'
    assert.equal(enriched.mountedSource?.identification?.mode, 'name-only')
    assert.equal(enriched.mountedSource?.metadataOutcome, 'no-match')
    assert.equal(enriched.gameName, null)
    assert.deepEqual(requests, [`${database}Commodore - CD32.rdb`])
    const search = z.object({
      candidates: z.array(z.object({ id: z.string(), name: z.string() })),
      snapshot: z.string(),
    })
    async function lookup(id: string) {
      return search.parse(await savedJson(f.request(`/roms/${id}/match?query=lantern`)))
    }
    const computerMatch = await lookup(computer.id)
    const cdMatch = await lookup(cd.id)
    const matchUrl = `/roms/${cd.id}/match`
    const choice = cdMatch.candidates[0]
    assert.equal(choice.name, computerMatch.candidates[0].name)
    assert.notEqual(choice.id, computerMatch.candidates[0].id)
    function apply(candidateId: string) {
      return f.request(matchUrl, {
        body: JSON.stringify({ candidateId, snapshot: cdMatch.snapshot }),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      })
    }
    await expectStatus(apply(computerMatch.candidates[0].id), 409)
    assert.deepEqual(await savedJson(apply(choice.id)), { artwork: 'ready' })
    assert.deepEqual(await savedJson(f.request(`/roms/${cd.id}/retry-artwork`, { method: 'POST' })), {
      artwork: 'ready',
    })
    const covers = [
      `https://thumbnails.libretro.com/Commodore - CD32/Named_Boxarts/${choice.name}.png`,
      `https://cdn.jsdelivr.net/gh/libretro-thumbnails/Commodore_-_CD32@f74ad0dc36be5883f60573fad3bd6254dc1241df/Named_Boxarts/${choice.name}.png`,
    ]
    assert.deepEqual(requests, [
      `${database}Commodore - CD32.rdb`,
      `${database}Commodore - Amiga.rdb`,
      ...covers,
      ...covers,
    ])
    const matched = f.library.select().from(romTable).where(eq(romTable.id, cd.id)).get()
    assert.equal(matched?.mountedSource?.catalogMatch?.id, choice.id)
    assert.equal(matched?.platform, 'amigacd32')
  })

  await it('upgrades recent Amiga errors and old CD32 misses once without touching manual or other-system rows', async (t) => {
    const f = await fixture(t, {
      'roms/amiga/Custom/Circuit Lantern.zip': 'custom art',
      'roms/amiga/Manual/Circuit Lantern.adf': 'edited title',
      'roms/amiga/Missing/Circuit Lantern.hdf': 'negative artwork cache',
      'roms/amiga/Removed/Circuit Lantern.lha': 'removed art',
      'roms/amiga/Unknown.hdz': 'unmatched hardfile',
      'roms/Amiga600/Private/Circuit Lantern.adz': 'floppy',
      'roms/AmigaCD32/Private/Circuit Lantern II.chd': 'disc',
      'roms/psx/Circuit Lantern II.chd': 'not a CD32 disc',
    })
    const before = await sourceSnapshot(f.roms)
    const mounted = enableFixtureMetadata(f)
    const initial = f.library.select().from(romTable).all()
    for (const rom of initial) {
      assert.ok(rom.mountedSource)
      const failed = rom.fileName.endsWith('.adz')
      const mountedSource: MountedSource = {
        ...rom.mountedSource,
        artwork: rom.fileName.startsWith('Removed/') ? 'manual' : 'pending',
        metadata: failed ? 'error' : 'ready',
        metadataAttemptedAt: Date.now(),
        metadataError: failed ? 'No provider match was found' : undefined,
        metadataOutcome: 'no-match',
      }
      let gameName: string | null = null
      if (rom.fileName.startsWith('Manual/')) {
        mountedSource.metadata = 'manual'
        gameName = 'My title'
      } else if (rom.fileName.startsWith('Missing/')) {
        mountedSource.artwork = 'missing'
        mountedSource.metadataOutcome = 'matched'
        gameName = 'Circuit Lantern'
      }
      await f.library
        .update(romTable)
        .set({
          gameBoxartFileIds: rom.fileName.startsWith('Custom/') ? 'attachments/alice/keep.png' : null,
          gameName,
          mountedSource,
        })
        .where(eq(romTable.id, rom.id))
    }
    const requests: string[] = []
    t.mock.method(globalThis, 'fetch', (input: Parameters<typeof fetch>[0]) => {
      const url = getFetchUrl(input)
      if (url.origin === 'https://raw.githubusercontent.com') {
        return Promise.resolve(
          new Response(syntheticCatalog('nes'), { headers: { 'Content-Type': 'application/octet-stream' } }),
        )
      }
      requests.push(decodeURIComponent(url.href))
      return Promise.resolve(new Response(syntheticCover(), { headers: { 'Content-Type': 'image/png' } }))
    })
    mounted.updateSettings({ automaticMetadata: true })
    await mounted.enrichPending()
    const upgraded = f.library.select().from(romTable).all()
    function row(prefix: string) {
      const found = upgraded.find(({ mountedSource }) => mountedSource?.path.startsWith(prefix))
      assert.ok(found)
      return found
    }
    assert.equal(row('AmigaCD32/').gameName, 'Circuit Lantern II')
    assert.equal(row('Amiga600/').gameName, 'Circuit Lantern')
    assert.equal(row('Amiga600/').mountedSource?.metadataError, undefined)
    assert.equal(row('amiga/Unknown').mountedSource?.metadataOutcome, 'no-match')
    assert.equal(row('amiga/Manual').gameName, 'My title')
    assert.equal(row('amiga/Manual').mountedSource?.identification, undefined)
    assert.equal(row('amiga/Custom').gameBoxartFileIds, 'attachments/alice/keep.png')
    assert.equal(row('amiga/Removed').gameBoxartFileIds, null)
    assert.equal(row('amiga/Removed').mountedSource?.artwork, 'manual')
    assert.equal(row('amiga/Missing').mountedSource?.artwork, 'ready')
    assert.equal(row('psx/').mountedSource?.identification, undefined)
    assert.deepEqual(requests.toSorted(), [
      'https://thumbnails.libretro.com/Commodore - Amiga/Named_Boxarts/Circuit Lantern.png',
      'https://thumbnails.libretro.com/Commodore - Amiga/Named_Boxarts/Circuit Lantern.png',
      'https://thumbnails.libretro.com/Commodore - CD32/Named_Boxarts/Circuit Lantern II (Europe) (Rev 1).png',
    ])
    await mounted.scan()
    await mounted.enrichPending()
    assert.equal(mounted.getStatus().metadata.total, 0)
    assert.deepEqual(f.library.select().from(romTable).all(), upgraded)
    assert.deepEqual(await sourceSnapshot(f.roms), before)
  })

  await it('reconciles idempotently, invalidates same-path replacements, and preserves rows after incomplete scans', async (t) => {
    const f = await fixture(t)
    const [original] = await f.library.select().from(romTable)
    assert.ok(original.mountedSource)
    await Promise.all([f.mounted.scan(), f.mounted.scan()])
    const [unchanged] = await f.library.select().from(romTable)
    assert.equal(unchanged.id, original.id)
    assert.equal(unchanged.updatedAt.getTime(), original.updatedAt.getTime())
    await f.library
      .update(romTable)
      .set({ gameName: 'Old automatic match', mountedSource: { ...original.mountedSource, metadata: 'ready' } })
      .where(eq(romTable.id, original.id))
    await writeFixture(f.roms, original.mountedSource.path, 'replacement bytes with a different size')
    await expectStatus(f.request(`/files/${encodeURIComponent(original.fileId)}`), 409)
    await f.mounted.scan()
    const [replaced] = await f.library.select().from(romTable)
    assert.equal(replaced.id, original.id)
    assert.equal(replaced.fileId, original.fileId)
    assert.notEqual(replaced.mountedSource?.revision, original.mountedSource.revision)
    assert.equal(replaced.gameName, null)
    const unavailableRoot = path.join(f.root, 'temporarily-unmounted-roms')
    await rename(f.roms, unavailableRoot)
    await mkdir(f.roms)
    await assert.rejects(f.mounted.scan(), /unavailable or changed/u)
    const preserved = await f.list()
    assert.equal(preserved.pagination.total, 1)
    assert.match(f.mounted.getStatus().error || '', /unavailable or changed/u)
    await rm(f.roms, { recursive: true })
    await rename(unavailableRoot, f.roms)
    await rm(path.join(f.roms, original.mountedSource.path))
    await f.mounted.scan()
    const removed = await f.list()
    assert.equal(removed.pagination.total, 0)
    const [missing] = await f.library.select().from(romTable)
    assert.equal(missing.id, original.id)
    assert.equal(missing.status, 1)
    assert.equal(missing.mountedSource?.available, false)
    const deletion = await expectStatus(f.request(`/roms/${original.id}`, { method: 'DELETE' }), 404)
    assert.deepEqual(await deletion.json(), { message: 'ROM not found' })
  })

  await it('keeps favorites, launch history, state content, and deletion private for shared games', async (t) => {
    const f = await fixture(t)
    const {
      roms: [rom],
    } = await f.list()
    const favorite = await f.request('/favorites', {
      body: JSON.stringify({ romId: rom.id }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    })
    assert.equal(favorite.status, 200)
    const aliceFavorites = await f.list()
    const bobFavorites = await f.list('bob')
    assert.equal(Boolean(aliceFavorites.roms[0].isFavorite), true)
    assert.equal(Boolean(bobFavorites.roms[0].isFavorite), false)
    const launchForm = new FormData()
    launchForm.set('rom', rom.id)
    launchForm.set('core', 'fceumm')
    await expectStatus(f.request('/launch_records', { body: launchForm, method: 'POST' }), 200)
    const aliceHistory = await f.request('/launch_records')
    const bobHistory = await f.request('/launch_records', {}, 'bob')
    assert.equal(z.object({ roms: z.array(z.unknown()) }).parse(await aliceHistory.json()).roms.length, 1)
    assert.equal(z.object({ roms: z.array(z.unknown()) }).parse(await bobHistory.json()).roms.length, 0)
    const form = new FormData()
    form.set('core', 'fceumm')
    form.set('rom', rom.id)
    form.set('state', new Blob(['private state']))
    form.set('thumbnail', new Blob(['private thumbnail']))
    form.set('type', 'manual')
    const stateResponse = await f.request('/states', { body: form, method: 'POST' })
    assert.equal(stateResponse.status, 200, await stateResponse.clone().text())
    const state = z
      .object({ fileId: z.string(), id: z.string(), thumbnailFileId: z.string() })
      .parse(await stateResponse.json())
    process.env.RETROASSEMBLY_RUN_TIME_STORAGE_HOST = 'https://storage.fixture.invalid/'
    for (const id of [state.fileId, state.thumbnailFileId]) {
      const owner = await f.request(`/files/${encodeURIComponent(id)}`)
      assert.equal(owner.status, 200)
      await owner.body?.cancel()
      await expectStatus(f.request(`/files/${encodeURIComponent(id)}`, {}, 'bob'), 404)
    }
    const otherStates = await f.request(`/roms/${rom.id}/states`, {}, 'bob')
    assert.deepEqual(await otherStates.json(), [])
    await expectStatus(f.request(`/states/${state.id}`, { method: 'DELETE' }, 'bob'), 200)
    const [persisted] = await f.library.select().from(stateTable)
    assert.equal(persisted.status, 1)
    assert.equal(await readFile(path.join(f.storage, state.fileId), 'utf8'), 'private state')
    const [favoriteRecord] = await f.library.select().from(favoriteTable)
    const [launchRecord] = await f.library.select().from(launchRecordTable)
    assert.equal(favoriteRecord.userId, 'alice')
    assert.equal(launchRecord.userId, 'alice')
  })

  await it('keeps ROM core choices private, preserves other-core states, and restores inheritance', async (t) => {
    const f = await fixture(t, {
      'roms/famicom/Pulse.nes': 'alternate source',
      'roms/nes/Pulse.nes': 'original source',
    })
    const before = await sourceSnapshot(f.roms)
    const { roms } = await f.list()
    const game = roms.find((rom) => rom.mountedSource?.path === 'nes/Pulse.nes')
    const sibling = roms.find((rom) => rom.mountedSource?.path === 'famicom/Pulse.nes')
    assert.ok(game && sibling)
    assert.equal(game.fileName, sibling.fileName)
    for (const [index, core] of ['fceumm', 'nestopia'].entries()) {
      await f.library.insert(stateTable).values({
        core,
        createdAt: new Date(index),
        fileId: `${core}.state`,
        id: `${core}-state`,
        platform: 'nes',
        romId: game.id,
        thumbnailFileId: `${core}.png`,
        type: 'manual',
        userId: 'alice',
      })
    }

    const defaultPlayback = await f.playback(game.id)
    assert.equal(defaultPlayback.core, 'fceumm')
    assert.deepEqual(defaultPlayback.state, { core: 'fceumm', id: 'fceumm-state', playlist: null })
    const [alice, bob] = await Promise.all([
      expectStatus(f.setCore(game.id, 'nestopia'), 200),
      expectStatus(f.setCore(game.id, 'quicknes', 'bob'), 200),
    ])
    assert.deepEqual(await alice.json(), { core: 'nestopia' })
    assert.deepEqual(await bob.json(), { core: 'quicknes' })
    assert.deepEqual(await f.playback(game.id), {
      core: 'nestopia',
      gameCorePreference: { override: 'nestopia', platformCore: 'fceumm' },
      state: { core: 'nestopia', id: 'nestopia-state', playlist: null },
    })
    const otherPlayback = await f.playback(game.id, 'bob')
    assert.equal(otherPlayback.core, 'quicknes')
    assert.equal(otherPlayback.state, undefined)
    const siblingPlayback = await f.playback(sibling.id)
    assert.equal(siblingPlayback.core, 'fceumm')

    const reset = await expectStatus(f.setCore(game.id, null), 200)
    assert.deepEqual(await reset.json(), { core: null })
    assert.deepEqual(await f.playback(game.id), defaultPlayback)
    await expectStatus(
      f.request('/preference', {
        body: JSON.stringify({ emulator: { platform: { nes: { core: 'quicknes' } } } }),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      }),
      200,
    )
    const inheritedPlayback = await f.playback(game.id)
    assert.deepEqual(inheritedPlayback.gameCorePreference, { override: null, platformCore: 'quicknes' })
    await expectStatus(f.setCore(game.id, 'nestopia'), 200)
    const reselectedPlayback = await f.playback(game.id)
    assert.equal(reselectedPlayback.state?.id, 'nestopia-state')
    await f.library
      .update(romCorePreferenceTable)
      .set({ core: 'mgba' })
      .where(eq(romCorePreferenceTable.userId, 'alice'))
    const stale = await f.playback(game.id)
    assert.equal(stale.core, 'quicknes')
    assert.equal(stale.gameCorePreference?.override, null)
    assert.equal(stale.state, undefined)
    const bobPlayback = await f.playback(game.id, 'bob')
    assert.equal(bobPlayback.gameCorePreference?.override, 'quicknes')
    const states = await expectStatus(f.request(`/roms/${game.id}/states`), 200)
    assert.deepEqual(z.array(z.object({ id: z.string() })).parse(await states.json()), [
      { id: 'nestopia-state' },
      { id: 'fceumm-state' },
    ])
    assert.deepEqual(await sourceSnapshot(f.roms), before)
  })

  await it('rejects choices for hidden, unavailable, single-core and unsupported mounted games', async (t) => {
    const f = await fixture(t, {
      'roms/nes/Hidden.nes': 'hidden',
      'roms/nes/Missing.nes': 'removed',
      'roms/nes/Playable.nes': 'playable',
      'roms/nes/Unsupported.iso': 'unsupported format on a multi-core platform',
      'roms/psx/Single.chd': 'single core',
    })
    const { roms } = await f.list()
    const hidden = roms.find((rom) => rom.fileName === 'Hidden.nes')
    const missing = roms.find((rom) => rom.fileName === 'Missing.nes')
    const playable = roms.find((rom) => rom.fileName === 'Playable.nes')
    const unsupported = roms.find((rom) => rom.fileName === 'Unsupported.iso')
    const single = roms.find((rom) => rom.fileName === 'Single.chd')
    assert.ok(hidden && missing && playable && unsupported && single)
    await expectStatus(f.setCore(playable.id, '__proto__'), 400)
    await expectStatus(f.setCore(playable.id, 'mgba'), 422)
    const anonymous = await f.setCore(playable.id, 'nestopia', '')
    assert.equal(anonymous.ok, false)
    await expectStatus(f.setCore(unsupported.id, 'nestopia'), 422)
    await expectStatus(f.setCore(single.id, 'pcsx_rearmed'), 422)
    const unsupportedPlayback = await f.playback(unsupported.id)
    const singlePlayback = await f.playback(single.id)
    assert.equal(unsupportedPlayback.gameCorePreference, null)
    assert.equal(singlePlayback.gameCorePreference, null)

    await seedLegacyHiddenRom(f.library, hidden.id)
    await rm(path.join(f.roms, 'nes/Missing.nes'))
    await f.mounted.scan()
    await expectStatus(f.setCore(hidden.id, 'nestopia'), 404)
    await expectStatus(f.setCore(missing.id, 'nestopia'), 404)
    assert.deepEqual(await f.library.select().from(romCorePreferenceTable), [])
  })

  await it('edits shared metadata and art without writing source files', async (t) => {
    const f = await fixture(t)
    const {
      roms: [rom],
    } = await f.list()
    const before = await sourceSnapshot(f.roms)
    const patch = new FormData()
    patch.set('gameName', 'My corrected title')
    patch.set('gameDescription', 'App-owned correction')
    const edited = await f.request(`/roms/${rom.id}`, { body: patch, method: 'PATCH' }, 'bob')
    assert.equal(edited.status, 200)
    const editedList = await f.list()
    assert.equal(editedList.roms[0].gameName, 'My corrected title')
    const art = new FormData()
    art.set('file', new File(['app-owned artwork'], 'cover.png', { type: 'image/png' }))
    const artResponse = await f.request(`/roms/${rom.id}/boxart`, { body: art, method: 'POST' }, 'bob')
    assert.equal(artResponse.status, 200)
    const artId = z.string().parse(await artResponse.json())
    assert.match(artId, /^attachments\/bob\//u)
    assert.equal(await readFile(path.join(f.storage, artId), 'utf8'), 'app-owned artwork')
    const sharedArt = await f.request(`/files/${encodeURIComponent(artId)}`)
    assert.equal(sharedArt.status, 200)
    assert.equal(await sharedArt.text(), 'app-owned artwork')
    const [customArt] = await f.library.select().from(romTable).where(eq(romTable.id, rom.id))
    assert.equal(customArt.mountedSource?.artwork, 'manual')
    assert.equal(customArt.mountedSource?.artworkError, undefined)
    await expectStatus(f.request(`/roms/${rom.id}/boxart`, { method: 'DELETE' }, 'bob'), 200)
    const [removedArt] = await f.library.select().from(romTable).where(eq(romTable.id, rom.id))
    assert.equal(removedArt.gameBoxartFileIds, null)
    assert.equal(removedArt.mountedSource?.artwork, 'manual')
    const privateFileId = 'roms/nes/private-upload.nes'
    await writeFixture(f.storage, privateFileId, 'private uploaded ROM')
    await f.library.insert(romTable).values({
      fileId: privateFileId,
      fileName: 'Private upload.nes',
      platform: 'nes',
      userId: 'alice',
    })
    const attemptedReference = new FormData()
    attemptedReference.set('gameBoxartFileIds', privateFileId)
    await expectStatus(f.request(`/roms/${rom.id}`, { body: attemptedReference, method: 'PATCH' }, 'bob'), 200)
    await expectStatus(f.request(`/files/${encodeURIComponent(privateFileId)}`, {}, 'bob'), 404)
    await f.mounted.scan()
    const rescanned = await f.list()
    assert.equal(rescanned.roms[0].gameName, 'My corrected title')
    assert.deepEqual(await sourceSnapshot(f.roms), before)
  })

  await it('rejects mounted ROM deletion for all users without mutating a mixed batch or its history', async (t) => {
    const f = await fixture(t)
    process.env.RETROASSEMBLY_RUN_TIME_SHARED_LIBRARY_ONLY = 'false'
    t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json([])))
    const {
      roms: [mounted],
    } = await f.list()
    const beforeSource = await sourceSnapshot(f.roms)
    const patch = new FormData()
    patch.set('gameName', 'Manually named mounted game')
    await expectStatus(f.request(`/roms/${mounted.id}`, { body: patch, method: 'PATCH' }), 200)
    const form = new FormData()
    const uploadBytes = createSyntheticNesRom()
    form.set('file', new File([Buffer.from(uploadBytes)], 'Owned upload.nes'))
    form.set('platform', 'nes')
    const upload = await expectStatus(f.request('/roms', { body: form, method: 'POST' }), 200)
    const uploaded = z.object({ fileId: z.string(), id: z.string() }).parse(await upload.json())
    for (const user of ['alice', 'bob']) {
      for (const id of [uploaded.id, mounted.id]) {
        const launch = new FormData()
        launch.set('core', 'fceumm')
        launch.set('rom', id)
        await expectStatus(f.request('/launch_records', { body: launch, method: 'POST' }, user), 200)
      }
    }
    const beforeRoms = await f.library.select().from(romTable)
    const beforeHistory = await f.library.select().from(launchRecordTable)
    const deletion = { method: 'DELETE' }
    const mountedPath = `/roms/${mounted.id}`
    const mountIsReadOnly = { message: 'Mounted ROMs are read-only and cannot be deleted.' }
    for (const user of ['alice', 'bob']) {
      for (const endpoint of [mountedPath, `/roms?ids=${mounted.id}`]) {
        const response = await expectStatus(f.request(endpoint, deletion, user), 403)
        assert.deepEqual(await response.json(), mountIsReadOnly)
      }
    }
    const mixed = await expectStatus(f.request(`/roms?ids=${uploaded.id},${mounted.id}`, deletion), 403)
    assert.deepEqual(await mixed.json(), mountIsReadOnly)
    const sharedUpload = await expectStatus(f.request(`/roms/${uploaded.id}`, deletion, 'bob'), 403)
    assert.deepEqual(await sharedUpload.json(), {
      message: 'You are using a shared library and cannot modify its contents.',
    })
    assert.deepEqual(await f.library.select().from(romTable), beforeRoms)
    assert.deepEqual(await f.library.select().from(launchRecordTable), beforeHistory)
    const uploadPath = path.join(f.storage, uploaded.fileId)
    assert.deepEqual(await readFile(uploadPath), Buffer.from(uploadBytes))

    await expectStatus(f.request(`${mountedPath}/launch_records`, deletion, 'bob'), 200)
    await expectStatus(f.request(`/roms?ids=${uploaded.id}`, deletion), 200)
    await expectStatus(f.request(`/roms/${uploaded.id}`), 404)
    await assert.rejects(readFile(uploadPath), { code: 'ENOENT' })
    for (const user of ['alice', 'bob']) {
      const { roms } = await f.list(user)
      assert.deepEqual(
        roms.map(({ gameName, id }) => ({ gameName, id })),
        [{ gameName: 'Manually named mounted game', id: mounted.id }],
      )
    }
    const activeHistory = await f.library
      .select()
      .from(launchRecordTable)
      .where(eq(launchRecordTable.status, statusEnum.normal))
    assert.deepEqual(activeHistory.map(({ romId, userId }) => `${userId}:${romId}`).toSorted(), [
      `alice:${mounted.id}`,
      `bob:${uploaded.id}`,
    ])
    assert.deepEqual(await sourceSnapshot(f.roms), beforeSource)
  })

  await it('does not update a ROM or its history if a mounted source is set after delete validation', async (t) => {
    const fileId = 'roms/nes/owned.nes'
    const f = await fixture(t, { ...defaultFiles, [`data/storage/${fileId}`]: 'synthetic upload' })
    process.env.RETROASSEMBLY_RUN_TIME_SHARED_LIBRARY_ONLY = 'false'
    const [mounted] = await f.library.select().from(romTable)
    assert.ok(mounted.mountedSource)
    const romId = 'owned-upload'
    await f.library
      .insert(romTable)
      .values({ fileId, fileName: 'Owned.nes', id: romId, platform: 'nes', userId: 'alice' })
    const launch = new FormData()
    launch.set('core', 'fceumm')
    launch.set('rom', romId)
    await expectStatus(f.request('/launch_records', { body: launch, method: 'POST' }), 200)
    const historyBefore = await f.library.select().from(launchRecordTable)
    const { $client } = f.library
    const prepare = $client.prepare.bind($client)
    t.mock.method($client, 'prepare', (query: string) => {
      if (query.startsWith('update "roms" set')) {
        prepare('UPDATE roms SET mounted_source = ? WHERE id = ?').run(JSON.stringify(mounted.mountedSource), romId)
      }
      return prepare(query)
    })

    await expectStatus(f.request(`/roms/${romId}`, { method: 'DELETE' }), 200)
    const [unchanged] = await f.library.select().from(romTable).where(eq(romTable.id, romId))
    assert.equal(unchanged.status, statusEnum.normal)
    assert.deepEqual(unchanged.mountedSource, mounted.mountedSource)
    assert.deepEqual(await f.library.select().from(launchRecordTable), historyBefore)
    assert.equal(await readFile(path.join(f.storage, fileId), 'utf8'), 'synthetic upload')
  })

  await it('allows only the oldest active account to restore a hidden mounted ROM without changing private activity', async (t) => {
    const f = await fixture(t, {
      ...defaultFiles,
      'bios/nes.pal': 'synthetic palette',
      'roms/NES/Visible.nes': 'visible',
    })
    const { roms } = await f.list()
    const rom = roms.find((candidate) => candidate.fileName === 'Nested/雪 & Hero.NES')
    const visible = roms.find((candidate) => candidate.fileName === 'Visible.nes')
    assert.ok(rom)
    assert.ok(visible)
    const listUrl = '/mounted-library/hidden'
    const restoreUrl = `${listUrl}/${rom.id}/restore`
    const restore = { method: 'POST' }
    const before = { bios: await sourceSnapshot(f.bios), roms: await sourceSnapshot(f.roms) }
    await f.library.insert(userTable).values({
      createdAt: new Date(0),
      status: statusEnum.deleted,
      username: 'Inactive former admin',
    })
    await f.library.insert(romTable).values({
      fileId: 'roms/nes/deleted-upload.nes',
      fileName: 'Deleted upload.nes',
      id: 'deleted-upload',
      platform: 'nes',
      status: statusEnum.deleted,
      userId: 'alice',
    })
    const patch = new FormData()
    patch.set('gameName', 'Corrected mounted title')
    patch.set('gameDescription', 'App-owned correction')
    await expectStatus(f.request(`/roms/${rom.id}`, { body: patch, method: 'PATCH' }, 'bob'), 200)
    const art = new FormData()
    art.set('file', new File(['app-owned artwork'], 'cover.png', { type: 'image/png' }))
    const artResponse = await expectStatus(
      f.request(`/roms/${rom.id}/boxart`, { body: art, method: 'POST' }, 'bob'),
      200,
    )
    const artId = z.string().parse(await artResponse.json())
    await expectStatus(
      f.request('/favorites', {
        body: JSON.stringify({ romId: rom.id }),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      }),
      200,
    )
    const launchForm = new FormData()
    launchForm.set('rom', rom.id)
    launchForm.set('core', 'fceumm')
    for (const user of ['alice', 'bob']) {
      await expectStatus(f.request('/launch_records', { body: launchForm, method: 'POST' }, user), 200)
    }
    const stateForm = new FormData()
    stateForm.set('core', 'fceumm')
    stateForm.set('rom', rom.id)
    stateForm.set('state', new Blob(['private state']))
    stateForm.set('thumbnail', new Blob(['private thumbnail']))
    stateForm.set('type', 'manual')
    const stateResponse = await expectStatus(f.request('/states', { body: stateForm, method: 'POST' }, 'bob'), 200)
    const state = z.object({ fileId: z.string(), id: z.string() }).parse(await stateResponse.json())

    await seedLegacyHiddenRom(f.library, rom.id)
    await f.mounted.scan()
    for (const user of ['alice', 'bob']) {
      const { roms: visibleRoms } = await f.list(user)
      assert.deepEqual(
        visibleRoms.map(({ id }) => id),
        [visible.id],
      )
      await expectStatus(f.request(`/roms/${rom.id}`, {}, user), 404)
      const deletion = await expectStatus(f.request(`/roms/${rom.id}`, { method: 'DELETE' }, user), 404)
      assert.deepEqual(await deletion.json(), { message: 'ROM not found' })
    }
    await expectStatus(f.request(`/roms/${rom.id}/content`), 404)
    await expectStatus(f.request(`/files/${encodeURIComponent(rom.fileId)}`), 404)
    await expectStatus(f.request(listUrl, {}, 'bob'), 403)
    await expectStatus(f.request(restoreUrl, restore, 'bob'), 403)
    await expectStatus(f.request(listUrl, {}, ''), 400)
    await expectStatus(f.request(restoreUrl, restore, ''), 400)

    const hidden = await expectStatus(f.request(listUrl), 200)
    assert.equal(hidden.headers.get('Cache-Control'), 'private, no-store')
    assert.deepEqual(await hidden.json(), [
      { available: true, fileName: rom.fileName, gameName: 'Corrected mounted title', id: rom.id, platform: 'nes' },
    ])
    for (const id of ['deleted-upload', visible.id, 'missing']) {
      await expectStatus(f.request(`${listUrl}/${id}/restore`, restore), 404)
    }
    process.env.RETROASSEMBLY_RUN_TIME_ENABLE_SHARED_ROM_LIBRARY = 'false'
    await expectStatus(f.request(listUrl), 404)
    await expectStatus(f.request(restoreUrl, restore), 404)
    process.env.RETROASSEMBLY_RUN_TIME_ENABLE_SHARED_ROM_LIBRARY = 'true'

    const restored = await expectStatus(f.request(restoreUrl, restore), 200)
    assert.deepEqual(await restored.json(), { id: rom.id })
    const empty = await expectStatus(f.request(listUrl), 200)
    assert.deepEqual(await empty.json(), [])
    await expectStatus(f.request(restoreUrl, restore), 404)
    assert.equal(f.mounted.getStatus().indexed, 2)
    for (const user of ['alice', 'bob']) {
      const response = await expectStatus(f.request(`/roms/${rom.id}`, {}, user), 200)
      const restoredRom = romResponse.extend({ gameDescription: z.string() }).parse(await response.json())
      assert.equal(restoredRom.id, rom.id)
      assert.equal(restoredRom.fileId, rom.fileId)
      assert.equal(restoredRom.gameName, 'Corrected mounted title')
      assert.equal(restoredRom.gameDescription, 'App-owned correction')
      assert.equal(restoredRom.gameBoxartFileIds, artId)
      assert.equal(Boolean(restoredRom.isFavorite), user === 'alice')
      const history = await expectStatus(f.request('/launch_records', {}, user), 200)
      const historyRoms = z.object({ roms: z.array(z.object({ id: z.string() })) }).parse(await history.json()).roms
      assert.deepEqual(historyRoms, [{ id: rom.id }])
    }
    const cover = await expectStatus(f.request(`/files/${encodeURIComponent(artId)}`), 200)
    assert.equal(await cover.text(), 'app-owned artwork')
    const stateUrl = `/files/${encodeURIComponent(state.fileId)}`
    await expectStatus(f.request(stateUrl), 404)
    const ownedState = await expectStatus(f.request(stateUrl, {}, 'bob'), 200)
    assert.equal(await ownedState.text(), 'private state')
    assert.deepEqual({ bios: await sourceSnapshot(f.bios), roms: await sourceSnapshot(f.roms) }, before)
  })

  await it('keeps changed, missing, and unreconciled sources hidden until a valid rescan', async (t) => {
    const f = await fixture(t)
    const {
      roms: [rom],
    } = await f.list()
    assert.ok(rom.mountedSource)
    const listUrl = '/mounted-library/hidden'
    const restoreUrl = `${listUrl}/${rom.id}/restore`
    const restore = { method: 'POST' }
    await seedLegacyHiddenRom(f.library, rom.id)
    await writeFixture(f.roms, rom.mountedSource.path, 'new synthetic bytes')
    const changed = await expectStatus(f.request(restoreUrl, restore), 409)
    assert.match(await changed.text(), /file changed/u)

    await rm(path.join(f.roms, rom.mountedSource.path))
    const missing = await expectStatus(f.request(restoreUrl, restore), 503)
    assert.match(await missing.text(), /source unavailable or unsafe/u)
    await f.mounted.scan()
    const hidden = await expectStatus(f.request(listUrl), 200)
    const entry = { available: false, fileName: rom.fileName, gameName: null, id: rom.id, platform: 'nes' }
    assert.deepEqual(await hidden.json(), [entry])

    await writeFixture(f.roms, rom.mountedSource.path, 'returned synthetic bytes')
    const unreconciled = await expectStatus(f.request(restoreUrl, restore), 409)
    assert.match(await unreconciled.text(), /unavailable in the index/u)
    await expectStatus(f.request(`/roms/${rom.id}`), 404)
    await f.mounted.scan()
    const rescanned = await expectStatus(f.request(listUrl), 200)
    assert.deepEqual(await rescanned.json(), [{ ...entry, available: true }])
    await expectStatus(f.request(restoreUrl, restore), 200)
    const content = await expectStatus(f.request(`/roms/${rom.id}/content`), 200)
    assert.equal(await content.text(), 'returned synthetic bytes')
  })

  await it('does not restore a source reconciled as unavailable while the restore is in flight', async (t) => {
    const f = await fixture(t)
    const {
      roms: [rom],
    } = await f.list()
    assert.ok(rom.mountedSource)
    const filename = path.join(f.roms, rom.mountedSource.path)
    await seedLegacyHiddenRom(f.library, rom.id)
    trackFileHandles(t, function reconcileAfterFileCheck(handle) {
      const { close } = handle
      t.mock.method(handle, 'close', async function removeAndScan() {
        await close()
        await rm(filename)
        await f.mounted.scan()
      })
    })
    const response = await expectStatus(f.request(`/mounted-library/hidden/${rom.id}/restore`, { method: 'POST' }), 409)
    assert.match(await response.text(), /hidden mounted ROM changed/iu)
    const hidden = await expectStatus(f.request('/mounted-library/hidden'), 200)
    assert.deepEqual(await hidden.json(), [
      { available: false, fileName: rom.fileName, gameName: null, id: rom.id, platform: 'nes' },
    ])
  })

  await it('discovers only expected BIOS names recursively, validates checksums, and supplies core virtual names', async (t) => {
    const f = await fixture(t, {
      'bios/fds/DISKSYS.ROM': 'invalid synthetic checksum',
      'bios/Odyssey2/nested/O2ROM.BIN': 'synthetic bytes, not valid firmware',
      'bios/private.txt': 'must not be exposed',
      'roms/odyssey2/Example.bin': 'synthetic game',
    })
    const before = await sourceSnapshot(f.bios)
    const preference = await f.request('/preference', {}, 'bob')
    const parsed = z
      .object({
        emulator: z.object({
          platform: z.object({
            fds: z.object({ bioses: z.array(z.unknown()) }),
            odyssey2: z.object({ bioses: z.array(z.object({ fileId: z.string(), fileName: z.string() })) }),
          }),
        }),
      })
      .parse(await preference.json())
    const [bios] = parsed.emulator.platform.odyssey2.bioses
    assert.ok(bios)
    assert.equal(bios.fileName, 'o2rom.bin')
    assert.match(bios.fileId, /^mounted\/bios\/[a-f0-9]{64}$/u)
    assert.deepEqual(parsed.emulator.platform.fds.bioses, [])
    assert.ok(f.mounted.getStatus().warnings.some((warning) => warning.includes('checksum')))
    const content = await f.request(`/files/${encodeURIComponent(bios.fileId)}`, {}, 'bob')
    assert.equal(content.status, 200)
    assert.equal(await content.text(), 'synthetic bytes, not valid firmware')
    await expectStatus(f.request('/preference/bioses?platform=odyssey2&file_name=o2rom.bin', { method: 'DELETE' }), 403)
    const arbitraryId = getMountedFileId('bios', 'private.txt')
    await expectStatus(f.request(`/files/${encodeURIComponent(arbitraryId)}`), 404)
    assert.deepEqual(await sourceSnapshot(f.bios), before)
  })

  await it('requires a matching checksum to map Amiga Forever names to canonical Kickstarts', async (t) => {
    const relative = 'nested/AMIGA-OS-310-A1200.ROM'
    const synthetic = 'not a Kickstart'
    const f = await fixture(t, {
      [`bios/${relative}`]: synthetic,
      'bios/rom.key': 'not a supported BIOS',
      'bios/something-else.rom': synthetic,
      'roms/amiga/Signal.adf': 'synthetic disk',
    })
    const before = await sourceSnapshot(f.bios)
    const fileId = getMountedFileId('bios', relative)
    const url = `/files/${encodeURIComponent(fileId)}`
    assert.deepEqual(f.mounted.getBioses('amiga'), [])
    assert.ok(
      f.mounted.getStatus().warnings.some((message) => message.includes('checksum does not match kick40068.A1200')),
    )
    await expectStatus(f.request(url), 404)

    const requirement = platformMap.amiga.bioses?.find(({ name }) => name === 'kick40068.A1200')
    assert.ok(requirement)
    t.mock.property(requirement, 'md5', createHash('md5').update(synthetic).digest('hex'))
    const status = await f.mounted.scan()
    assert.equal(status.biosCount, 1)
    assert.deepEqual(f.mounted.getBioses('amiga'), [{ fileId, fileName: 'kick40068.A1200', mounted: true }])
    assert.deepEqual(f.mounted.getBioses('amiga1200'), f.mounted.getBioses('amiga'))
    assert.deepEqual(f.mounted.getBioses('cdtv'), [])
    const bios = await expectStatus(f.request(url, {}, 'bob'), 200)
    assert.equal(await bios.text(), synthetic)
    for (const name of ['rom.key', 'something-else.rom']) {
      await expectStatus(f.request(`/files/${encodeURIComponent(getMountedFileId('bios', name))}`), 404)
    }
    assert.deepEqual(await sourceSnapshot(f.bios), before)
  })

  await it('verifies the two Amiga Forever CD32 firmware aliases independently', async (t) => {
    const aliases = [
      ['Kickstart/AMIGA-OS-310-CD32.ROM', 'kick40060.CD32'],
      ['Kickstart/amiga-os-310-cd32-ext.rom', 'kick40060.CD32.ext'],
    ]
    const f = await fixture(t, Object.fromEntries(aliases.map(([path, name]) => [`bios/${path}`, name])))
    assert.deepEqual(f.mounted.getBioses('amiga'), [])
    for (const [relative, name] of aliases) {
      assert.ok(f.mounted.getStatus().warnings.some((warning) => warning.includes(relative) && warning.includes(name)))
      const requirement = platformMap.amiga.bioses?.find((entry) => entry.name === name)
      assert.ok(requirement?.md5)
      t.mock.property(requirement, 'md5', createHash('md5').update(name).digest('hex'))
    }
    await f.mounted.scan()
    for (const [relative, name] of aliases) {
      const fileId = getMountedFileId('bios', relative)
      assert.equal(f.mounted.getBioses('amiga').find((entry) => entry.fileId === fileId)?.fileName, name)
      assert.equal(f.mounted.getBioses('amigacd32').find((entry) => entry.fileId === fileId)?.fileName, name)
      const response = await expectStatus(f.request(`/files/${encodeURIComponent(fileId)}`, {}, 'bob'), 200)
      assert.equal(await response.text(), name)
    }
  })

  await it('shares the A500 Kickstart with CDTV but keeps its extended ROM out of computer profiles', async (t) => {
    const f = await fixture(t, {
      'bios/Kickstart/amiga-os-130-cdtv-ext.rom': 'extended kickstart',
      'bios/Kickstart/amiga-os-130.rom': 'shared kickstart',
      'bios/Kickstart/amiga-os-205-a600.rom': 'ecs kickstart',
    })
    for (const [platform, name, data] of [
      ['amiga', 'kick34005.A500', 'shared kickstart'],
      ['amiga600', 'kick37350.A600', 'ecs kickstart'],
      ['cdtv', 'kick34005.CDTV', 'extended kickstart'],
    ] as const) {
      const bios = platformMap[platform].bioses?.find((entry) => entry.name === name)
      assert.ok(bios?.md5)
      t.mock.property(bios, 'md5', createHash('md5').update(data).digest('hex'))
    }
    const status = await f.mounted.scan()
    assert.equal(status.biosCount, 3)
    const cdtv = f.mounted.getBioses('cdtv')
    assert.deepEqual(cdtv.map(({ fileName }) => fileName).toSorted(), ['kick34005.A500', 'kick34005.CDTV'])
    const computer = f.mounted.getBioses('amiga600')
    const shared = cdtv.find(({ fileName }) => fileName === 'kick34005.A500')
    assert.ok(computer.some(({ fileId }) => fileId === shared?.fileId))
    assert.deepEqual(computer.map(({ fileName }) => fileName).toSorted(), ['kick34005.A500', 'kick37350.A600'])
  })

  await it('serves only the declared nested WHDLoad executable by opaque BIOS ID', async (t) => {
    const relative = 'Custom/Amiga/C/whdload'
    const bytes = Uint8Array.of(0, 1, 2, 3, 255)
    const f = await fixture(t, {
      [`bios/${relative}`]: bytes,
      'bios/Amiga/WHDLoad.exe': 'not an exact name',
      'bios/Amiga/WHDLoad.key': 'not a BIOS',
      'roms/Amiga/Relay.lha': 'synthetic archive',
    })
    const before = await sourceSnapshot(f.bios)
    const fileId = getMountedFileId('bios', relative)
    const url = `/files/${encodeURIComponent(fileId)}`
    assert.deepEqual(f.mounted.getBioses('amiga'), [{ fileId, fileName: 'WHDLoad', mounted: true }])
    const response = await expectStatus(f.request(url, {}, 'bob'), 200)
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store')
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes)
    for (const name of ['Amiga/WHDLoad.exe', 'Amiga/WHDLoad.key']) {
      await expectStatus(f.request(`/files/${encodeURIComponent(getMountedFileId('bios', name))}`), 404)
    }
    await expectStatus(f.request(url, {}, ''), 400)
    await expectStatus(f.request('/preference/bioses?platform=amiga&file_name=WHDLoad', { method: 'DELETE' }), 403)
    assert.deepEqual(await sourceSnapshot(f.bios), before)
    await writeFile(path.join(f.bios, relative), 'replaced binary')
    await expectStatus(f.request(url), 409)
  })

  await it('closes mounted BIOS handles after responses, HEAD probes, stream cancellation, and request aborts', async (t) => {
    const palette = new Uint8Array(192).fill(37)
    const f = await fixture(t, { ...defaultFiles, 'bios/nes.pal': palette })
    const before = await sourceSnapshot(f.bios)
    const opened = trackFileHandles(t)
    const fileId = getMountedFileId('bios', 'nes.pal')
    for (const method of ['GET', 'HEAD']) {
      const response = await f.request(`/files/${encodeURIComponent(fileId)}`, { method })
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('Content-Length'), `${palette.byteLength}`)
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()), method === 'HEAD' ? new Uint8Array(0) : palette)
    }
    const cancelled = await f.mounted.readFile(fileId)
    await cancelled.body.cancel('browser left')
    const abort = new AbortController()
    const abandoned = await f.request(`/files/${encodeURIComponent(fileId)}`, { signal: abort.signal })
    abort.abort()
    await assert.rejects(abandoned.arrayBuffer(), { name: 'AbortError' })
    assert.equal(opened.length, 4)
    for (const { closeCalls, handle } of opened) {
      assert.equal(handle.fd, -1)
      assert.equal(closeCalls, 1)
    }
    assert.deepEqual(await sourceSnapshot(f.bios), before)
  })

  await it('closes mounted BIOS and ROM handles before reporting response read failures', async (t) => {
    const f = await fixture(t, { ...defaultFiles, 'bios/nes.pal': 'synthetic palette' })
    const readError = new Error('Synthetic mounted read failure')
    function rejectRead() {
      return Promise.reject(readError)
    }
    const opened = trackFileHandles(t, function failRead(handle) {
      t.mock.method(handle, 'read', rejectRead)
    })
    for (const fileId of [getMountedFileId('bios', 'nes.pal'), getMountedFileId('roms', 'NES/Nested/雪 & Hero.NES')]) {
      const file = await f.mounted.readFile(fileId)
      await assert.rejects(new Response(file.body).arrayBuffer(), readError)
    }
    assert.equal(opened.length, 2)
    for (const { closeCalls, handle } of opened) {
      assert.equal(handle.fd, -1)
      assert.equal(closeCalls, 1)
    }
  })

  await it('bounds mounted ROM chunks and closes once when cancelling an in-flight response read', async (t) => {
    const f = await fixture(t, { 'roms/NES/Large.nes': new Uint8Array(1024 * 1024).fill(42) })
    const started = Promise.withResolvers<undefined>()
    const finished = Promise.withResolvers<undefined>()
    let deferRead = false
    async function readAfterCancellation() {
      started.resolve(undefined)
      await finished.promise
      throw new Error('Pending mounted read failed after cancellation')
    }
    const opened = trackFileHandles(t, function delayRead(handle) {
      if (deferRead) {
        t.mock.method(handle, 'read', readAfterCancellation)
      }
    })
    const fileId = getMountedFileId('roms', 'NES/Large.nes')
    const file = await f.mounted.readFile(fileId)
    const reader = file.body.getReader()
    const first = await reader.read()
    assert.ok(first.value)
    assert.ok(first.value.byteLength > 0 && first.value.byteLength <= 64 * 1024)
    assert.ok(first.value.every((byte) => byte === 42))
    await reader.cancel('only the first chunk was needed')
    reader.releaseLock()

    deferRead = true
    const pendingFile = await f.mounted.readFile(fileId)
    const pendingReader = pendingFile.body.getReader()
    const pending = pendingReader.read()
    await started.promise
    const cancellation = pendingReader.cancel('browser disconnected')
    finished.resolve(undefined)
    await cancellation
    assert.deepEqual(await pending, { done: true, value: undefined })
    pendingReader.releaseLock()
    assert.equal(opened.length, 2)
    for (const { closeCalls, handle } of opened) {
      assert.equal(handle.fd, -1)
      assert.equal(closeCalls, 1)
    }
  })

  await it('closes an opened mounted BIOS handle when response stream setup fails', async (t) => {
    const f = await fixture(t, { ...defaultFiles, 'bios/nes.pal': 'synthetic palette' })
    const opened = trackFileHandles(t)
    const setupError = new Error('Synthetic stream setup failure')
    class FailingReadableStream<Chunk> extends ReadableStream<Chunk> {
      constructor() {
        super()
        throw setupError
      }
    }
    t.mock.property(globalThis, 'ReadableStream', FailingReadableStream)
    await assert.rejects(f.mounted.readFile(getMountedFileId('bios', 'nes.pal')), {
      cause: setupError,
      status: 503,
    })
    assert.equal(opened.length, 1)
    assert.equal(opened[0].handle.fd, -1)
    assert.equal(opened[0].closeCalls, 1)
  })

  await it('rejects source traversal, symlinks, overlapping writable roots, and mounted writes/deletes', async (t) => {
    const f = await fixture(t)
    for (const relative of [
      '../outside',
      '/etc/passwd',
      'NES/../../outside',
      String.raw`NES\outside`,
      '%2e%2e/outside',
      'NES/%252e%252e/outside',
      'NES/%2foutside',
    ]) {
      assert.throws(() => validateMountedRelativePath(relative), /Invalid/u)
    }
    await assert.rejects(validateMountedRoot(f.roms, [f.root]), /overlaps/u)
    await assert.rejects(validateMountedRoot(f.roms, [path.join(f.roms, 'metadata')]), /overlaps/u)
    await assert.rejects(validateMountedRoot(path.join(f.root, 'missing'), [f.data]), /ENOENT/u)
    const {
      roms: [rom],
    } = await f.list()
    const before = await sourceSnapshot(f.roms)
    const storage = createFilesystemStorage(f.storage)
    await assert.rejects(storage.put(rom.fileId, new Blob(['must not overwrite'])), /read-only/u)
    await assert.rejects(storage.delete(rom.fileId), /read-only/u)
    await assert.rejects(storage.put('../roms/escape.nes', new Blob(['escape'])), /Invalid/u)
    await assert.rejects(storage.get('%2e%2e/roms/escape.nes'), /Invalid/u)
    await writeFixture(f.root, 'outside.nes', 'outside fixture bytes')
    await symlink(path.join(f.root, 'outside.nes'), path.join(f.roms, 'NES', 'link.nes'))
    await symlink(path.join(f.root), path.join(f.roms, 'NES', 'linked-directory'))
    await f.mounted.scan()
    const rescanned = await f.list()
    assert.equal(rescanned.pagination.total, 1)
    await assert.rejects(getMountedPath(f.configuration.roms, 'NES/link.nes'), /Symbolic links/u)
    await assert.rejects(getMountedPath(f.configuration.roms, 'NES/linked-directory/outside.nes'), /Symbolic links/u)
    await symlink(f.roms, path.join(f.storage, 'escape'))
    await assert.rejects(storage.put('escape/new.nes', new Blob(['escape'])), /symlinks/u)
    await assert.rejects(storage.delete('escape/NES'), /symlinks/u)
    assert.deepEqual(await sourceSnapshot(f.roms), before)
    assert.ok(rom.mountedSource)
    await link(path.join(f.roms, rom.mountedSource.path), path.join(f.storage, 'hardlink.nes'))
    const linkedBefore = await sourceSnapshot(f.roms)
    await assert.rejects(storage.put('hardlink.nes', new Blob(['must not overwrite via hardlink'])), /Hard-linked/u)
    await assert.rejects(storage.delete('hardlink.nes'), /Hard-linked/u)
    assert.deepEqual(await sourceSnapshot(f.roms), linkedBefore)
  })

  await it('caches provider metadata/art only in app storage and preserves manual corrections during enrichment', async (t) => {
    const f = await fixture(t)
    process.env.RETROASSEMBLY_RUN_TIME_SHARED_ROM_METADATA_ENABLED = 'true'
    const [rom] = await f.library.select().from(romTable)
    const before = await sourceSnapshot(f.roms)
    const imageBytes = syntheticCover()
    const requests: URL[] = []
    t.mock.method(globalThis, 'fetch', (input) => {
      const url = getFetchUrl(input)
      requests.push(url)
      if (url.origin === 'https://metadata.fixture.invalid') {
        return Promise.resolve(
          Response.json([
            {
              launchbox: {
                databaseId: 42,
                developer: 'Fixture studio',
                name: 'Identified title',
                overview: 'Provider metadata',
              },
              libretro: { id: 'fixture-game', name: 'Identified title (World)' },
            },
          ]),
        )
      }
      assert.equal(url.origin, 'https://thumbnails.libretro.com')
      return Promise.resolve(new Response(imageBytes, { headers: { 'Content-Type': 'image/png' } }))
    })
    const enriched = await enrichMountedRom(f.library, rom)
    assert.equal(enriched.gameName, 'Identified title')
    assert.equal(enriched.rawGameMetadata?.launchbox?.databaseId, 42)
    assert.match(enriched.gameBoxartFileIds || '', /^metadata\//u)
    assert.ok(enriched.gameBoxartFileIds)
    assert.deepEqual(await readFile(path.join(f.storage, enriched.gameBoxartFileIds)), Buffer.from(imageBytes))
    assert.equal(requests.filter((url) => url.origin === 'https://metadata.fixture.invalid').length, 1)
    assert.equal(requests.filter((url) => url.origin === 'https://thumbnails.libretro.com').length, 1)
    const correction = new FormData()
    correction.set('gameName', 'My manual correction')
    await expectStatus(f.request(`/roms/${rom.id}`, { body: correction, method: 'PATCH' }), 200)
    await assert.rejects(enrichMountedRom(f.library, enriched), /newer edit was preserved/u)
    await f.mounted.scan()
    const correctedList = await f.list()
    assert.equal(correctedList.roms[0].gameName, 'My manual correction')
    assert.equal(correctedList.roms[0].mountedSource?.metadata, 'manual')
    assert.deepEqual(await sourceSnapshot(f.roms), before)
    assert.equal(getMountedCoverUrl('nes', 'http://127.0.0.1/../../secrets').origin, 'https://thumbnails.libretro.com')
  })

  await it('persists enrichment failures, permits explicit retries/manual matches, and refuses unsafe art responses', async (t) => {
    const f = await fixture(t)
    enableFixtureMetadata(f)
    const [rom] = await f.library.select().from(romTable)
    let matches: unknown[] = []
    let imageType = 'text/html'
    let imageLength: string | undefined
    const requestedNames: string[] = []
    t.mock.method(globalThis, 'fetch', async (input, init) => {
      const url = getFetchUrl(input)
      if (url.origin === 'https://metadata.fixture.invalid') {
        requestedNames.push(await getIdentifyName(input, init))
        return Response.json(matches)
      }
      assert.equal(url.origin, 'https://thumbnails.libretro.com')
      const headers = new Headers({ 'Content-Type': imageType })
      if (imageLength) {
        headers.set('Content-Length', imageLength)
      }
      return new Response(new Uint8Array([1, 2, 3]), { headers })
    })
    await assert.rejects(enrichMountedRom(f.library, rom))
    const [failed] = await f.library.select().from(romTable)
    assert.equal(failed.mountedSource?.metadata, 'error')
    assert.equal(failed.mountedSource?.metadataOutcome, 'no-match')
    assert.ok(failed.mountedSource?.identification?.md5)
    assert.ok(failed.mountedSource?.metadataError)
    await f.library.update(romTable).set({ gameDeveloper: 'Stale provider developer' }).where(eq(romTable.id, rom.id))
    matches = [{ launchbox: { databaseId: 7, name: 'Manually matched game' } }]
    await assert.rejects(cacheMountedCover(failed, 'Matched game'), /unsupported image type/u)
    imageType = 'image/png'
    imageLength = `${11 * 1024 * 1024}`
    await assert.rejects(cacheMountedCover(failed, 'Matched game'), /larger than 10 MiB/u)
    imageLength = undefined
    const matched = await f.request(
      `/roms/${rom.id}/identify`,
      {
        body: JSON.stringify({ name: 'A corrected matching name' }),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      },
      'bob',
    )
    assert.equal(matched.status, 200, await matched.clone().text())
    const updated = z
      .object({
        gameDeveloper: z.null(),
        gameName: z.string(),
        mountedSource: z.object({ metadata: z.string() }),
      })
      .parse(await matched.json())
    assert.equal(updated.gameName, 'Manually matched game')
    assert.equal(updated.mountedSource.metadata, 'manual')
    assert.equal(requestedNames.at(-1), 'A corrected matching name')
  })

  await it('retains ordinary uploaded ROM/BIOS behavior when disabled and rejects access to another library', async (t) => {
    const f = await fixture(t)
    process.env.RETROASSEMBLY_RUN_TIME_ENABLE_SHARED_ROM_LIBRARY = 'false'
    await f.library.update(userTable).set({ libraryMode: libraryModeEnum.isolated }).where(eq(userTable.id, 'bob'))
    t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json([])))
    const empty = await f.list()
    assert.equal(empty.pagination.total, 0)
    const form = new FormData()
    form.set('file', new File(['owned upload bytes'], 'Owned game.nes'))
    form.set('platform', 'nes')
    const uploaded = await f.request('/roms', { body: form, method: 'POST' })
    assert.equal(uploaded.status, 200, await uploaded.clone().text())
    const ownRom = z.object({ fileId: z.string(), id: z.string(), userId: z.string() }).parse(await uploaded.json())
    assert.equal(ownRom.userId, 'alice')
    await expectStatus(f.request(`/roms/${ownRom.id}`, {}, 'bob'), 404)
    await expectStatus(f.request(`/roms/${ownRom.id}/content`, {}, 'bob'), 404)
    await expectStatus(f.request(`/files/${encodeURIComponent(ownRom.fileId)}`, {}, 'bob'), 404)
    await expectStatus(f.request(`/roms/${ownRom.id}`, { method: 'DELETE' }, 'bob'), 404)
    await expectStatus(f.setCore(ownRom.id, 'nestopia', 'bob'), 404)
    await expectStatus(f.setCore(ownRom.id, 'nestopia'), 200)
    const ownedPlayback = await f.playback(ownRom.id)
    assert.equal(ownedPlayback.core, 'nestopia')
    await f.library.update(userTable).set({ libraryMode: libraryModeEnum.shared }).where(eq(userTable.id, 'bob'))
    process.env.RETROASSEMBLY_RUN_TIME_ENABLE_SHARED_ROM_LIBRARY = 'true'
    process.env.RETROASSEMBLY_RUN_TIME_SHARED_LIBRARY_ONLY = 'false'
    await expectStatus(f.setCore(ownRom.id, 'quicknes', 'bob'), 200)
    const [guestPlayback, ownerPlayback] = await Promise.all([f.playback(ownRom.id, 'bob'), f.playback(ownRom.id)])
    assert.equal(guestPlayback.core, 'quicknes')
    assert.equal(ownerPlayback.core, 'nestopia')
    await f.library.update(userTable).set({ libraryMode: libraryModeEnum.isolated }).where(eq(userTable.id, 'bob'))
    process.env.RETROASSEMBLY_RUN_TIME_ENABLE_SHARED_ROM_LIBRARY = 'false'
    const favorite = await f.request(
      '/favorites',
      {
        body: JSON.stringify({ romId: ownRom.id }),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      },
      'bob',
    )
    assert.equal(favorite.status, 404)
    const biosForm = new FormData()
    biosForm.set('file', new File(['uploaded palette'], 'nes.pal'))
    biosForm.set('platform', 'famicom')
    await expectStatus(f.request('/preference/bioses', { body: biosForm, method: 'POST' }), 200)
    const managedBiosFiles = await readdir(path.join(f.storage, 'bioses/famicom'))
    assert.equal(managedBiosFiles.length, 1)
    assert.equal(await readFile(path.join(f.storage, ownRom.fileId), 'utf8'), 'owned upload bytes')
    await expectStatus(f.request(`/roms/${ownRom.id}`, { method: 'DELETE' }), 200)
    await expectStatus(f.request(`/roms/${ownRom.id}`), 404)
    await assert.rejects(readFile(path.join(f.storage, ownRom.fileId)), { code: 'ENOENT' })
  })

  await it('enables a previously unsupported Virtual Boy BIN on rescan without replacing the mounted ROM', async (t) => {
    const bytes = 'Original synthetic VB cartridge bytes'
    const f = await fixture(t, {
      'roms/ps1/Unsupported.bin': bytes,
      'roms/vb/Hidden.bin': bytes,
      'roms/virtualboy/Signal.BIN': bytes,
    })
    const before = await sourceSnapshot(f.roms)
    const roms = f.library.select().from(romTable).all()
    const hidden = roms.find(({ fileName }) => fileName === 'Hidden.bin')
    const game = roms.find(({ fileName }) => fileName === 'Signal.BIN')
    const psx = roms.find(({ fileName }) => fileName === 'Unsupported.bin')
    assert.ok(game?.mountedSource && hidden?.mountedSource && psx?.mountedSource)
    const unsupportedReason =
      'The .BIN format is not supported for vb by this browser integration. The source is indexed without conversion and cannot be launched.'
    const manual = {
      gameBoxartFileIds: 'attachments/alice/vb-cover.png',
      gameDescription: 'Manual description',
      gameName: 'Manual title',
    }
    const source = {
      ...game.mountedSource,
      artwork: 'manual' as const,
      metadata: 'manual' as const,
      unsupportedReason,
    }
    const identification = await getMountedIdentification({ ...game, mountedSource: source }, f.configuration.roms)
    assert.equal(identification.mode, 'name-only')
    await writeFixture(f.storage, manual.gameBoxartFileIds, 'app-owned artwork')
    f.library
      .update(romTable)
      .set({ ...manual, mountedSource: { ...source, identification } })
      .where(eq(romTable.id, game.id))
      .run()
    f.library
      .update(romTable)
      .set({ mountedSource: { ...hidden.mountedSource, unsupportedReason } })
      .where(eq(romTable.id, hidden.id))
      .run()
    await seedLegacyHiddenRom(f.library, hidden.id)

    function launch(id: string, core = 'mednafen_vb', user = 'alice') {
      const body = new FormData()
      body.set('core', core)
      body.set('rom', id)
      return f.request('/launch_records', { body, method: 'POST' }, user)
    }

    const blocked = await expectStatus(launch(game.id), 422)
    assert.deepEqual(await blocked.json(), { message: unsupportedReason })
    await expectStatus(f.request('/mounted-library', { method: 'POST' }), 200)
    const refreshed = f.library.select().from(romTable).where(eq(romTable.id, game.id)).get()
    assert.ok(refreshed?.mountedSource)
    assert.partialDeepStrictEqual(refreshed, {
      ...manual,
      fileId: game.fileId,
      id: game.id,
      mountedSource: {
        artwork: 'manual',
        available: true,
        metadata: 'manual',
        path: source.path,
        revision: source.revision,
      },
      platform: 'vb',
    })
    assert.equal(refreshed.mountedSource.unsupportedReason, undefined)
    const hashed = await getMountedIdentification(refreshed, f.configuration.roms)
    assert.equal(hashed.mode, 'file')
    assert.equal(hashed.md5, createHash('md5').update(bytes).digest('hex'))
    assert.equal(await readFile(path.join(f.storage, manual.gameBoxartFileIds), 'utf8'), 'app-owned artwork')

    const contentUrl = `/roms/${game.id}/content`
    await expectStatus(f.request(contentUrl, {}, ''), 400)
    await expectStatus(launch(game.id, 'mednafen_vb', ''), 400)
    const playback = await f.playback(game.id)
    assert.equal(playback.core, 'mednafen_vb')
    await expectStatus(launch(game.id), 200)
    const launched = f.library.select().from(launchRecordTable).get()
    assert.partialDeepStrictEqual(launched, { core: 'mednafen_vb', platform: 'vb', romId: game.id, userId: 'alice' })
    const content = await expectStatus(f.request(contentUrl), 200)
    assert.equal(content.headers.get('ETag'), `"${source.revision}"`)
    assert.equal(await content.text(), bytes)
    await expectStatus(launch(hidden.id), 404)
    await expectStatus(f.request(`/roms/${hidden.id}/content`), 404)
    await expectStatus(launch(psx.id, 'pcsx_rearmed'), 422)
    assert.deepEqual(await sourceSnapshot(f.roms), before)
  })

  await it('enables a mounted PlayStation PBP with a lead-in-inclusive TOC on a complete read-only rescan', async (t) => {
    const { bytes, endPatch } = createSyntheticPsxPbp({ layout: 'pop-fe' })
    const sourcePath = 'ps1/Legacy game.PBP'
    const hiddenPath = 'ps1/Hidden.PBP'
    const f = await fixture(t, {
      'roms/PSX/First.chd': 'synthetic first CHD',
      'roms/PSX/Game.m3u': 'First.chd\nSecond.chd\n',
      'roms/PSX/Second.chd': 'synthetic second CHD',
      [`roms/${hiddenPath}`]: bytes,
      [`roms/${sourcePath}`]: bytes,
    })
    const sourceFile = path.join(f.roms, sourcePath)
    await fs.chmod(sourceFile, 0o444)
    await f.mounted.scan()
    const before = await sourceSnapshot(f.roms)
    const roms = f.library.select().from(romTable).all()
    const pbp = roms.find(({ fileId }) => fileId === getMountedFileId('roms', sourcePath))
    const hidden = roms.find(({ fileId }) => fileId === getMountedFileId('roms', hiddenPath))
    const chd = roms.find(({ fileName }) => fileName === 'First.chd')
    const playlist = roms.find(({ fileName }) => fileName === 'Game.m3u')
    assert.ok(pbp?.mountedSource && hidden?.mountedSource && chd && playlist?.mountedSource?.playlist)
    const legacyReason = 'The PlayStation PBP is malformed or truncated.'
    const manual = {
      gameBoxartFileIds: 'attachments/alice/legacy-cover.png',
      gameDescription: 'My description',
      gameName: 'My title',
    }
    const identification = {
      ...(await getMountedIdentification(pbp, f.configuration.roms)),
      confidence: 'filename' as const,
    }
    assert.equal(identification.mode, 'name-only')
    assert.equal(identification.md5, undefined)
    await writeFixture(f.storage, manual.gameBoxartFileIds, 'app-owned artwork')
    await f.library
      .update(romTable)
      .set({
        ...manual,
        mountedSource: {
          ...pbp.mountedSource,
          artwork: 'manual',
          identification,
          metadata: 'manual',
          pbpEndPatch: undefined,
          unsupportedReason: legacyReason,
        },
      })
      .where(eq(romTable.id, pbp.id))
    await f.library
      .update(romTable)
      .set({
        mountedSource: { ...hidden.mountedSource, pbpEndPatch: undefined, unsupportedReason: legacyReason },
        status: statusEnum.deleted,
      })
      .where(eq(romTable.id, hidden.id))

    function launch(id: string) {
      const body = new FormData()
      body.set('core', 'pcsx_rearmed')
      body.set('rom', id)
      return f.request('/launch_records', { body, method: 'POST' })
    }

    let failing = true
    let failed = false
    const opened = trackFileHandles(t, (handle, filename) => {
      if (failing && filename === sourceFile) {
        t.mock.method(handle, 'read', function fail() {
          failed = true
          return Promise.reject(new Error('Fixture PBP read interrupted'))
        })
      }
    })
    await expectStatus(f.request('/mounted-library', { method: 'POST' }), 503)
    const stale = await expectStatus(launch(pbp.id), 422)
    assert.deepEqual(await stale.json(), { message: legacyReason })
    assert.ok(failed)
    assert.ok(opened.every(({ closeCalls }) => closeCalls === 1))
    failing = false

    await expectStatus(f.request('/mounted-library', { method: 'POST' }), 200)
    const detail = await expectStatus(f.request(`/roms/${pbp.id}`), 200)
    const refreshed = romResponse.extend({ gameDescription: z.string() }).parse(await detail.json())
    assert.ok(refreshed.mountedSource)
    assert.equal(refreshed.mountedSource.unsupportedReason, undefined)
    assert.deepEqual(refreshed.mountedSource.pbpEndPatch, endPatch)
    assert.equal(refreshed.mountedSource.playlist, undefined)
    assert.equal(refreshed.mountedSource.revision, pbp.mountedSource.revision)
    assert.equal(refreshed.mountedSource.metadata, 'manual')
    assert.equal(refreshed.mountedSource.artwork, 'manual')
    assert.equal(refreshed.id, pbp.id)
    assert.equal(refreshed.fileId, pbp.fileId)
    assert.equal(refreshed.gameName, manual.gameName)
    assert.equal(refreshed.gameDescription, manual.gameDescription)
    assert.equal(refreshed.gameBoxartFileIds, manual.gameBoxartFileIds)
    assert.equal(await readFile(path.join(f.storage, manual.gameBoxartFileIds), 'utf8'), 'app-owned artwork')
    const updated = f.library.select().from(romTable).where(eq(romTable.id, pbp.id)).get()
    assert.ok(updated?.mountedSource)
    assert.deepEqual(updated.mountedSource.identification, identification)
    await f.library
      .update(romTable)
      .set({ mountedSource: { ...updated.mountedSource, pbpEndPatch: undefined } })
      .where(eq(romTable.id, pbp.id))
    await f.mounted.scan()
    const repaired = f.library.select().from(romTable).where(eq(romTable.id, pbp.id)).get()
    assert.deepEqual(repaired?.mountedSource?.pbpEndPatch, endPatch)
    const playback = await f.playback(pbp.id)
    assert.equal(playback.core, 'pcsx_rearmed')
    await expectStatus(launch(pbp.id), 200)
    const launched = f.library.select().from(launchRecordTable).where(eq(launchRecordTable.romId, pbp.id)).get()
    assert.partialDeepStrictEqual(launched, { core: 'pcsx_rearmed', platform: 'psx', romId: pbp.id, userId: 'alice' })
    const stillHidden = f.library.select().from(romTable).where(eq(romTable.id, hidden.id)).get()
    assert.equal(stillHidden?.status, statusEnum.deleted)
    assert.deepEqual(stillHidden?.mountedSource?.pbpEndPatch, endPatch)
    assert.equal(stillHidden?.mountedSource?.unsupportedReason, undefined)
    await expectStatus(f.request(`/roms/${hidden.id}/content`), 404)
    const fileUrl = `/files/${encodeURIComponent(pbp.fileId)}`
    await expectStatus(f.request(fileUrl, {}, ''), 400)
    for (const url of [fileUrl, `/roms/${pbp.id}/content`]) {
      const read = await expectStatus(f.request(url, {}, 'bob'), 200)
      assert.equal(read.headers.get('ETag'), `"${pbp.mountedSource.revision}"`)
      assert.deepEqual(Buffer.from(await read.arrayBuffer()), bytes)
    }
    await expectStatus(launch(chd.id), 200)
    await expectStatus(launch(playlist.id), 200)
    const discUrl = `/roms/${playlist.id}/discs/2?revision=${playlist.mountedSource.playlist.revision}`
    const disc = await expectStatus(f.request(discUrl), 200)
    assert.equal(await disc.text(), 'synthetic second CHD')
    assert.deepEqual(await sourceSnapshot(f.roms), before)
    await rename(sourceFile, `${sourceFile}.old`)
    await symlink(path.join(f.roms, 'PSX/First.chd'), sourceFile)
    await expectStatus(f.request(fileUrl), 503)
    await rm(sourceFile)
    await writeFile(sourceFile, 'replacement PBP')
    await expectStatus(f.request(fileUrl, { method: 'HEAD' }), 409)
    await expectStatus(f.request('/mounted-library', { method: 'POST' }), 200)
    await expectStatus(f.request(fileUrl), 422)
    const replaced = f.library.select().from(romTable).where(eq(romTable.id, pbp.id)).get()
    assert.equal(replaced?.mountedSource?.pbpEndPatch, undefined)
    for (const extension of ['.bin', '.cue', '.iso', '.m3u8']) {
      assert.equal(getMountedFormat('psx', extension)?.supported, false, extension)
    }
    assert.equal(resolveMountedPlatform('shadps4'), undefined)
  })

  await it('keeps unsupported or malformed PBP entries indexed without serving them as PlayStation discs', async (t) => {
    const { bytes, endPatch } = createSyntheticPsxPbp()
    const { bytes: leadInBytes } = createSyntheticPsxPbp({ layout: 'pop-fe' })
    const psar = bytes.readUInt32LE(36)
    const index = psar + 0x40_00
    const leadOut = psar + 0x8_00 + 27
    function variant(edit: (copy: Buffer) => void, source = bytes) {
      const copy = Buffer.from(source)
      edit(copy)
      return copy
    }
    const invalid = {
      badHeader: [Buffer.alloc(60), /does not have a PBP header/u],
      badOffset: [variant((copy) => copy.writeUInt32LE(copy.length + 1, 36)), /malformed or truncated/u],
      badToc: [variant((copy) => copy.fill(0xfa, psar + 0x8_11, psar + 0x8_12)), /invalid disc table/u],
      corruptBlock: [
        variant((copy) => copy.fill(0xff, psar + 0x10_00_00, psar + 0x10_00_01)),
        /unreadable disc blocks/u,
      ],
      discontinuousIndex: [variant((copy) => copy.writeUInt32LE(0, index + 32)), /invalid block range/u],
      earlyTerminator: [
        variant((copy) => copy.fill(0, endPatch.offset - 32, endPatch.offset), leadInBytes),
        /block index is too short/u,
      ],
      greatlyShortenedIndex: [
        variant((copy) => copy.fill(0, index + 2 * 32, endPatch.offset), leadInBytes),
        /block index is too short/u,
      ],
      largeBlock: [variant((copy) => copy.writeUInt32LE(16 * 2352 + 101, index + 4)), /invalid block range/u],
      leadOutAheadOfIndex: [variant((copy) => copy.set([0, 6, 5], leadOut), leadInBytes), /block index is too short/u],
      leadOutBetweenConventions: [
        variant((copy) => copy.set([0, 5, 0x63], leadOut), leadInBytes),
        /block index is too short/u,
      ],
      multiDisc: [variant((copy) => copy.write('PSTITLEIMG', psar)), /Multi-disc PlayStation PBP/u],
      nonDisc: [variant((copy) => copy.write('NotADisc!!', psar)), /does not contain a supported single-disc/u],
      nonzeroPadding: [variant((copy) => copy.writeUInt8(1, endPatch.offset + 8)), /invalid final block index/u],
      nonzeroPaddingAfterTerminator: [
        variant((copy) => copy.writeUInt8(1, endPatch.offset + 32)),
        /invalid final block index/u,
      ],
      protected: [variant((copy) => copy.write('\0PGD', psar + 0x4_00)), /Protected PlayStation PBP/u],
      psp: [
        variant((copy) => {
          copy.write('PSISOIMG0000', 40)
          copy.write('NPUMDIMG', psar)
        }),
        /PSP PBP/u,
      ],
      stored: [createSyntheticPsxPbp({ compressed: false }).bytes, /Uncompressed blocks/u],
      storedWithFlag: [createSyntheticPsxPbp({ compressed: false, layout: 'pop-fe' }).bytes, /Uncompressed blocks/u],
      trackPastLeadOut: [
        variant((copy) => copy.set([0, 4, 0], psar + 0x8_00 + 33), leadInBytes),
        /block index is too short/u,
      ],
      truncated: [leadInBytes.subarray(0, -1), /invalid block range/u],
      wrongEnd: [
        variant((copy) => copy.writeUInt32LE(endPatch.end - 1, endPatch.offset)),
        /invalid final block index/u,
      ],
    } as const
    const explicit = variant((copy) => copy.writeUInt32LE(endPatch.end, endPatch.offset))
    const exactLeadIn = variant((copy) => copy.set([0, 6, 4], leadOut), leadInBytes)
    const f = await fixture(t, {
      ...Object.fromEntries(Object.entries(invalid).map(([name, [pbp]]) => [`roms/PSX/${name}.pbp`, pbp])),
      'roms/nes/Not a PlayStation mount.pbp': bytes,
      'roms/PSX/Exact lead-in.pbp': exactLeadIn,
      'roms/PSX/Explicit end.pbp': explicit,
      'roms/PSX/First.chd': 'standalone CHD',
      'roms/PSX/Good.pbp': bytes,
      'roms/PSX/Mixed.m3u': 'First.chd\nGood.pbp\n',
    })
    const { roms } = await f.list()
    assert.equal(f.mounted.getStatus().unsupported, Object.keys(invalid).length + 2)
    for (const [name, [, reason]] of Object.entries(invalid)) {
      const rom = roms.find(({ fileName }) => fileName === `${name}.pbp`)
      assert.ok(rom?.mountedSource?.unsupportedReason, name)
      assert.match(rom.mountedSource.unsupportedReason, reason, name)
      assert.equal(rom.mountedSource.pbpEndPatch, undefined, name)
      const form = new FormData()
      form.set('core', 'pcsx_rearmed')
      form.set('rom', rom.id)
      await expectStatus(f.request('/launch_records', { body: form, method: 'POST' }), 422)
      await expectStatus(f.request(`/roms/${rom.id}/content`), 422)
    }
    const valid = roms.find(({ fileName }) => fileName === 'Good.pbp')
    assert.ok(valid?.mountedSource)
    assert.equal(valid.mountedSource.unsupportedReason, undefined)
    assert.deepEqual(valid.mountedSource.pbpEndPatch, endPatch)
    const atBoundary = roms.find(({ fileName }) => fileName === 'Exact lead-in.pbp')
    assert.ok(atBoundary?.mountedSource)
    assert.equal(atBoundary.mountedSource.unsupportedReason, undefined)
    assert.deepEqual(atBoundary.mountedSource.pbpEndPatch, endPatch)
    const explicitEnd = roms.find(({ fileName }) => fileName === 'Explicit end.pbp')
    assert.ok(explicitEnd?.mountedSource)
    assert.equal(explicitEnd.mountedSource.unsupportedReason, undefined)
    assert.equal(explicitEnd.mountedSource.pbpEndPatch, undefined)
    const explicitContent = await expectStatus(f.request(`/roms/${explicitEnd.id}/content`), 200)
    assert.deepEqual(Buffer.from(await explicitContent.arrayBuffer()), explicit)
    assert.deepEqual(roms.find(({ fileName }) => fileName === 'Mixed.m3u')?.mountedSource?.playlistIssue, {
      code: 'Format',
      line: 2,
    })
    assert.match(
      roms.find(({ fileName }) => fileName === 'Not a PlayStation mount.pbp')?.mountedSource?.unsupportedReason || '',
      /not supported/u,
    )

    process.env.RETROASSEMBLY_RUN_TIME_SHARED_LIBRARY_ONLY = 'false'
    const upload = new FormData()
    upload.set('platform', 'psx')
    upload.set('file', new File([bytes], 'Good.pbp'))
    const rejectedUpload = await expectStatus(f.request('/roms', { body: upload, method: 'POST' }), 400)
    assert.deepEqual(await rejectedUpload.json(), { message: 'File extension .pbp is not supported for platform psx' })
  })

  await it('patches just the virtual PBP terminator and refuses mismatched revisions or bytes', async (t) => {
    const { bytes, endPatch } = createSyntheticPsxPbp()
    const source = { fileId: getMountedFileId('roms', 'ps1/Fixture.PBP'), patch: endPatch, revision: 'a'.repeat(64) }
    const expected = Buffer.from(bytes)
    expected.writeUInt32LE(endPatch.end, endPatch.offset)
    let responseBytes = bytes
    let etag = `"${source.revision}"`
    const controller = new AbortController()
    t.mock.method(globalThis, 'fetch', function fetchFixture(input, options) {
      assert.ok(String(input).endsWith(`/api/v1/files/${encodeURIComponent(source.fileId)}`))
      assert.equal(options?.signal, controller.signal)
      return Promise.resolve(new Response(responseBytes, { headers: { etag } }))
    })
    const blob = await fetchMountedPbp(source, controller.signal)
    assert.deepEqual(Buffer.from(await blob.arrayBuffer()), expected)
    assert.equal(bytes.readUInt32LE(endPatch.offset), 0)
    etag = `"${'b'.repeat(64)}"`
    await assert.rejects(fetchMountedPbp(source, controller.signal), /unavailable or changed/u)
    etag = `"${source.revision}"`
    responseBytes = expected
    await assert.rejects(fetchMountedPbp(source, controller.signal), /zero-padded terminator/u)
    await assert.rejects(
      fetchMountedPbp({ ...source, patch: { ...endPatch, offset: bytes.length - 4 } }, controller.signal),
      /Invalid mounted PlayStation PBP end offset/u,
    )
  })

  await it('cancels a pending patched PBP download without handing incomplete content to Nostalgist', async (t) => {
    const { endPatch } = createSyntheticPsxPbp()
    const source = { fileId: getMountedFileId('roms', 'ps1/Fixture.PBP'), patch: endPatch, revision: 'a'.repeat(64) }
    const requested = Promise.withResolvers<AbortSignal>()
    t.mock.method(globalThis, 'fetch', function waitForAbort(_input, options) {
      const { signal } = options ?? {}
      assert.ok(signal)
      requested.resolve(signal)
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('Fixture download aborted', 'AbortError')), {
          once: true,
        })
      })
    })
    const preparation = createMountedPbpPreparation(source)
    const playback = preparation.prepare({ core: 'pcsx_rearmed', rom: [] }, 'Fixture.PBP')
    const cancellation = assert.rejects(playback, { name: 'AbortError' })
    const signal = await requested.promise
    preparation.cancel()
    await cancellation
    assert.equal(signal.aborted, true)
  })

  await it('groups only listed ES-DE members, streams the original ZIP and ADZ, and retains private member activity', async (t) => {
    const directory = 'Amiga600/Sets/Signal.m3u'
    const manifest = './Parts/雪.ADZ\n./First.ZiP\nFinal.dms\n'
    const zip = await createSyntheticZip({
      '__MACOSX/._extra.adf': 'hidden',
      'disk/First.AdF': 'first disk',
      'readme.txt': 'synthetic fixture',
    })
    const adz = gzipSync('second disk')
    const f = await fixture(t, {
      [`roms/${directory}/First.ZiP`]: zip,
      [`roms/${directory}/Parts/雪.ADZ`]: adz,
      [`roms/${directory}/Final.dms`]: 'final disk',
      [`roms/${directory}/Bonus.zip`]: 'not listed',
    })
    const initial = await f.list()
    assert.equal(initial.pagination.total, 4)
    const member = initial.roms.find(({ fileName }) => fileName.endsWith('First.ZiP'))
    assert.ok(member?.mountedSource)
    const patch = new FormData()
    patch.set('gameName', 'Kept disk title')
    await expectStatus(f.request(`/roms/${member.id}`, { body: patch, method: 'PATCH' }), 200)
    const headers = { 'Content-Type': 'application/json' }
    await expectStatus(
      f.request('/favorites', { body: JSON.stringify({ romId: member.id }), headers, method: 'POST' }),
      200,
    )
    const created = await expectStatus(
      f.request('/collections', { body: JSON.stringify({ name: 'Disks' }), headers, method: 'POST' }),
      201,
    )
    const collection = z.object({ id: z.string() }).parse(await created.json())
    await expectStatus(f.request(`/collections/${collection.id}/roms/${member.id}`, { method: 'PUT' }), 200)
    const launch = new FormData()
    launch.set('core', 'puae')
    launch.set('rom', member.id)
    await expectStatus(f.request('/launch_records', { body: launch, method: 'POST' }), 200)
    await expectStatus(f.request('/states', playlistSaveForm(member.id, 'manual', { core: 'puae' })), 200)
    await writeFixture(f.roms, `${directory}/Signal.m3u`, manifest)
    const before = await sourceSnapshot(f.roms)
    const zipReads = new Set<string>()
    trackFileHandles(t, function trackZipReads(handle, filename) {
      const name = String(filename)
      if (name.toLowerCase().endsWith('.zip')) {
        const read = handle.read.bind(handle)
        t.mock.method(handle, 'read', async function observe(...args: Parameters<typeof handle.read>) {
          zipReads.add(path.basename(name))
          return await read(...args)
        })
      }
    })
    const scanned = await f.mounted.scan()
    assert.deepEqual([...zipReads], ['First.ZiP'])
    zipReads.clear()
    await f.mounted.scan()
    assert.equal(zipReads.size, 0, 'unchanged archive directories are not re-read')
    assert.deepEqual(scanned.platforms, [{ indexed: 2, platform: 'amiga600', unsupported: 0 }])
    const grouped = await f.list('bob')
    assert.equal(grouped.pagination.total, 2)
    assert.deepEqual(
      grouped.roms.map(({ fileName }) => fileName),
      ['Sets/Signal.m3u/Bonus.zip', 'Sets/Signal.m3u/Signal.m3u'],
    )
    const search = romListResponse.parse(await savedJson(f.request('/roms/search?platform=amiga600&query=Signal')))
    assert.deepEqual(search.roms.map(({ id }) => id).toSorted(), grouped.roms.map(({ id }) => id).toSorted())
    const game = grouped.roms[1]
    assert.ok(game.mountedSource?.playlist)
    const { revision, discs } = game.mountedSource.playlist
    assert.deepEqual(
      discs.map(({ path }) => path),
      ['Parts/雪.ADZ', 'First.ZiP', 'Final.dms'].map((name) => `${directory}/${name}`),
    )
    const descriptor = await expectStatus(f.request(`/roms/${game.id}/content`), 200)
    assert.equal(await descriptor.text(), manifest)
    for (const [index, bytes, extension] of [
      [1, adz, 'ADZ'],
      [2, zip, 'ZiP'],
    ] as const) {
      const response = await expectStatus(
        f.request(`/roms/${game.id}/discs/${index}?revision=${revision}&path=Bonus.zip`, {}, 'bob'),
        200,
      )
      assert.equal(response.headers.get('ETag'), `"${discs[index - 1].revision}"`)
      assert.equal(response.headers.get('Content-Disposition'), `inline; filename="disc-${index}.${extension}"`)
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()), new Uint8Array(bytes))
    }
    const original = romResponse.parse(await savedJson(f.request(`/roms/${member.id}`)))
    assert.equal(original.gameName, 'Kept disk title')
    assert.equal(original.fileId, member.fileId)
    for (const user of ['alice', 'bob']) {
      const favorites = romListResponse.parse(await savedJson(f.request('/fixture/favorites', {}, user)))
      const history = z
        .object({ roms: z.array(z.object({ id: z.string() })) })
        .parse(await savedJson(f.request('/launch_records', {}, user)))
      const lists = await savedJson(f.request(`/collections/for-rom/${member.id}`, {}, user))
      assert.deepEqual(
        favorites.roms.map(({ id }) => id),
        user === 'alice' ? [member.id] : [],
      )
      assert.deepEqual(history.roms, user === 'alice' ? [{ id: member.id }] : [])
      assert.deepEqual(lists, user === 'alice' ? [{ id: collection.id, includesGame: true, name: 'Disks' }] : [])
      const playback = await f.playback(member.id, user)
      assert.equal(Boolean(playback.state), user === 'alice')
    }
    await seedLegacyHiddenRom(f.library, game.id)
    const hidden = await f.list()
    assert.equal(hidden.pagination.total, 4)
    assert.equal(f.mounted.getStatus().indexed, 4)
    await expectStatus(f.request(`/mounted-library/hidden/${game.id}/restore`, { method: 'POST' }), 200)
    assert.equal(f.mounted.getStatus().indexed, 2)
    const second = `/roms/${game.id}/discs/2?revision=${revision}`
    await seedLegacyHiddenRom(f.library, member.id)
    await expectStatus(f.request(second), 404)
    await expectStatus(f.request(`/mounted-library/hidden/${member.id}/restore`, { method: 'POST' }), 200)
    assert.deepEqual(await sourceSnapshot(f.roms), before)
    await writeFixture(
      f.roms,
      member.mountedSource.path,
      await createSyntheticZip({ 'one.adf': 'one', 'two.adf': 'two' }),
    )
    await expectStatus(f.request(second), 409)
    const changed = await f.mounted.scan()
    assert.equal(changed.indexed, 5)
    const invalid = romResponse.parse(await savedJson(f.request(`/roms/${game.id}`)))
    assert.deepEqual(invalid.mountedSource?.playlistIssue, { code: 'Format', line: 2 })
    const ungrouped = await f.list()
    assert.equal(ungrouped.roms.find(({ id }) => id === member.id)?.gameName, 'Kept disk title')
    await expectStatus(f.request(second), 404)
  })

  await it('infers a numeric ES-DE set without writing a descriptor and revalidates the entire set before use', async (t) => {
    const directory = 'amiga1200/Nested/Relay.m3u'
    const descriptor = `${directory}/Relay.m3u`
    const names = Array.from(
      { length: 10 },
      (_, index) => `Relay (1991)(Studio)(Disk ${index + 1} of 10)[cr Group].zip`,
    )
    const files: Record<string, Uint8Array> = {}
    for (const name of names) {
      files[`roms/${directory}/${name}`] = await createSyntheticZip({ 'game.adf': name })
    }
    const f = await fixture(t, files)
    const before = await sourceSnapshot(f.roms)
    const initial = await f.list()
    assert.equal(initial.pagination.total, 1)
    const [game] = initial.roms
    assert.equal(game.fileId, getMountedFileId('roms', descriptor))
    assert.equal(game.fileName, 'Nested/Relay.m3u/Relay.m3u')
    assert.ok(game.mountedSource?.playlist?.inferred)
    const { discs, revision } = game.mountedSource.playlist
    assert.deepEqual(
      discs.map(({ path }) => path),
      names.map((name) => `${directory}/${name}`),
    )
    const content = `/roms/${game.id}/content`
    const disc = `/roms/${game.id}/discs/1?revision=${revision}`
    const restore = `/mounted-library/hidden/${game.id}/restore`
    const fileUrl = `/files/${encodeURIComponent(game.fileId)}`
    const binding = { core: 'puae', disc: '10', revision }
    for (const url of [content, fileUrl]) {
      const response = await expectStatus(f.request(url, {}, 'bob'), 200)
      assert.equal(response.headers.get('ETag'), `"${game.mountedSource.revision}"`)
      assert.equal(await response.text(), `${names.join('\n')}\n`)
    }
    const response = await expectStatus(f.request(`/roms/${game.id}/discs/10?revision=${revision}`), 200)
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), files[`roms/${directory}/${names[9]}`])
    await expectStatus(f.request('/states', playlistSaveForm(game.id, 'manual', binding)), 200)
    const patch = new FormData()
    patch.set('gameName', 'My Relay')
    await expectStatus(f.request(`/roms/${game.id}`, { body: patch, method: 'PATCH' }), 200)
    await f.mounted.scan()
    const row = f.library.select().from(romTable).where(eq(romTable.id, game.id)).get()
    assert.ok(row?.mountedSource)
    assert.equal(row.mountedSource.playlist?.revision, revision)
    const identity = await getMountedIdentification(row, f.configuration.roms)
    assert.equal(identity.name, 'Relay.m3u')
    assert.equal(identity.mode, 'name-only')
    await seedLegacyHiddenRom(f.library, game.id)
    const hidden = await f.list()
    assert.equal(hidden.pagination.total, 10)
    await expectStatus(f.request(content), 404)
    await expectStatus(f.request(restore, { method: 'POST' }), 200)
    assert.equal(f.mounted.getStatus().indexed, 1)
    const member = f.library
      .select()
      .from(romTable)
      .where(eq(romTable.fileId, getMountedFileId('roms', discs[9].path)))
      .get()
    assert.ok(member)
    await seedLegacyHiddenRom(f.library, member.id)
    await expectStatus(f.request(disc), 404)
    await expectStatus(f.request(fileUrl), 404)
    await expectStatus(f.request(`/mounted-library/hidden/${member.id}/restore`, { method: 'POST' }), 200)
    assert.deepEqual(await sourceSnapshot(f.roms), before)
    await writeFixture(f.roms, discs[9].path, await createSyntheticZip({ 'new.adf': 'replacement' }))
    await expectStatus(f.request(disc), 409)
    await expectStatus(f.request(content), 409)
    await expectStatus(f.request('/states', playlistSaveForm(game.id, 'manual', binding)), 409)
    await f.mounted.scan()
    const {
      roms: [updated],
    } = await f.list()
    assert.equal(updated.id, game.id)
    assert.equal(updated.gameName, 'My Relay')
    assert.ok(updated.mountedSource?.playlist)
    assert.notEqual(updated.mountedSource.revision, game.mountedSource.revision)
    assert.notEqual(updated.mountedSource.playlist.revision, revision)
    const stale = await f.playback(game.id)
    assert.equal(stale.state, undefined)
    assert.equal(f.library.select().from(stateTable).all().length, 1)
    await expectStatus(f.request(disc), 409)
    const mounted = enableFixtureMetadata(f)
    t.mock.method(globalThis, 'fetch', (input: Parameters<typeof fetch>[0]) => {
      assert.equal(
        getFetchUrl(input).origin,
        'https://raw.githubusercontent.com',
        'never send the private title to a cover host',
      )
      return Promise.resolve(
        new Response(syntheticCatalog('nes'), { headers: { 'Content-Type': 'application/octet-stream' } }),
      )
    })
    const artwork = `/roms/${game.id}/retry-artwork`
    assert.deepEqual(await savedJson(f.request(artwork, { method: 'POST' })), { artwork: 'no-title' })
    const extra = `${directory}/Extra.adf`
    await writeFixture(f.roms, extra, 'another disk')
    await expectStatus(f.request(content), 409)
    await expectStatus(f.request(artwork, { method: 'POST' }), 409)
    await seedLegacyHiddenRom(f.library, game.id)
    await expectStatus(f.request(restore, { method: 'POST' }), 409)
    await mounted.scan()
    const added = await f.list()
    assert.equal(added.pagination.total, 11)
    await rm(path.join(f.roms, extra))
    await mounted.scan()
    await expectStatus(f.request(restore, { method: 'POST' }), 200)
    await rm(path.join(f.roms, discs[9].path))
    await expectStatus(f.request(content), 503)
    await mounted.scan()
    await expectStatus(f.request(content), 404)
    const removed = await f.list()
    assert.equal(removed.pagination.total, 9)
    await writeFixture(f.roms, discs[9].path, files[`roms/${discs[9].path}`])
    await mounted.scan()
    await writeFixture(f.roms, descriptor, '../missing.adf')
    await expectStatus(f.request(content), 409)
    await mounted.scan()
    const broken = await f.list()
    assert.equal(broken.pagination.total, 11)
    assert.deepEqual(broken.roms.find(({ id }) => id === game.id)?.mountedSource?.playlistIssue, {
      code: 'Path',
      line: 1,
    })
    const actual = `${names[9]}\n${names[0]}\n`
    await writeFixture(f.roms, descriptor, actual)
    await mounted.scan()
    const explicit = await f.list()
    assert.equal(explicit.pagination.total, 9)
    const fixed = explicit.roms.find(({ id }) => id === game.id)
    assert.equal(fixed?.gameName, 'My Relay')
    assert.equal(fixed?.mountedSource?.playlist?.inferred, undefined)
    assert.deepEqual(
      fixed?.mountedSource?.playlist?.discs.map(({ path }) => path),
      [discs[9].path, discs[0].path],
    )
    const actualContent = await expectStatus(f.request(content), 200)
    assert.equal(await actualContent.text(), actual)
  })

  await it('leaves ambiguous, incomplete or unsafe Amiga folders independent and never groups loose manifests', async (t) => {
    const files: Record<string, string | Uint8Array> = {}
    const sets = {
      'Blocked.m3u': ['Set (Disk 1 of 2).adf', 'Set (Disk 2 of 2).adf'],
      'Duplicate.m3u': ['Set (Disk 1 of 2).adf', 'Set (Disk 1 of 2).adz'],
      'Gap.m3u': ['Set (Disk 1 of 3).adf', 'Set (Disk 3 of 3).adf'],
      'Many.m3u': Array.from({ length: 21 }, (_, index) => `Set (Disk ${index + 1} of 21).adf`),
      'Mixed.m3u': ['Set (Disk 1 of 2).adf', 'Set (Disk 2 of 2).adf', 'Extra.hdf'],
      Ordinary: ['Set (Disk 1 of 2).adf', 'Set (Disk 2 of 2).adf'],
      'Titles.m3u': ['Set (Disk 1 of 2).adf', 'Other (Disk 2 of 2).adf'],
      'Totals.m3u': ['Set (Disk 1 of 2).adf', 'Set (Disk 2 of 3).adf'],
      'Unlabelled.m3u': ['Set 1.adf', 'Set 2.adf'],
      'Versions.m3u': ['Set (Disk 1 of 2)[a].adf', 'Set (Disk 2 of 2)[b].adf'],
    }
    for (const [folder, names] of Object.entries(sets)) {
      for (const name of names) {
        files[`roms/amiga/${folder}/${name}`] = name
      }
    }
    files['roms/amiga/Ordinary/Set.m3u'] = sets.Ordinary.join('\n')
    const bad = {
      CD: { 'Set.iso': 'data' },
      Conflict: { 'DISK.adf/notes.txt': 'not a directory' },
      Hardfile: { 'Set.hdf': 'data' },
      Multiple: { 'Other.ADF': 'another disk' },
      Nested: { 'Set.zip': 'data' },
      Preservation: { 'Set.ipf': 'data' },
      WHD: { 'Set.slave': 'loader' },
    }
    for (const [folder, entries] of Object.entries(bad)) {
      const prefix = `roms/amiga/${folder}.m3u`
      files[`${prefix}/First.adf`] = 'first'
      files[`${prefix}/Mixed.zip`] = await createSyntheticZip({ 'Disk.adf': 'one', ...entries })
      files[`${prefix}/${folder}.m3u`] = 'First.adf\nMixed.zip'
    }
    const unsafe = Buffer.from(await createSyntheticZip({ 'safe.adf': 'synthetic disk' }))
    for (const offset of [unsafe.indexOf('safe.adf'), unsafe.lastIndexOf('safe.adf')]) {
      assert.ok(offset >= 0)
      unsafe.write('../x.adf', offset)
    }
    files['roms/amiga/Unsafe.m3u/First.adf'] = 'first'
    files['roms/amiga/Unsafe.m3u/Mixed.zip'] = unsafe
    files['roms/amiga/Unsafe.m3u/Unsafe.m3u'] = 'First.adf\nMixed.zip'
    const f = await fixture(t, files)
    await symlink(path.join(f.roms, 'amiga/Ordinary/Set.m3u'), path.join(f.roms, 'amiga/Blocked.m3u/Blocked.m3u'))
    const stats = await f.mounted.scan()
    assert.equal(stats.indexed, Object.keys(files).length)
    assert.equal(stats.unsupported, Object.keys(bad).length + 1)
    const { roms } = await f.list()
    assert.deepEqual(
      roms.filter(({ mountedSource }) => mountedSource?.playlist).map(({ fileName }) => fileName),
      ['Ordinary/Set.m3u'],
    )
    for (const folder of [...Object.keys(bad), 'Unsafe']) {
      const invalid = roms.find(({ fileName }) => fileName === `${folder}.m3u/${folder}.m3u`)
      assert.deepEqual(invalid?.mountedSource?.playlistIssue, { code: 'Format', line: 2 })
    }
  })

  await it('accepts two to twenty distinct local floppies in a mounted Amiga playlist', async (t) => {
    const invalid = {
      archive: ['Install.zip', 'Format'],
      case: ['Parts/1.adf', 'Missing'],
      chd: ['First.chd', 'Format'],
      duplicate: ['Parts/0.ADF', 'Duplicate'],
      hardlink: ['Same.adf', 'Duplicate'],
      installed: ['Install.lha', 'Format'],
      linked: ['Link.adf', 'Missing'],
      nested: ['Valid.M3U', 'Format'],
      outside: ['../Elsewhere.adf', 'Path'],
      prefixedOutside: ['./../Elsewhere.adf', 'Path'],
      url: ['https://fixture.invalid/File.adf', 'Path'],
    } as const
    const disks = Array.from({ length: 21 }, (_, index) => `Parts/${index}.ADF`)
    const f = await fixture(t, {
      ...Object.fromEntries(disks.map((name) => [`roms/Amiga1200/Set/${name}`, name])),
      ...Object.fromEntries(
        Object.entries(invalid).map(([name, [line]]) => [`roms/Amiga1200/Set/${name}.m3u`, `Parts/0.ADF\n${line}\n`]),
      ),
      'roms/Amiga1200/Elsewhere.adf': 'outside playlist folder',
      'roms/Amiga1200/Set/Install.lha': 'intact LHA',
      'roms/Amiga1200/Set/Install.zip': 'intact ZIP',
      'roms/Amiga1200/Set/One.m3u': 'Parts/0.ADF',
      'roms/Amiga1200/Set/Too many.m3u': disks.join('\n'),
      'roms/Amiga1200/Set/Valid.M3U': `\uFEFF#EXTM3U\r\n\r\n${disks.slice(0, 20).join('\r\n')}`,
      'roms/ps1/Not ADF.m3u': 'First.adf\nSecond.adf',
    })
    const folder = path.join(f.roms, 'Amiga1200/Set')
    await link(path.join(folder, disks[0]), path.join(folder, 'Same.adf'))
    await symlink(path.join(folder, disks[1]), path.join(folder, 'Link.adf'))
    const before = await sourceSnapshot(f.roms)
    await f.mounted.scan()
    const rows = f.library.select().from(romTable).all()
    const valid = rows.find(({ fileName }) => fileName === 'Set/Valid.M3U')
    assert.ok(valid?.mountedSource?.playlist)
    assert.deepEqual(
      valid.mountedSource.playlist.discs.map(({ path }) => path),
      disks.slice(0, 20).map((name) => `Amiga1200/Set/${name}`),
    )
    const identity = await getMountedIdentification(valid, f.configuration.roms)
    assert.equal(identity.mode, 'name-only')
    assert.equal(identity.name, 'Valid.M3U')
    assert.equal(identity.md5, undefined)
    await f.library
      .update(romTable)
      .set({
        gameName: 'My playlist',
        mountedSource: {
          ...valid.mountedSource,
          identification: identity,
          metadata: 'manual',
          playlist: undefined,
          unsupportedReason: 'Previously unsupported playlist',
        },
      })
      .where(eq(romTable.id, valid.id))
    await f.mounted.scan()
    const upgraded = f.library.select().from(romTable).where(eq(romTable.id, valid.id)).get()
    assert.equal(upgraded?.gameName, 'My playlist')
    assert.deepEqual(upgraded?.mountedSource?.identification, identity)
    assert.deepEqual(upgraded?.mountedSource?.playlist, valid.mountedSource.playlist)
    assert.equal(upgraded?.mountedSource?.unsupportedReason, undefined)
    assert.equal(rows.filter(({ mountedSource }) => mountedSource?.playlist).length, 1)
    assert.equal(rows.filter(({ fileName }) => fileName.startsWith('Set/Parts/')).length, 21)
    for (const [name, [, code]] of Object.entries(invalid)) {
      const row = rows.find(({ fileName }) => fileName === `Set/${name}.m3u`)
      assert.ok(row?.mountedSource?.unsupportedReason, name)
      assert.deepEqual(row.mountedSource.playlistIssue, { code, line: 2 }, name)
      assert.doesNotMatch(row.mountedSource.unsupportedReason, /chd/iu)
      await expectStatus(f.request(`/roms/${row.id}/discs/1?revision=${valid.mountedSource.playlist.revision}`), 404)
    }
    const single = rows.find(({ fileName }) => fileName === 'Set/One.m3u')
    assert.ok(single)
    assert.match(single.mountedSource?.unsupportedReason || '', /at least two different ADF/u)
    const excess = rows.find(({ fileName }) => fileName === 'Set/Too many.m3u')
    assert.match(excess?.mountedSource?.unsupportedReason || '', /at most 20 ADF/u)
    const { revision } = valid.mountedSource.playlist
    const lastDisc = await expectStatus(f.request(`/roms/${valid.id}/discs/20?revision=${revision}`), 200)
    assert.equal(await lastDisc.text(), disks[19])
    await expectStatus(f.request(`/roms/${valid.id}/discs/21?revision=${revision}`), 400)
    const lastSave = await savedJson(
      f.request('/states', playlistSaveForm(valid.id, 'manual', { core: 'puae', disc: '20', revision })),
    )
    assert.deepEqual(z.object({ playlist: playlistBinding }).parse(lastSave).playlist, { disc: 20, revision })
    await expectStatus(
      f.request('/states', playlistSaveForm(valid.id, 'manual', { core: 'puae', disc: '21', revision })),
      400,
    )
    const psx = rows.find(({ platform }) => platform === 'psx')
    assert.match(psx?.mountedSource?.unsupportedReason || '', /only \.chd/u)
    await expectStatus(f.request('/states', playlistSaveForm(single.id, 'manual', { core: 'puae' })), 409)
    const launch = new FormData()
    launch.set('core', 'puae')
    launch.set('rom', single.id)
    await expectStatus(f.request('/launch_records', { body: launch, method: 'POST' }), 422)
    process.env.RETROASSEMBLY_RUN_TIME_SHARED_LIBRARY_ONLY = 'false'
    const upload = new FormData()
    upload.set('file', new File([disks.join('\n')], 'Upload.m3u'))
    upload.set('platform', 'amiga')
    const rejected = await expectStatus(f.request('/roms', { body: upload, method: 'POST' }), 400)
    assert.deepEqual(await rejected.json(), { message: 'File extension .m3u is not supported for platform amiga' })
    assert.deepEqual(await sourceSnapshot(f.roms), before)
  })

  await it('delivers ordered mounted ADFs and keeps PUAE playlist states private and revision-bound', async (t) => {
    const descriptor = 'Parts/Two.AdF\nOne.adf\n'
    const f = await fixture(t, {
      'roms/amiga/One.adf': 'one',
      'roms/amiga/Parts/Two.AdF': 'disk two',
      'roms/amiga/Signal.m3u': descriptor,
      'roms/amiga500/One.adf': 'different system folder',
    })
    const before = await sourceSnapshot(f.roms)
    const { roms } = await f.list()
    const game = roms.find(({ fileName }) => fileName === 'Signal.m3u')
    const standalone = roms.find(({ mountedSource }) => mountedSource?.path === 'amiga/One.adf')
    assert.ok(game?.mountedSource?.playlist && standalone?.mountedSource)
    const { revision } = game.mountedSource.playlist
    const { id } = game
    const binding = { core: 'puae', disc: '2', revision }
    function url(index: number) {
      return `/roms/${id}/discs/${index}?revision=${revision}`
    }
    function save(type: 'manual' | 'auto') {
      return f.request('/states', playlistSaveForm(id, type, binding))
    }

    await expectStatus(f.request(url(1), {}, ''), 400)
    await expectStatus(f.request(url(3)), 404)
    await expectStatus(f.request(`/roms/${standalone.id}/discs/1?revision=${revision}`), 404)
    const first = await expectStatus(f.request(`${url(1)}&path=One.adf`), 200)
    assert.equal(await first.text(), 'disk two')
    const head = await expectStatus(f.request(url(2), { method: 'HEAD' }, 'bob'), 200)
    assert.equal(head.headers.get('ETag'), `"${standalone.mountedSource.revision}"`)
    assert.equal(head.headers.get('Content-Length'), '3')
    assert.equal(head.headers.get('Cache-Control'), 'private, no-store')
    assert.equal(await head.text(), '')
    const second = await expectStatus(f.request(url(2), {}, 'bob'), 200)
    assert.equal(await second.text(), 'one')
    await expectStatus(f.request('/states', playlistSaveForm(id, 'manual', { ...binding, core: 'pcsx_rearmed' })), 409)
    await expectStatus(f.request('/states', playlistSaveForm(id, 'manual', { core: 'puae' })), 409)
    await expectStatus(f.request('/states', playlistSaveForm(standalone.id, 'manual', binding)), 409)
    for (const type of ['auto', 'manual'] as const) {
      const response = await expectStatus(save(type), 200)
      const saved = z
        .object({ fileId: z.string(), playlist: playlistBinding, thumbnailFileId: z.string() })
        .parse(await response.json())
      assert.deepEqual(saved.playlist, { disc: 2, revision })
      for (const fileId of [saved.fileId, saved.thumbnailFileId]) {
        await expectStatus(f.request(`/files/${encodeURIComponent(fileId)}`, {}, 'bob'), 404)
      }
    }
    const [owner, other, individual] = await Promise.all([
      f.playback(id),
      f.playback(id, 'bob'),
      f.playback(standalone.id),
    ])
    assert.deepEqual(owner.state?.playlist, { disc: 2, revision })
    assert.equal(other.state, undefined)
    assert.equal(individual.state, undefined)
    for (const hiddenId of [id, standalone.id]) {
      await seedLegacyHiddenRom(f.library, hiddenId)
      await expectStatus(f.request(url(2), {}, 'bob'), 404)
      await expectStatus(save('manual'), 404)
      await expectStatus(f.request(`/mounted-library/hidden/${hiddenId}/restore`, { method: 'POST' }), 200)
    }
    assert.deepEqual(await sourceSnapshot(f.roms), before)
    const filename = path.join(f.roms, standalone.mountedSource.path)
    await writeFile(filename, 'replacement ADF')
    await expectStatus(f.request(url(2)), 409)
    await expectStatus(save('auto'), 409)
    await f.mounted.scan()
    await expectStatus(f.request(url(1)), 409)
    await expectStatus(save('manual'), 409)
    const stale = await f.playback(id)
    assert.equal(stale.state, undefined)
    assert.equal(f.library.select().from(stateTable).all().length, 2)
    const afterScan = await f.list()
    const updated = afterScan.roms.find((row) => row.id === id)?.mountedSource
    assert.ok(updated?.playlist)
    assert.notEqual(updated.playlist.revision, revision)
    const refreshed = `/roms/${id}/discs/2?revision=${updated.playlist.revision}`
    await rm(filename)
    await expectStatus(f.request(refreshed), 503)
    await f.mounted.scan()
    await expectStatus(f.request(refreshed), 404)
    const afterRemoval = await f.list()
    const broken = afterRemoval.roms.find((row) => row.id === id)?.mountedSource
    assert.deepEqual(broken?.playlistIssue, { code: 'Missing', line: 2 })
    assert.equal(await readFile(path.join(f.roms, game.mountedSource.path), 'utf8'), descriptor)
  })

  await it('indexes only bounded, case-exact local CHD playlists without absorbing standalone rows', async (t) => {
    const invalid = {
      absolute: ['/media/Disc.chd', /relative, unescaped/u],
      backslash: [String.raw`Parts\Second.CHD`, /relative, unescaped/u],
      case: ['parts/Second.CHD', /exact filename, case/u],
      duplicate: ['First.chd', /duplicate disc/u],
      encoded: ['%252e%252e/Outside.chd', /relative, unescaped/u],
      missing: ['Missing.chd', /CHD not found/u],
      mixed: ['Second.cue', /only .chd/u],
      nested: ['Valid.m3u', /only .chd/u],
      otherSystem: ['../../psx/Outside.chd', /relative, unescaped/u],
      symlink: ['Link.chd', /links are not allowed/u],
      url: ['https://fixture.invalid/Second.chd', /relative, unescaped/u],
    } as const
    const f = await fixture(t, {
      'roms/nes/Not a PSX playlist.m3u': 'First.chd\nParts/Second.CHD\n',
      'roms/ps1/Campaign/Bad UTF-8.m3u': Uint8Array.of(0xff),
      'roms/ps1/Campaign/First.chd': 'independent disc one',
      'roms/ps1/Campaign/Large.m3u': '#'.padEnd(mountedPlaylistMaxBytes + 1, ' '),
      'roms/ps1/Campaign/One disc.m3u': 'First.chd\n',
      'roms/ps1/Campaign/Parts/Second.CHD': 'independent disc two',
      'roms/ps1/Campaign/Valid.m3u': '\uFEFF#EXTM3U\r\nParts/Second.CHD\r\n\r\n# Play order\r\nFirst.chd\n',
      'roms/psx/Outside.chd': 'different root',
      'roms/psx/Primary.m3u': 'Outside.chd\nSecond.chd\n',
      'roms/psx/Second.chd': 'second primary disc',
      ...Object.fromEntries(
        Object.entries(invalid).map(([name, [line]]) => [`roms/ps1/Campaign/${name}.m3u`, `First.chd\n${line}\n`]),
      ),
      ...Object.fromEntries(
        Array.from({ length: 9 }, (_, i) => [`roms/ps1/Campaign/Parts/Limited ${i}.chd`, `Disc ${i}`]),
      ),
      'roms/ps1/Campaign/Too many.m3u': Array.from({ length: 9 }, (_, i) => `Parts/Limited ${i}.chd`).join('\n'),
    })
    const [missing] = await f.library
      .select()
      .from(romTable)
      .where(eq(romTable.fileId, getMountedFileId('roms', 'ps1/Campaign/missing.m3u')))
    assert.ok(missing.mountedSource)
    await f.library
      .update(romTable)
      .set({ mountedSource: { ...missing.mountedSource, playlistIssue: undefined } })
      .where(eq(romTable.id, missing.id))
    await symlink(path.join(f.roms, 'psx/Outside.chd'), path.join(f.roms, 'ps1/Campaign/Link.chd'))
    const before = await sourceSnapshot(f.roms)
    const scanned = await f.mounted.scan()
    assert.equal(scanned.unsupported, Object.keys(invalid).length + 5)
    const { roms } = await f.list()
    const valid = roms.find(({ fileName }) => fileName === 'Campaign/Valid.m3u')
    assert.ok(valid?.mountedSource?.playlist)
    assert.deepEqual(
      valid.mountedSource.playlist.discs.map(({ path }) => path),
      ['ps1/Campaign/Parts/Second.CHD', 'ps1/Campaign/First.chd'],
    )
    assert.equal(roms.find(({ fileName }) => fileName === 'Primary.m3u')?.mountedSource?.playlist?.discs.length, 2)
    for (const [name, [, reason]] of Object.entries(invalid)) {
      const source = roms.find(({ fileName }) => fileName === `Campaign/${name}.m3u`)?.mountedSource
      assert.match(source?.unsupportedReason || '', reason, name)
      assert.equal(source?.playlist, undefined, name)
    }
    const missingDisc = roms.find(({ id }) => id === missing.id)?.mountedSource
    assert.deepEqual(missingDisc?.playlistIssue, { code: 'Missing', line: 2 })
    for (const [name, reason] of [
      ['Campaign/Bad UTF-8.m3u', /UTF-8/u],
      ['Campaign/Large.m3u', /64 KiB/u],
      ['Campaign/One disc.m3u', /at least two/u],
      ['Campaign/Too many.m3u', /at most 8/u],
      ['Not a PSX playlist.m3u', /not supported/u],
    ] as const) {
      const rom = roms.find(({ fileName }) => fileName === name)
      assert.ok(rom)
      assert.match(rom.mountedSource?.unsupportedReason || '', reason)
      await expectStatus(f.request(`/roms/${rom.id}/discs/1?revision=${valid.mountedSource.playlist.revision}`), 404)
    }
    const standalone = roms.find(({ fileName }) => fileName === 'Campaign/Parts/Second.CHD')
    assert.ok(standalone && !standalone.mountedSource?.unsupportedReason)
    const read = await expectStatus(f.request(`/files/${encodeURIComponent(standalone.fileId)}`), 200)
    assert.equal(await read.text(), 'independent disc two')
    assert.deepEqual(await sourceSnapshot(f.roms), before)
  })

  await it('streams only indexed playlist parts and revalidates visibility, dependencies and the descriptor', async (t) => {
    const second = 'second'.repeat(60_000)
    const f = await fixture(t, {
      'roms/psx/Series/First.chd': 'first',
      'roms/psx/Series/Second.chd': second,
      'roms/psx/Series/Series.m3u': 'First.chd\nSecond.chd\n',
    })
    const initial = await f.list()
    const game = initial.roms.find(({ fileName }) => fileName.endsWith('.m3u'))
    assert.ok(game?.mountedSource?.playlist)
    const original = game.mountedSource
    const gameId = game.id
    function url(index: number, revision = original.playlist?.revision) {
      return `/roms/${gameId}/discs/${index}?revision=${revision}`
    }
    await expectStatus(f.request(url(1), {}, ''), 400)
    await expectStatus(f.request(url(0)), 400)
    await expectStatus(f.request(url(3)), 404)
    await expectStatus(f.request(url(1, '../Outside.chd')), 400)
    const head = await expectStatus(f.request(url(2), { method: 'HEAD' }, 'bob'), 200)
    assert.equal(head.headers.get('Cache-Control'), 'private, no-store')
    assert.equal(head.headers.get('Content-Length'), String(second.length))
    assert.equal(await head.text(), '')
    const data = await expectStatus(f.request(`${url(1)}&path=Outside.chd`), 200)
    assert.equal(await data.text(), 'first')
    const abort = new AbortController()
    const streaming = await f.request(url(2), { signal: abort.signal })
    assert.equal(streaming.status, 200)
    assert.ok(streaming.body)
    const reader = streaming.body.getReader()
    const firstChunk = await reader.read()
    assert.equal(firstChunk.done, false)
    abort.abort()
    await assert.rejects(reader.read(), { name: 'AbortError' })

    await seedLegacyHiddenRom(f.library, game.id)
    await expectStatus(f.request(url(1), {}, 'bob'), 404)
    const restore = `/mounted-library/hidden/${game.id}/restore`
    await expectStatus(f.request(restore, { method: 'POST' }), 200)
    process.env.RETROASSEMBLY_RUN_TIME_ENABLE_SHARED_ROM_LIBRARY = 'false'
    await expectStatus(f.request(url(1)), 404)
    process.env.RETROASSEMBLY_RUN_TIME_ENABLE_SHARED_ROM_LIBRARY = 'true'

    const secondFile = path.join(f.roms, 'psx/Series/Second.chd')
    await rename(secondFile, `${secondFile}.old`)
    await symlink(path.join(f.roms, 'psx/Series/First.chd'), secondFile)
    await expectStatus(f.request(url(2)), 503)
    await rm(secondFile)
    await writeFile(secondFile, 'replacement')
    await expectStatus(f.request(url(2), { method: 'HEAD' }), 409)

    const incomplete = path.join(f.roms, 'psx/zzz')
    await mkdir(incomplete)
    const readDirectory = fs.readdir
    const interruptedTraversal = t.mock.method(
      fs,
      'readdir',
      async function read(...args: Parameters<typeof readDirectory>) {
        if (args[0] === incomplete) {
          throw new Error('Fixture traversal interrupted')
        }
        return await readDirectory(...args)
      },
    )
    syncBuiltinESMExports()
    try {
      await assert.rejects(f.mounted.scan(), /Fixture traversal interrupted/u)
      const afterFailure = await f.list()
      assert.deepEqual(afterFailure.roms.find(({ id }) => id === game.id)?.mountedSource?.playlist, original.playlist)
      await expectStatus(f.request(url(2)), 409)
    } finally {
      interruptedTraversal.mock.restore()
      syncBuiltinESMExports()
      await rmdir(incomplete)
    }

    await f.mounted.scan()
    const afterScan = await f.list()
    const refreshed = afterScan.roms.find(({ id }) => id === game.id)?.mountedSource
    assert.ok(refreshed?.playlist)
    assert.equal(refreshed.revision, original.revision)
    assert.notEqual(refreshed.playlist.revision, original.playlist?.revision)
    await expectStatus(f.request(url(1)), 409)
    const updated = await expectStatus(f.request(url(2, refreshed.playlist.revision)), 200)
    assert.equal(await updated.text(), 'replacement')

    await writeFile(path.join(f.roms, original.path), 'Second.chd\nFirst.chd\n')
    await expectStatus(f.request(url(1, refreshed.playlist.revision)), 409)
    await rm(path.join(f.roms, original.path))
    await expectStatus(f.request(url(1, refreshed.playlist.revision)), 503)
    await f.mounted.scan()
    await expectStatus(f.request(url(1, refreshed.playlist.revision)), 404)
  })

  await it('keeps playlist saves private and resumes only on their indexed revision and disc', async (t) => {
    const f = await fixture(t, {
      'roms/psx/First.chd': 'first',
      'roms/psx/Second.chd': 'second',
      'roms/psx/Test.m3u': 'First.chd\nSecond.chd\n',
    })
    const { roms } = await f.list()
    const game = roms.find(({ fileName }) => fileName === 'Test.m3u')
    const standalone = roms.find(({ fileName }) => fileName === 'Second.chd')
    assert.ok(game?.mountedSource?.playlist && standalone)
    const { revision } = game.mountedSource.playlist
    const legacyRevision = createHash('sha256')
      .update(JSON.stringify(['mounted-psx-m3u-v1', game.mountedSource.revision, game.mountedSource.playlist.discs]))
      .digest('hex')
    const legacyDisc = await expectStatus(f.request(`/roms/${game.id}/discs/1?revision=${legacyRevision}`), 200)
    assert.equal(await legacyDisc.text(), 'first')
    await expectStatus(f.request(`/roms/${game.id}/discs/9?revision=${revision}`), 400)
    await expectStatus(f.request('/states', playlistSaveForm(game.id, 'manual', { disc: '9', revision })), 400)
    await expectStatus(
      f.request('/states', playlistSaveForm(game.id, 'manual', { core: 'puae', disc: '1', revision })),
      409,
    )
    await expectStatus(f.request('/states', playlistSaveForm(game.id, 'manual')), 409)
    await expectStatus(f.request('/states', playlistSaveForm(game.id, 'manual', { disc: '3', revision })), 409)
    await expectStatus(f.request('/states', playlistSaveForm(standalone.id, 'manual', { disc: '2', revision })), 409)
    const single = await expectStatus(f.request('/states', playlistSaveForm(standalone.id, 'manual')), 200)
    assert.equal(z.object({ playlist: z.null() }).parse(await single.json()).playlist, null)
    for (const type of ['manual', 'auto'] as const) {
      const result = await expectStatus(
        f.request('/states', playlistSaveForm(game.id, type, { disc: '2', revision })),
        200,
      )
      const saved = z.object({ fileId: z.string(), playlist: playlistBinding }).parse(await result.json())
      assert.deepEqual(saved.playlist, { disc: 2, revision })
      await expectStatus(f.request(`/files/${encodeURIComponent(saved.fileId)}`, {}, 'bob'), 404)
    }
    const playback = await f.playback(game.id)
    const otherPlayback = await f.playback(game.id, 'bob')
    assert.deepEqual(playback.state?.playlist, { disc: 2, revision })
    assert.equal(otherPlayback.state, undefined)
    const patch = new FormData()
    patch.set('gameName', 'Manual playlist title')
    await expectStatus(f.request(`/roms/${game.id}`, { body: patch, method: 'PATCH' }), 200)
    await writeFile(path.join(f.roms, 'psx/Test.m3u'), 'Second.chd\nFirst.chd\n')
    await expectStatus(f.request('/states', playlistSaveForm(game.id, 'auto', { disc: '2', revision })), 409)
    await f.mounted.scan()
    await expectStatus(f.request('/states', playlistSaveForm(game.id, 'manual', { disc: '2', revision })), 409)
    const stale = await f.playback(game.id)
    const rescanned = await f.list()
    assert.equal(stale.state, undefined)
    assert.equal(rescanned.roms.find(({ id }) => id === game.id)?.gameName, 'Manual playlist title')
    const owner = await expectStatus(f.request(`/states?rom=${game.id}&type=manual`), 200)
    assert.deepEqual(z.array(z.object({ playlist: playlistBinding })).parse(await owner.json()), [
      { playlist: { disc: 2, revision } },
    ])
    const standalonePlayback = await f.playback(standalone.id)
    assert.equal(standalonePlayback.state?.playlist, null)
  })

  await it('hashes the original ZIP cartridge payload, uses canonical art names, and reuses persisted negative-art and digest caches without source access', async (t) => {
    const payload = new Uint8Array([0x4e, 0x45, 0x53, 0x1a, 0x01, 0x00, 0x31, 0x72, 0x19, 0xa5])
    const zip = await createSyntheticZip({
      '__MACOSX/._Pulse.nes': 'Ignored resource fork',
      'cartridge/Inner Lantern.nes': payload,
      'docs/': '',
      'docs/readme.txt': 'Original synthetic identification fixture',
    })
    const f = await fixture(t, { 'roms/NES/Circuit Lantern (Demo) [p1][!].zip': zip })
    process.env.RETROASSEMBLY_RUN_TIME_SHARED_ROM_METADATA_ENABLED = 'true'
    const md5 = createHash('md5').update(payload).digest('hex')
    assert.notEqual(md5, createHash('md5').update(zip).digest('hex'))
    const before = await sourceSnapshot(f.roms)
    const [rom] = await f.library.select().from(romTable)
    const inputs: Awaited<ReturnType<typeof getIdentifyInput>>[] = []
    const covers: URL[] = []
    t.mock.method(globalThis, 'fetch', async (input, init) => {
      const url = getFetchUrl(input)
      if (url.origin === 'https://metadata.fixture.invalid') {
        const body = await getIdentifyInput(input, init)
        inputs.push(body)
        assert.equal(body.platform, 'nes')
        assert.deepEqual(body.files, [{ md5, name: 'Inner Lantern.nes' }])
        return Response.json([
          {
            launchbox: { name: 'Circuit Lantern' },
            libretro: { id: 'synthetic-lantern', md5, name: 'Circuit Lantern (World)' },
          },
        ])
      }
      assert.ok(['https://thumbnails.libretro.com', 'https://cdn.jsdelivr.net'].includes(url.origin))
      covers.push(url)
      return new Response('No artwork for this canonical name', { status: 404 })
    })
    const identified = await enrichMountedRom(f.library, rom)
    assert.equal(identified.gameName, 'Circuit Lantern')
    assert.equal(identified.mountedSource?.metadata, 'ready')
    assert.equal(identified.mountedSource?.metadataOutcome, 'matched')
    assert.equal(identified.mountedSource?.metadataError, undefined)
    assert.equal(identified.mountedSource?.artwork, 'missing')
    assert.equal(identified.mountedSource?.artworkError, undefined)
    assert.equal(identified.gameBoxartFileIds, null)
    assert.equal(identified.mountedSource?.identification?.mode, 'zip-entry')
    assert.equal(identified.mountedSource?.identification?.payloadName, 'cartridge/Inner Lantern.nes')
    assert.equal(identified.mountedSource?.identification?.md5, md5)
    assert.equal(identified.mountedSource?.identification?.bytes, payload.byteLength)
    assert.equal(identified.mountedSource?.identification?.confidence, 'content')
    assert.ok(identified.mountedSource?.identification?.hashedAt)
    assert.deepEqual(
      covers.map((url) => decodeURIComponent(url.pathname).split('/').at(-1)),
      ['Circuit Lantern (World).png', 'Circuit Lantern (World).png', 'Circuit Lantern.png', 'Circuit Lantern.png'],
    )
    assert.deepEqual(await sourceSnapshot(f.roms), before)
    const detached = path.join(f.root, 'offline-source')
    await rename(f.roms, detached)
    try {
      const repeated = await enrichMountedRom(f.library, identified)
      assert.deepEqual(repeated.mountedSource?.identification, identified.mountedSource?.identification)
      assert.equal(repeated.mountedSource?.artworkAttemptedAt, identified.mountedSource?.artworkAttemptedAt)
      assert.equal(inputs.length, 2)
      assert.equal(covers.length, 4)
      const response = await expectStatus(f.request('/mounted-library'), 200)
      assert.equal(mountedStatusResponse.parse(await response.json()).indexed, 1)
    } finally {
      await rename(detached, f.roms)
    }
    assert.deepEqual(await sourceSnapshot(f.roms), before)
  })

  await it('selects system-eligible ZIP content, rejects ambiguous, unsafe, oversized and excessive-entry archives, and preserves arcade sets', async (t) => {
    const cartridge = new Uint8Array([0x91, 0x08, 0x23, 0x55])
    const single = await createSyntheticZip({
      '__MACOSX/._chip.bin': 'Junk',
      'payload/chip.bin': cartridge,
      'readme.txt': 'Not a ROM',
    })
    const multiple = await createSyntheticZip({ 'one.nes': cartridge, 'two.nes': new Uint8Array([1, 2, 3]) })
    const arcade = await createSyntheticZip({ 'cpu-one.bin': cartridge, 'cpu-two.bin': new Uint8Array([4, 5, 6]) })
    const unsafe = Buffer.from(await createSyntheticZip({ 'safe.nes': cartridge }))
    const safeName = Buffer.from('safe.nes')
    for (
      let offset = unsafe.indexOf(safeName);
      offset >= 0;
      offset = unsafe.indexOf(safeName, offset + safeName.length)
    ) {
      unsafe.set(Buffer.from('../x.nes'), offset)
    }
    const excessiveFiles: Record<string, string | Uint8Array> = { 'payload.nes': cartridge }
    for (let index = 0; index < 256; index += 1) {
      excessiveFiles[`notes/${index}.txt`] = 'x'
    }
    const oversized = Buffer.from(await createSyntheticZip({ 'large.nes': cartridge }))
    const central = oversized.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
    assert.ok(central !== -1)
    oversized.writeUInt32LE(101 * 1024 * 1024, central + 24)
    const f = await fixture(t, {
      'roms/arcade/Set.zip': arcade,
      'roms/atari2600/Tagged.zip': single,
      'roms/NES/Multiple.zip': multiple,
      'roms/NES/Oversized.zip': oversized,
      'roms/NES/TooMany.zip': await createSyntheticZip(excessiveFiles),
      'roms/NES/Unsafe.zip': unsafe,
    })
    const rows = await f.library.select().from(romTable)
    const identified = new Map<string, Awaited<ReturnType<typeof getMountedIdentification>>>()
    for (const rom of rows) {
      identified.set(rom.fileName, await getMountedIdentification(rom, f.configuration.roms))
    }
    assert.equal(identified.get('Tagged.zip')?.mode, 'zip-entry')
    assert.equal(identified.get('Tagged.zip')?.md5, createHash('md5').update(cartridge).digest('hex'))
    assert.equal(identified.get('Tagged.zip')?.payloadName, 'payload/chip.bin')
    assert.match(identified.get('Multiple.zip')?.error || '', /multiple eligible ROM payloads/u)
    assert.match(identified.get('Unsafe.zip')?.error || '', /(?:Invalid mounted source path|Unsafe filename)/u)
    assert.match(identified.get('TooMany.zip')?.error || '', /more than 256 entries/u)
    assert.match(identified.get('Oversized.zip')?.error || '', /expanded size/u)
    for (const filename of ['Multiple.zip', 'Unsafe.zip', 'TooMany.zip', 'Oversized.zip']) {
      assert.equal(identified.get(filename)?.mode, 'ambiguous')
      assert.equal(identified.get(filename)?.md5, undefined)
    }
    assert.equal(identified.get('Set.zip')?.mode, 'arcade-set')
    assert.equal(identified.get('Set.zip')?.payloadName, undefined)
    assert.equal(identified.get('Set.zip')?.md5, createHash('md5').update(arcade).digest('hex'))
    process.env.RETROASSEMBLY_RUN_TIME_SHARED_ROM_METADATA_ENABLED = 'true'
    t.mock.method(globalThis, 'fetch', () => {
      throw new Error('Ambiguous archives must not issue automatic provider requests')
    })
    const ambiguous = rows.find((rom) => rom.fileName === 'Multiple.zip')
    assert.ok(ambiguous)
    await assert.rejects(enrichMountedRom(f.library, ambiguous), /multiple eligible ROM payloads/u)
    const [persisted] = await f.library.select().from(romTable).where(eq(romTable.id, ambiguous.id))
    assert.equal(persisted.mountedSource?.identification?.mode, 'ambiguous')
    assert.equal(persisted.mountedSource?.metadataOutcome, 'error')
  })

  await it('persists app-wide controls and reports all available platform counts independently of enabled choices without walking sources', async (t) => {
    const f = await fixture(t, {
      'roms/NES/Primary.nes': 'Original NES fixture',
      'roms/ps1/Unsupported.cue': 'Original unsupported disc descriptor',
      'roms/SFC/Secondary.sfc': 'Original SNES fixture',
    })
    await expectStatus(
      f.request('/preference', {
        body: JSON.stringify({ ui: { platforms: ['nes'] } }),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      }),
      200,
    )
    const updated = await expectStatus(
      f.request('/mounted-library', {
        body: JSON.stringify({ automaticMetadata: false, scanIntervalSeconds: 17 }),
        headers: { 'Content-Type': 'application/json' },
        method: 'PATCH',
      }),
      200,
    )
    const status = mountedStatusResponse.parse(await updated.json())
    assert.deepEqual(status.settings, { automaticMetadata: false, scanIntervalSeconds: 17 })
    assert.deepEqual(status.platforms, [
      { indexed: 1, platform: 'nes', unsupported: 0 },
      { indexed: 1, platform: 'psx', unsupported: 1 },
      { indexed: 1, platform: 'snes', unsupported: 0 },
    ])
    assert.equal(status.indexed, 3)
    assert.equal(status.unsupported, 1)
    const detached = path.join(f.root, 'offline-for-counts')
    await rename(f.roms, detached)
    try {
      const counts = await expectStatus(f.request('/mounted-library'), 200)
      assert.deepEqual(mountedStatusResponse.parse(await counts.json()).platforms, status.platforms)
      f.mounted.stop()
      const restarted = createMountedLibrary(f.library, f.configuration)
      setMountedLibrary(restarted)
      assert.deepEqual(restarted.getStatus().settings, status.settings)
      assert.deepEqual(restarted.getStatus().platforms, status.platforms)
    } finally {
      await rename(detached, f.roms)
    }
    await expectStatus(
      f.request('/mounted-library', {
        body: JSON.stringify({ scanIntervalSeconds: -1 }),
        headers: { 'Content-Type': 'application/json' },
        method: 'PATCH',
      }),
      400,
    )
    const [hidden] = await f.library.select().from(romTable).where(eq(romTable.platform, 'snes'))
    await f.library.update(romTable).set({ status: 0 }).where(eq(romTable.id, hidden.id))
    const response = await expectStatus(f.request('/mounted-library'), 200)
    assert.equal(
      mountedStatusResponse.parse(await response.json()).platforms.some((platform) => platform.platform === 'snes'),
      false,
    )
    const [unhashed] = await f.library.select().from(romTable).where(eq(romTable.platform, 'nes'))
    assert.equal(unhashed.mountedSource?.identification, undefined)
  })

  await it('allows explicit coalesced metadata and artwork jobs with automatic lookup off while preserving manual edits, associations and unchanged hashes', async (t) => {
    const f = await fixture(t, {
      'roms/NES/Automatic.nes': 'Original automatic fixture',
      'roms/NES/Manual.nes': 'Original manual fixture',
    })
    const mounted = enableFixtureMetadata(f)
    const rows = await f.library.select().from(romTable)
    const manual = rows.find((rom) => rom.fileName === 'Manual.nes')
    const automatic = rows.find((rom) => rom.fileName === 'Automatic.nes')
    assert.ok(manual?.mountedSource)
    assert.ok(automatic)
    await f.library
      .update(romTable)
      .set({
        gameBoxartFileIds: 'attachments/alice/custom.png',
        gameName: 'Manually corrected title',
        mountedSource: { ...manual.mountedSource, metadata: 'manual' },
      })
      .where(eq(romTable.id, manual.id))
    await f.library.insert(favoriteTable).values({ romId: manual.id, userId: 'alice' })
    await f.library
      .insert(launchRecordTable)
      .values({ core: 'fceumm', platform: 'nes', romId: manual.id, userId: 'alice' })
    await f.library.insert(stateTable).values({
      core: 'fceumm',
      fileId: 'states/alice/synthetic',
      platform: 'nes',
      romId: manual.id,
      thumbnailFileId: 'states/alice/synthetic.png',
      type: 'manual',
      userId: 'alice',
    })
    let providers = 0
    let covers = 0
    let artworkAvailable = false
    t.mock.method(globalThis, 'fetch', async (input, init) => {
      const url = getFetchUrl(input)
      if (url.origin === 'https://metadata.fixture.invalid') {
        providers += 1
        const body = await getIdentifyInput(input, init)
        assert.equal(body.files[0]?.name, 'Automatic.nes')
        assert.equal(body.files[0]?.md5, createHash('md5').update('Original automatic fixture').digest('hex'))
        await delay(20)
        return Response.json([
          { libretro: { id: 'automatic-fixture', md5: body.files[0]?.md5, name: 'Automatic canonical (World)' } },
        ])
      }
      assert.ok(['https://thumbnails.libretro.com', 'https://cdn.jsdelivr.net'].includes(url.origin))
      covers += 1
      return artworkAvailable
        ? new Response(syntheticCover(), { headers: { 'Content-Type': 'image/png' } })
        : new Response('Missing art', { status: 404 })
    })
    const settings = await expectStatus(
      f.request('/mounted-library', {
        body: JSON.stringify({ automaticMetadata: false, scanIntervalSeconds: 0 }),
        headers: { 'Content-Type': 'application/json' },
        method: 'PATCH',
      }),
      200,
    )
    const initial = mountedStatusResponse.parse(await settings.json())
    assert.equal(initial.networkAllowed, true)
    assert.equal(initial.automaticMetadataEnabled, false)
    const action = { body: JSON.stringify({}), headers: { 'Content-Type': 'application/json' }, method: 'POST' }
    const concurrent = await Promise.all([
      f.request('/mounted-library/metadata', action),
      f.request('/mounted-library/metadata', action),
    ])
    for (const response of concurrent) {
      assert.equal(response.status, 200)
      const job = mountedStatusResponse.parse(await response.json())
      assert.equal(job.metadata.operation, 'metadata')
      assert.equal(job.metadata.total, 1)
    }
    const finished = await finishMetadataJob(mounted)
    assert.equal(finished.metadata.errors, 0)
    assert.equal(finished.metadata.processed, 1)
    assert.equal(providers, 1)
    assert.equal(covers, 2)
    const [identified] = await f.library.select().from(romTable).where(eq(romTable.id, automatic.id))
    assert.equal(identified.mountedSource?.artwork, 'missing')
    const cached = identified.mountedSource?.identification
    assert.ok(cached?.hashedAt)
    artworkAvailable = true
    await expectStatus(f.request('/mounted-library/artwork', action), 200)
    await finishMetadataJob(mounted)
    assert.equal(providers, 1)
    assert.equal(covers, 3)
    const [withArt] = await f.library.select().from(romTable).where(eq(romTable.id, automatic.id))
    assert.equal(withArt.mountedSource?.artwork, 'ready')
    assert.match(withArt.gameBoxartFileIds || '', /^metadata\//u)
    assert.deepEqual(withArt.mountedSource?.identification, cached)
    await expectStatus(
      f.request('/mounted-library/metadata', { ...action, body: JSON.stringify({ platform: 'nes' }) }),
      200,
    )
    await finishMetadataJob(mounted)
    assert.equal(providers, 2)
    assert.equal(covers, 3)
    await expectStatus(f.request('/mounted-library', { method: 'POST' }), 200)
    await delay(10)
    const [unchanged] = await f.library.select().from(romTable).where(eq(romTable.id, automatic.id))
    assert.deepEqual(unchanged.mountedSource?.identification, cached)
    assert.equal(providers, 2)
    const [preserved] = await f.library.select().from(romTable).where(eq(romTable.id, manual.id))
    assert.equal(preserved.id, manual.id)
    assert.equal(preserved.gameName, 'Manually corrected title')
    assert.equal(preserved.gameBoxartFileIds, 'attachments/alice/custom.png')
    assert.equal(preserved.mountedSource?.metadata, 'manual')
    assert.equal(preserved.mountedSource?.identification, undefined)
    const [persistedFavorite] = await f.library.select().from(favoriteTable)
    const [persistedLaunch] = await f.library.select().from(launchRecordTable)
    const [persistedState] = await f.library.select().from(stateTable)
    assert.equal(persistedFavorite.romId, manual.id)
    assert.equal(persistedLaunch.romId, manual.id)
    assert.equal(persistedState.romId, manual.id)
    const restarted = createMountedLibrary(f.library, { ...f.configuration, metadataEnabled: true })
    setMountedLibrary(restarted)
    restarted.start()
    await delay(10)
    assert.equal(restarted.getStatus().settings.automaticMetadata, false)
    assert.equal(restarted.getStatus().metadata.running, false)
    assert.equal(providers, 2)
  })

  await it('keeps server network disable as a hard ceiling for every explicit action and preserves settings against unauthenticated writes', async (t) => {
    const f = await fixture(t)
    let requests = 0
    t.mock.method(globalThis, 'fetch', () => {
      requests += 1
      throw new Error('Server policy must prohibit provider requests')
    })
    const patch = {
      body: JSON.stringify({ automaticMetadata: true }),
      headers: { 'Content-Type': 'application/json' },
      method: 'PATCH',
    }
    const setting = await expectStatus(f.request('/mounted-library', patch), 200)
    const status = mountedStatusResponse.parse(await setting.json())
    assert.equal(status.settings.automaticMetadata, true)
    assert.equal(status.networkAllowed, false)
    assert.equal(status.automaticMetadataEnabled, false)
    const [rom] = await f.library.select().from(romTable)
    const action = { body: JSON.stringify({}), headers: { 'Content-Type': 'application/json' }, method: 'POST' }
    for (const endpoint of ['/mounted-library/metadata', '/mounted-library/artwork', `/roms/${rom.id}/identify`]) {
      await expectStatus(f.request(endpoint, action), 403)
    }
    const anonymous = await f.request(
      '/mounted-library',
      { ...patch, body: JSON.stringify({ automaticMetadata: false }) },
      '',
    )
    assert.notEqual(anonymous.status, 200)
    assert.equal(f.mounted.getStatus().settings.automaticMetadata, true)
    assert.equal(requests, 0)
    const [unmodified] = await f.library.select().from(romTable)
    assert.equal(unmodified.mountedSource?.identification, undefined)
  })

  await it('preserves unexpected artwork HTTP failures separately from valid identification instead of misclassifying them as missing art', async (t) => {
    const f = await fixture(t)
    process.env.RETROASSEMBLY_RUN_TIME_SHARED_ROM_METADATA_ENABLED = 'true'
    t.mock.method(globalThis, 'fetch', (input) => {
      const url = getFetchUrl(input)
      if (url.origin === 'https://metadata.fixture.invalid') {
        return Promise.resolve(Response.json([{ libretro: { id: 'synthetic-art-error', name: 'Art error fixture' } }]))
      }
      return Promise.resolve(new Response('Provider unavailable', { status: 503 }))
    })
    const [rom] = await f.library.select().from(romTable)
    const identified = await enrichMountedRom(f.library, rom)
    assert.equal(identified.mountedSource?.metadata, 'ready')
    assert.equal(identified.mountedSource?.metadataError, undefined)
    assert.equal(identified.mountedSource?.artwork, 'error')
    assert.match(identified.mountedSource?.artworkError || '', /HTTP 503/u)
  })
})
