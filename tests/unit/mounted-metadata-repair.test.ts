import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { it, type TestContext } from 'node:test'
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js'
import { eq } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { Hono } from 'hono'
import { contextStorage } from 'hono/context-storage'
import { Libretrodb } from 'libretrodb'
import { z } from 'zod'
import { app as api } from '#@/api/app.ts'
import { romTable, sessionTable, statusEnum, userTable } from '#@/databases/schema.ts'
import { auth } from '#@/middlewares/auth.ts'
import { baseUrl } from '#@/middlewares/base-url.ts'
import { globals } from '#@/middlewares/globals.ts'
import { getLegacyMountedCoverFallbacks } from '#@/utils/client/mounted-cover.ts'
import { createDrizzle } from '#@/utils/server/drizzle.ts'
import { getMountedConfiguration } from '#@/utils/server/mounted-files.ts'
import { setMountedLibrary } from '#@/utils/server/mounted-library-runtime.ts'
import { createMountedLibrary } from '#@/utils/server/mounted-library.ts'
import { enrichMountedRom, getMountedCoverUrl } from '#@/utils/server/mounted-metadata.ts'
import { createStorage } from '#@/utils/server/storage.ts'
import { createSupabase } from '#@/utils/server/supabase.ts'
import {
  atariCatalogTitles,
  atariProviderMetadata,
  catalogTitles,
  syntheticCatalog,
  syntheticCover,
} from '../e2e/fixtures/synthetic-catalog.ts'

const matchesSchema = z.object({
  candidates: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      region: z.string().optional(),
      revision: z.string().optional(),
      shortName: z.string().optional(),
      year: z.number().optional(),
    }),
  ),
  snapshot: z.string(),
})

async function setup(t: TestContext, files: Record<string, string | Uint8Array>) {
  const root = path.resolve('tests/.mounted-library-fixtures', `repair-${randomUUID()}`)
  const data = path.join(root, 'data')
  const roms = path.join(root, 'roms')
  const storage = path.join(data, 'storage')
  await mkdir(storage, { recursive: true })
  for (const [relative, bytes] of Object.entries(files)) {
    const file = path.join(roms, relative)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, bytes)
  }
  t.mock.property(process, 'env', {
    ...process.env,
    BASE_URL: '',
    RETROASSEMBLY_RUN_TIME_DATA_DIRECTORY: data,
    RETROASSEMBLY_RUN_TIME_ENABLE_SHARED_ROM_LIBRARY: 'true',
    RETROASSEMBLY_RUN_TIME_MSLEUTH_FALLBACK_HOST: '',
    RETROASSEMBLY_RUN_TIME_MSLEUTH_HOST: 'https://metadata.fixture.invalid',
    RETROASSEMBLY_RUN_TIME_SHARED_LIBRARY_ONLY: 'false',
    RETROASSEMBLY_RUN_TIME_SHARED_ROM_DIRECTORY: roms,
    RETROASSEMBLY_RUN_TIME_SHARED_ROM_METADATA_ENABLED: 'true',
    RETROASSEMBLY_RUN_TIME_SHARED_ROM_SCAN_INTERVAL: '0',
    RETROASSEMBLY_RUN_TIME_STORAGE_DIRECTORY: storage,
  })
  const { library } = createDrizzle()
  t.after(async () => {
    setMountedLibrary(undefined)
    library.$client.close()
    await rm(root, { force: true, recursive: true })
  })
  migrate(library, { migrationsFolder: 'src/databases/migrations' })
  await library.insert(userTable).values([
    { createdAt: new Date(1), id: 'owner', username: 'Owner' },
    { createdAt: new Date(2), id: 'viewer', username: 'Viewer' },
  ])
  await library.insert(sessionTable).values({
    expiresAt: new Date(Date.now() + 3_600_000),
    token: 'synthetic-viewer',
    userId: 'viewer',
  })
  const configuration = await getMountedConfiguration()
  assert.ok(configuration)
  const mounted = createMountedLibrary(library, configuration)
  mounted.updateSettings({ automaticMetadata: false })
  setMountedLibrary(mounted)
  await mounted.scan()

  const app = new Hono()
    .use(contextStorage())
    .use(baseUrl())
    .use(async (c, next) => {
      c.set('db', { library })
      c.set('storage', createStorage())
      c.set('supabase', createSupabase())
      await next()
    })
    .use(globals(), auth())
    .route('', api)

  async function request(endpoint: string, init?: RequestInit, status = 200) {
    const headers = new Headers(init?.headers)
    headers.set('Authorization', 'Bearer synthetic-viewer')
    const response = await app.request(`/api/v1/roms/${endpoint}`, { ...init, headers })
    assert.equal(response.status, status, await response.clone().text())
    return response
  }
  function byId(id: string) {
    const result = library.select().from(romTable).where(eq(romTable.id, id)).get()
    assert.ok(result)
    return result
  }
  return { byId, configuration, data, library, mounted, request, roms, storage }
}

function post(json?: object): RequestInit {
  return { body: json && JSON.stringify(json), headers: { 'Content-Type': 'application/json' }, method: 'POST' }
}

function requestUrl(input: string | URL | Request) {
  return new URL(input instanceof Request ? input.url : input)
}

function mockProvider(t: TestContext, respond: (url: URL, init?: RequestInit) => Response) {
  t.mock.method(globalThis, 'fetch', (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    Promise.resolve(respond(requestUrl(input), init)),
  )
}

async function assertProblem(pending: Promise<Response>, code: string) {
  const response = await pending
  const problem = z.object({ code: z.string() }).parse(await response.json())
  assert.equal(problem.code, code)
}

async function assertArtwork(pending: Promise<Response>, artwork: string) {
  const response = await pending
  assert.deepEqual(await response.json(), { artwork })
}

function digest(data: Uint8Array) {
  return createHash('sha256').update(data).digest('hex')
}

function nonArtworkFields(rom: typeof romTable.$inferSelect) {
  assert.ok(rom.mountedSource)
  return {
    ...rom,
    gameBoxartFileIds: null,
    mountedSource: {
      ...rom.mountedSource,
      artwork: undefined,
      artworkAttemptedAt: undefined,
      artworkError: undefined,
      artworkMatch: undefined,
      artworkTarget: undefined,
    },
    updatedAt: undefined,
  }
}

await it('repairs Atari 7800 cover art without changing an enriched release or its video', async (t) => {
  const relative = 'atari7800/Synthetic cartridge.a78'
  const f = await setup(t, { [relative]: 'Synthetic Atari 7800 payload' })
  const [row] = f.library.select().from(romTable).all()
  const sourceFile = path.join(f.roms, relative)
  const sourceBytes = await readFile(sourceFile)
  const md5 = createHash('md5').update(sourceBytes).digest('hex')
  const provider = { ...atariProviderMetadata, libretro: { ...atariProviderMetadata.libretro, md5 } }
  const titleRequests: string[] = []
  let altVariant = 1
  let race = false
  mockProvider(t, (url, init) => {
    assert.equal(init?.redirect, 'error')
    if (url.origin === 'https://metadata.fixture.invalid') {
      return Response.json([provider])
    }
    if (url.origin === 'https://raw.githubusercontent.com') {
      assert.ok(decodeURIComponent(url.pathname).endsWith('/Atari - 7800.rdb'))
      return new Response(syntheticCatalog('atari7800'), { headers: { 'Content-Type': 'application/octet-stream' } })
    }
    assert.ok(['https://thumbnails.libretro.com', 'https://cdn.jsdelivr.net'].includes(url.origin))
    const title = decodeURIComponent(url.pathname).split('/').at(-1) || ''
    titleRequests.push(title)
    if (title === `${atariCatalogTitles.alternate}.png`) {
      if (race) {
        const { mountedSource } = f.byId(row.id)
        assert.ok(mountedSource)
        f.library
          .update(romTable)
          .set({
            gameDescription: 'A newer manual synopsis',
            mountedSource: { ...mountedSource, manualMetadataFields: ['gameDescription'] },
          })
          .where(eq(romTable.id, row.id))
          .run()
      }
      return new Response(syntheticCover(altVariant), { headers: { 'Content-Type': 'image/png' } })
    }
    if (title === `${atariCatalogTitles.other}.png`) {
      return new Response('Synthetic provider failure', { status: 503 })
    }
    return new Response(null, { status: 404 })
  })
  await enrichMountedRom(f.library, row)
  await f.library
    .update(romTable)
    .set({
      gameRating: 4,
      gameThumbnailFileIds: 'attachments/fixture/personal.png',
    })
    .where(eq(romTable.id, row.id))
  const before = f.byId(row.id)
  assert.deepEqual(before.rawGameMetadata, provider)
  assert.equal(before.mountedSource?.identification?.confidence, 'content')
  assert.equal(before.gameBoxartFileIds, null)
  const endpoint = `${row.id}/match`
  async function search() {
    const response = await f.request(`${endpoint}?query=copper`)
    return matchesSchema.parse(await response.json())
  }
  async function choose(title: string) {
    const results = await search()
    const candidate = results.candidates.find(({ name }) => name === title)
    assert.ok(candidate)
    return { candidateId: candidate.id, snapshot: results.snapshot }
  }
  const selection = await choose(atariCatalogTitles.alternate)
  assert.deepEqual(f.byId(row.id), before, 'preview does not edit provider metadata')
  await f.request(endpoint, post({ ...selection, intent: 'unknown' }), 400)
  await assertArtwork(f.request(endpoint, post({ ...selection, intent: 'cover' })), 'ready')
  const covered = f.byId(row.id)
  assert.deepEqual(nonArtworkFields(covered), nonArtworkFields(before))
  assert.ok(covered.gameBoxartFileIds)
  assert.deepEqual(await readFile(path.join(f.storage, covered.gameBoxartFileIds)), syntheticCover())

  titleRequests.length = 0
  altVariant = 2
  await assertArtwork(f.request(`${row.id}/retry-artwork`, post()), 'ready')
  const refreshed = f.byId(row.id)
  assert.deepEqual(nonArtworkFields(refreshed), nonArtworkFields(before))
  assert.deepEqual(titleRequests, [`${atariCatalogTitles.alternate}.png`])
  assert.ok(refreshed.gameBoxartFileIds)
  assert.notEqual(refreshed.gameBoxartFileIds, covered.gameBoxartFileIds)
  assert.deepEqual(await readFile(path.join(f.storage, refreshed.gameBoxartFileIds)), syntheticCover(2))
  await enrichMountedRom(f.library, refreshed)
  const afterEnrichment = f.byId(row.id)
  assert.equal(afterEnrichment.gameBoxartFileIds, refreshed.gameBoxartFileIds)
  assert.deepEqual(afterEnrichment.mountedSource?.artworkMatch, covered.mountedSource?.artworkMatch)
  assert.deepEqual(titleRequests, [`${atariCatalogTitles.alternate}.png`])

  for (const [title, outcome] of [
    [atariCatalogTitles.current, 'missing'],
    [atariCatalogTitles.other, 'error'],
  ]) {
    const rejectedAlternative = await choose(title)
    await assertArtwork(f.request(endpoint, post({ ...rejectedAlternative, intent: 'cover' })), outcome)
    assert.deepEqual(
      f.byId(row.id),
      afterEnrichment,
      'an unsuccessful alternate cover must not update the row or target',
    )
  }

  const pending = await choose(atariCatalogTitles.alternate)
  process.env.RETROASSEMBLY_RUN_TIME_SHARED_ROM_METADATA_ENABLED = 'false'
  const requestsBefore = titleRequests.length
  await assertProblem(f.request(endpoint, post({ ...pending, intent: 'cover' }), 403), 'metadata-policy')
  assert.equal(titleRequests.length, requestsBefore)
  process.env.RETROASSEMBLY_RUN_TIME_SHARED_ROM_METADATA_ENABLED = 'true'

  race = true
  await assertProblem(f.request(endpoint, post({ ...pending, intent: 'cover' }), 409), 'metadata-stale')
  const newer = f.byId(row.id)
  assert.equal(newer.gameDescription, 'A newer manual synopsis')
  assert.deepEqual(newer.rawGameMetadata, provider)
  assert.equal(newer.gameBoxartFileIds, refreshed.gameBoxartFileIds)
  await assertProblem(f.request(endpoint, post({ ...pending, intent: 'cover' }), 409), 'metadata-stale')
  await f.request(`${row.id}/boxart`, { method: 'DELETE' })
  const removed = f.byId(row.id)
  const afterRemoval = await choose(atariCatalogTitles.alternate)
  const afterRace = titleRequests.length
  await assertArtwork(f.request(endpoint, post({ ...afterRemoval, intent: 'cover' })), 'manual')
  assert.deepEqual(f.byId(row.id), removed)
  const upload = new FormData()
  upload.set('file', new File([syntheticCover()], 'custom.png', { type: 'image/png' }))
  await f.request(`${row.id}/boxart`, { body: upload, method: 'POST' })
  const custom = f.byId(row.id)
  assert.match(custom.gameBoxartFileIds || '', /^attachments\//u)
  const afterUpload = await choose(atariCatalogTitles.alternate)
  await assertArtwork(f.request(endpoint, post({ ...afterUpload, intent: 'cover' })), 'manual')
  assert.deepEqual(f.byId(row.id), custom)
  assert.equal(titleRequests.length, afterRace)
  assert.deepEqual(await readFile(sourceFile), sourceBytes)
})

await it('keeps scraped details for the same canonical release, not merely the same display title', async (t) => {
  const f = await setup(t, { 'atari7800/Fixture.a78': 'Synthetic Atari 7800 payload' })
  const [row] = f.library.select().from(romTable).all()
  mockProvider(t, (url) => {
    if (url.origin === 'https://metadata.fixture.invalid') {
      return Response.json([atariProviderMetadata])
    }
    if (url.origin === 'https://raw.githubusercontent.com') {
      return new Response(syntheticCatalog('atari7800'), { headers: { 'Content-Type': 'application/octet-stream' } })
    }
    return new Response(null, { status: 404 })
  })
  const identified = await enrichMountedRom(f.library, row)
  const endpoint = `${row.id}/match`
  async function selectRelease(title: string) {
    const response = await f.request(`${endpoint}?query=copper`)
    const preview = matchesSchema.parse(await response.json())
    const candidate = preview.candidates.find(({ name }) => name === title)
    assert.ok(candidate)
    await assertArtwork(f.request(endpoint, post({ candidateId: candidate.id, snapshot: preview.snapshot })), 'missing')
    return f.byId(row.id)
  }

  const same = await selectRelease(atariCatalogTitles.current)
  assert.equal(same.gameName, atariCatalogTitles.current)
  assert.equal(same.gameDescription, atariProviderMetadata.launchbox.overview)
  assert.deepEqual(same.rawGameMetadata, identified.rawGameMetadata)
  assert.equal(same.launchboxGameId, identified.launchboxGameId)
  assert.equal(same.libretroGameId, identified.libretroGameId)
  assert.deepEqual(same.gameReleaseDate, identified.gameReleaseDate)
  assert.deepEqual(same.mountedSource?.identification, identified.mountedSource?.identification)
  const manual = new FormData()
  manual.set('gamePublisher', 'My curated publisher')
  await f.request(row.id, { body: manual, method: 'PATCH' })

  const other = await selectRelease(atariCatalogTitles.other)
  assert.equal(other.gameDeveloper, 'A different studio')
  assert.equal(other.gameName, atariCatalogTitles.other)
  assert.equal(other.gamePublisher, 'My curated publisher')
  assert.equal(other.gameDescription, null)
  assert.equal(other.gameReleaseDate, null)
  assert.equal(other.launchboxGameId, null)
  assert.equal(other.libretroGameId, null)
  assert.equal(other.rawGameMetadata, null, 'a different regional release must not inherit the previous video')
})

await it('previews a scoped catalog without edits, confirms only the chosen title, and safely retries its artwork', async (t) => {
  const f = await setup(t, {
    'n64/Synthetic outside catalog.z64': 'n64 source',
    'nes/Untitled mounted game.nes': 'nes source',
  })
  const rows = f.library.select().from(romTable).all()
  const nes = rows.find(({ platform }) => platform === 'nes')
  const n64 = rows.find(({ platform }) => platform === 'n64')
  assert.ok(nes && n64 && nes.mountedSource)
  const sourceFile = path.join(f.roms, nes.mountedSource.path)
  const before = digest(await readFile(sourceFile))
  const requests: URL[] = []
  let cover: 'missing' | 'available' | 'unsafe' = 'missing'
  mockProvider(t, (url, init) => {
    requests.push(url)
    assert.equal(init?.redirect, 'error')
    if (url.origin === 'https://raw.githubusercontent.com') {
      assert.equal(url.search, '')
      assert.match(url.pathname, /^\/libretro\/libretro-database\/90601bff67dba7057381292f17e08ed2cecbd6dc\/rdb\//u)
      const system = decodeURIComponent(url.pathname.split('/').at(-1) || '')
      assert.ok(['Nintendo - Nintendo Entertainment System.rdb', 'Nintendo - Nintendo 64.rdb'].includes(system))
      return new Response(syntheticCatalog(system.includes('64') ? 'n64' : 'nes'), {
        headers: { 'Content-Type': 'application/octet-stream' },
      })
    }
    if (url.origin === 'https://thumbnails.libretro.com') {
      return cover === 'unsafe'
        ? new Response('<html>not an image</html>', { headers: { 'Content-Type': 'image/png' } })
        : new Response(null, { status: 404 })
    }
    assert.equal(url.origin, 'https://cdn.jsdelivr.net')
    assert.match(
      decodeURIComponent(url.pathname),
      /\/Nintendo_-_Nintendo_Entertainment_System@8cc31d11631684ea26e5e2c0d4d77d5f30651a1d\/Named_Boxarts\//u,
    )
    return cover === 'available'
      ? new Response(syntheticCover(), { headers: { 'Content-Type': 'image/png' } })
      : new Response(null, { status: 404 })
  })
  async function search(id: string, query = 'circuit lan') {
    const response = await f.request(`${id}/match?${new URLSearchParams({ query })}`)
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store')
    return matchesSchema.parse(await response.json())
  }

  const endpoint = `${nes.id}/match`
  const retry = `${nes.id}/retry-artwork`
  const [results, empty] = await Promise.all([search(nes.id), search(nes.id, 'no such title')])
  assert.deepEqual(empty.candidates, [])
  assert.deepEqual(f.byId(nes.id), nes)
  assert.equal(requests.length, 1, 'concurrent searches share one catalog load')
  assert.equal(results.candidates.length, 3)
  assert.deepEqual(results.candidates.find(({ name }) => name.endsWith('DX'))?.region, 'Japan')
  assert.deepEqual(results.candidates.find(({ name }) => name.endsWith('DX'))?.revision, 'Rev B')
  const sequel = results.candidates.find(({ name }) => name === catalogTitles.sequel)
  const original = results.candidates.find(({ name }) => name === catalogTitles.original)
  assert.ok(sequel && original)
  assert.equal(sequel.year, 1996)
  const dataFiles = await readdir(f.data)
  assert.ok(!dataFiles.some((filename) => filename.endsWith('.rdb')))

  const other = await search(n64.id)
  assert.deepEqual(
    other.candidates.map(({ name }) => name),
    [catalogTitles.n64],
  )
  const [n64Candidate] = other.candidates
  assert.ok(n64Candidate)
  for (const candidateId of [n64Candidate.id, '0'.repeat(64)]) {
    await assertProblem(
      f.request(endpoint, post({ candidateId, snapshot: results.snapshot }), 409),
      'invalid-candidate',
    )
  }
  await f.request(endpoint, post({ candidateId: sequel.id, gameName: 'forged', snapshot: results.snapshot }), 400)

  const notes = new FormData()
  notes.set('gameDescription', 'My own notes')
  notes.set('gamePlayers', '3')
  await f.request(nes.id, { body: notes, method: 'PATCH' })
  await assertProblem(
    f.request(endpoint, post({ candidateId: sequel.id, snapshot: results.snapshot }), 409),
    'metadata-stale',
  )
  assert.equal(f.byId(nes.id).gameName, null)
  const fresh = await search(nes.id)
  const applied = await f.request(endpoint, post({ candidateId: sequel.id, snapshot: fresh.snapshot }))
  assert.deepEqual(await applied.json(), { artwork: 'missing' })
  const matched = f.byId(nes.id)
  assert.equal(matched.gameName, catalogTitles.sequel)
  assert.equal(matched.gameReleaseYear, 1996)
  assert.equal(matched.gameDescription, 'My own notes')
  assert.equal(matched.gamePlayers, 3)
  assert.equal(matched.gameDeveloper, 'Synthetic Works')
  assert.equal(matched.gameBoxartFileIds, null)
  assert.equal(matched.libretroGameId, null, 'a local catalog key is not a provider ID')
  assert.equal(matched.mountedSource?.metadataOutcome, 'matched')
  assert.equal(matched.mountedSource?.artwork, 'missing')

  cover = 'available'
  await assertArtwork(f.request(retry, post()), 'ready')
  const ready = f.byId(nes.id)
  assert.ok(ready.gameBoxartFileIds)
  assert.ok(ready.gameBoxartFileIds.startsWith(`metadata/${nes.id}/`))
  assert.deepEqual(await readFile(path.join(f.storage, ready.gameBoxartFileIds)), syntheticCover())
  assert.equal(ready.gameName, matched.gameName)
  assert.equal(ready.mountedSource?.metadataAttemptedAt, matched.mountedSource?.metadataAttemptedAt)
  assert.deepEqual(
    requests.slice(-2).map((url) => url.origin),
    ['https://thumbnails.libretro.com', 'https://cdn.jsdelivr.net'],
  )

  cover = 'unsafe'
  const prior = requests.length
  await assertArtwork(f.request(retry, post()), 'error')
  assert.equal(requests.length, prior + 1, 'unsafe origin data does not fall back')
  const failure = f.byId(nes.id)
  assert.match(failure.mountedSource?.artworkError || '', /declared image type/u)
  assert.equal(failure.gameBoxartFileIds, ready.gameBoxartFileIds)
  assert.equal(failure.mountedSource?.metadataOutcome, 'matched')

  const changed = await search(nes.id)
  await assertArtwork(f.request(endpoint, post({ candidateId: original.id, snapshot: changed.snapshot })), 'error')
  const corrected = f.byId(nes.id)
  assert.equal(corrected.gameName, catalogTitles.original)
  assert.equal(corrected.gameBoxartFileIds, null, 'a cover for a different title is no longer shown')
  assert.equal(corrected.mountedSource?.metadataOutcome, 'matched')

  const upload = new FormData()
  upload.set('file', new File([syntheticCover(2)], 'custom.png', { type: 'image/png' }))
  const stored = await f.request(`${nes.id}/boxart`, { body: upload, method: 'POST' })
  const attachment = z.string().parse(await stored.json())
  const quiet = requests.length
  const manual = await search(nes.id)
  await assertArtwork(f.request(endpoint, post({ candidateId: sequel.id, snapshot: manual.snapshot })), 'manual')
  assert.equal(f.byId(nes.id).gameBoxartFileIds, attachment)
  await f.request(`${nes.id}/boxart`, { method: 'DELETE' })
  await assertArtwork(f.request(retry, post()), 'manual')
  assert.equal(f.byId(nes.id).gameBoxartFileIds, null)
  assert.equal(f.byId(nes.id).mountedSource?.artwork, 'manual')
  assert.equal(requests.length, quiet)
  assert.equal(digest(await readFile(sourceFile)), before)

  process.env.RETROASSEMBLY_RUN_TIME_SHARED_ROM_METADATA_ENABLED = 'false'
  for (const action of [
    f.request(`${endpoint}?query=lantern`, undefined, 403),
    f.request(endpoint, post({ candidateId: sequel.id, snapshot: manual.snapshot }), 403),
    f.request(retry, post(), 403),
  ]) {
    await assertProblem(action, 'metadata-policy')
  }
  process.env.RETROASSEMBLY_RUN_TIME_SHARED_ROM_METADATA_ENABLED = 'true'
  await f.library.update(romTable).set({ status: statusEnum.deleted }).where(eq(romTable.id, nes.id))
  await f.request(`${endpoint}?query=lantern`, undefined, 404)
  await f.request(endpoint, post({ candidateId: sequel.id, snapshot: manual.snapshot }), 404)
  await f.request(retry, post(), 404)
  await f.library.insert(romTable).values({
    fileId: 'roms/owner/private.nes',
    fileName: 'Private fixture.nes',
    id: 'private',
    platform: 'nes',
    userId: 'owner',
  })
  await f.request('private/match?query=lantern', undefined, 404)
  assert.equal(requests.length, quiet)
})

await it('uses local CD32 release aliases without assigning a magazine cover to its featured game', async (t) => {
  const magazine = 'Amiga CD32 Special 2 (1995-01-12)(Paragon Publishing)(GB)[!][Quik The Thunder Rabbit]'
  const quik = 'Quik the Thunder Rabbit'
  const vital = 'Vital Light (1994)(Millennium)[!]'
  const zool = "Zool - Ninja of the 'Nth' Dimension (1993)(Gremlin)(PAL)[!]"
  const pursuit = 'Trivial Pursuit - The CD32 Edition v1.0C (1994)(Domark)[!]'
  const seek = 'Seek & Destroy (1993)(Mindscape)[!]'
  const roadkill = 'Roadkill (1994)(Acid Software)[!][CDD4971]'
  const files = [
    `${quik}.chd`,
    `${magazine}.iso`,
    'Vital Light.chd',
    'Zool - Ninja of the Nth Dimension (Europe).CHD',
    'Trivial Pursuit - The CD32 Edition v1.0C.chd',
    'Seek & Destroy [private tag].chd',
    'Roadkill.chd',
    'Roadkill (1994)(Acid Software).chd',
    'Road.chd',
    'Socrates.chd',
  ]
  const f = await setup(t, Object.fromEntries(files.map((name) => [`AmigaCD32/Private folder/${name}`, 'disc'])))
  const requests: string[] = []
  const covers = new Set([
    `${quik} (Europe)`,
    magazine,
    vital,
    zool,
    pursuit,
    'Seek _ Destroy (1993)(Mindscape)[!]',
    'Roadkill (Europe)',
    roadkill,
  ])
  t.mock.method(Libretrodb.prototype, 'getEntries', () => [
    { description: magazine, name: `${quik} (Paragon Publishing)` },
    { name: `${quik} (Europe)`, rom_name: `${quik} (Europe).bin` },
    {
      description: 'Amiga CD32 Special 3 (1995-04)(Paragon Publishing)(GB)[!][Vital Light]',
      name: 'Vital Light (Paragon Publishing)',
    },
    { description: vital, name: 'Vital Light (Millennium)' },
    { name: 'Vital Light (Europe)' },
    { description: zool, name: 'Zool (Gremlin)' },
    { name: 'Trivial Pursuit - The CD32 Edition (Domark)', rom_name: `${pursuit}.cue` },
    { description: seek, name: 'Seek & Destroy (Mindscape)' },
    { description: 'Roadkill (1995)(Acid Software)[!][GH 32]', name: 'Roadkill (Acid Software) (Alt)' },
    { description: roadkill, name: 'Roadkill (Acid Software)' },
    { name: 'Roadkill (Europe)' },
  ])
  mockProvider(t, (url, init) => {
    assert.equal(init?.redirect, 'error')
    assert.equal(init?.body, undefined)
    const pathname = decodeURIComponent(url.pathname)
    requests.push(pathname)
    if (url.origin === 'https://raw.githubusercontent.com') {
      assert.ok(pathname.endsWith('/Commodore - CD32.rdb'))
      return new Response(syntheticCatalog('nes'), { headers: { 'Content-Type': 'application/octet-stream' } })
    }
    assert.equal(url.origin, 'https://thumbnails.libretro.com')
    assert.ok(pathname.startsWith('/Commodore - CD32/Named_Boxarts/'))
    assert.ok(covers.has(path.posix.parse(pathname).name), `unexpected cover: ${pathname}`)
    return new Response(syntheticCover(), { headers: { 'Content-Type': 'image/png' } })
  })
  const rows = f.library.select().from(romTable).all()
  function row(filename: string) {
    const found = rows.find((rom) => rom.fileName === `Private folder/${filename}`)
    assert.ok(found)
    return f.byId(found.id)
  }
  for (const name of files) {
    const result = await enrichMountedRom(f.library, row(name))
    assert.equal(result.mountedSource?.identification?.mode, 'name-only')
    if (name === 'Road.chd' || name === 'Socrates.chd') {
      assert.equal(result.gameName, null)
      assert.equal(result.mountedSource?.metadataOutcome, 'no-match')
      continue
    }
    assert.equal(result.mountedSource?.identification?.confidence, 'filename')
    assert.equal(result.mountedSource?.artwork, 'ready', name)
    assert.ok(result.gameBoxartFileIds)
    assert.deepEqual(await readFile(path.join(f.storage, result.gameBoxartFileIds)), syntheticCover())
  }
  const standard = row(`${quik}.chd`)
  assert.equal(standard.gameName, quik)
  assert.equal(standard.gamePublisher, null)
  assert.equal(standard.gameReleaseYear, null)
  assert.equal(standard.mountedSource?.catalogMatch?.name, `${quik} (Europe)`)
  assert.equal(row(`${magazine}.iso`).gamePublisher, 'Paragon Publishing')
  assert.equal(row('Vital Light.chd').gamePublisher, 'Millennium')
  assert.equal(row('Vital Light.chd').gameReleaseYear, 1994)
  assert.equal(row('Zool - Ninja of the Nth Dimension (Europe).CHD').gameName, "Zool - Ninja of the 'Nth' Dimension")
  assert.equal(row('Trivial Pursuit - The CD32 Edition v1.0C.chd').gamePublisher, 'Domark')
  assert.equal(row('Roadkill.chd').gameReleaseYear, null)
  assert.equal(row('Roadkill.chd').mountedSource?.catalogMatch?.id, undefined)
  assert.equal(row('Roadkill (1994)(Acid Software).chd').gameReleaseYear, 1994)
  assert.deepEqual(
    requests.slice(1).map((request) => path.posix.parse(request).name),
    [...covers],
  )

  const unknown = row('Socrates.chd')
  const endpoint = `${unknown.id}/match`
  async function search() {
    const response = await f.request(`${endpoint}?query=quik`)
    return matchesSchema.parse(await response.json())
  }
  const preview = await search()
  const choice = preview.candidates.find(({ name }) => name.includes('Paragon Publishing'))
  assert.ok(choice)
  const selection = { candidateId: choice.id, snapshot: preview.snapshot }
  await assertArtwork(f.request(endpoint, post({ ...selection, intent: 'cover' })), 'ready')
  assert.equal(f.byId(unknown.id).gameName, null)
  await assertArtwork(f.request(`${unknown.id}/retry-artwork`, post()), 'ready')
  const magazineCover = `/Commodore - CD32/Named_Boxarts/${magazine}.png`
  assert.deepEqual(requests.slice(-2), [magazineCover, magazineCover])
  const fresh = await search()
  await assertArtwork(f.request(endpoint, post({ ...selection, snapshot: fresh.snapshot })), 'ready')
  assert.equal(f.byId(unknown.id).gameName, choice.name)
  assert.equal(f.byId(unknown.id).gamePublisher, 'Paragon Publishing')
  await assertArtwork(f.request(`${unknown.id}/retry-artwork`, post()), 'ready')
  assert.equal(requests.at(-1), magazineCover)
  const source = f.byId(unknown.id).mountedSource
  assert.ok(source)
  await f.library
    .update(romTable)
    .set({
      gameBoxartFileIds: null,
      mountedSource: { ...source, artwork: 'missing', catalogMatch: { id: choice.id, name: choice.name } },
    })
    .where(eq(romTable.id, unknown.id))
  await assertArtwork(f.request(`${unknown.id}/retry-artwork`, post()), 'ready')
  assert.equal(requests.at(-1), magazineCover, 'older saved matches can recover their full artwork alias')
})

await it('backs off unavailable automatic Amiga catalogs without retrying the download per game', async (t) => {
  const f = await setup(t, { 'amiga/First.adz': 'archive', 'amiga600/Second.hdz': 'hardfile' })
  let requests = 0
  mockProvider(t, (url) => {
    requests += 1
    assert.ok(decodeURIComponent(url.pathname).endsWith('/Commodore - Amiga.rdb'))
    return new Response(null, { status: 503 })
  })
  f.mounted.updateSettings({ automaticMetadata: true })
  await f.mounted.enrichPending()
  assert.equal(requests, 1)
  const first = f.library.select().from(romTable).all()
  for (const rom of first) {
    assert.equal(rom.mountedSource?.metadata, 'error')
    assert.equal(rom.mountedSource?.metadataOutcome, 'error')
    assert.match(rom.mountedSource?.metadataError || '', /catalog is temporarily unavailable/u)
  }
  await f.mounted.enrichPending()
  assert.equal(requests, 1, 'a fresh failure must not be treated as a pre-upgrade miss')
  for (const rom of first) {
    assert.ok(rom.mountedSource)
    await f.library
      .update(romTable)
      .set({ mountedSource: { ...rom.mountedSource, metadataAttemptedAt: Date.now() - 300_001 } })
      .where(eq(romTable.id, rom.id))
  }
  await f.mounted.enrichPending()
  assert.equal(requests, 2)
})

function mockComputerCatalog(t: TestContext) {
  const { getEntries } = Libretrodb.prototype
  t.mock.method(Libretrodb.prototype, 'getEntries', function entries(this: Libretrodb<string>) {
    return [
      ...getEntries.call(this),
      { md5: '0'.repeat(32), name: 'Agony (Disk 1)', rom_name: 'Agony (1992)(Psygnosis)(Disk 1 of 3)[a].adf' },
      {
        md5: createHash('md5').update('synthetic disk').digest('hex').toUpperCase(),
        name: 'Agony (Disk 1)',
        rom_name: 'Agony (1992)(Psygnosis)(Disk 1 of 3).adf',
      },
      { name: 'Agony (Disk 2)', rom_name: 'Agony (1992)(Psygnosis)(Disk 2 of 3).adf' },
      { name: 'Breathless (AGA) (Disk 1)', rom_name: 'Breathless (1996)(Power Computing)(AGA)(Disk 1 of 3).adf' },
      { name: 'Super Stardust (Europe) (AGA)', rom_name: 'SuperStardust_v1.2_AGA_0175.lha' },
      { name: 'Waxworks (Europe)', rom_name: 'Waxworks_v1.1_2274.lha' },
      { name: 'Waxworks (Europe) (1993)(Accolade)', publisher: 'Accolade', releaseyear: 1993 },
      { name: 'Lemmings (Europe)' },
      { name: 'Different games', rom_name: 'Shared_v1.0.lha' },
      { name: 'Unrelated title', rom_name: 'Shared_v1.0.lha' },
      { name: 'Unrelated title [1234]', rom_name: 'SpellBook.pdf' },
    ]
  })
}

await it('loads the larger Amiga catalog and retries exact then base-title covers on the pinned mirror', async (t) => {
  const relative = 'AmigaWHDLoad/Private folder/Untitled.lha'
  const f = await setup(t, { [relative]: 'synthetic intact archive' })
  mockComputerCatalog(t)
  const [rom] = f.library.select().from(romTable).all()
  const catalogUrl =
    'https://raw.githubusercontent.com/libretro/libretro-database/90601bff67dba7057381292f17e08ed2cecbd6dc/rdb/Commodore%20-%20Amiga.rdb'
  const origin = 'https://thumbnails.libretro.com/Commodore - Amiga/Named_Boxarts/'
  const mirror =
    'https://cdn.jsdelivr.net/gh/libretro-thumbnails/Commodore_-_Amiga@5d3d2d0788344c5606a28bc99210424d9278fcdc/Named_Boxarts/'
  const covers: string[] = []
  let catalogRequests = 0
  mockProvider(t, (url, init) => {
    assert.equal(init?.redirect, 'error')
    if (url.origin === 'https://raw.githubusercontent.com') {
      assert.equal(url.href, catalogUrl)
      catalogRequests += 1
      return new Response(syntheticCatalog('nes'), {
        headers: {
          'Content-Length': String(catalogRequests === 1 ? 11 * 1024 * 1024 + 1 : 11_023_578),
          'Content-Type': 'application/octet-stream',
        },
      })
    }
    const cover = decodeURIComponent(url.href)
    covers.push(cover)
    return cover === `${mirror}Circuit Lantern II.png`
      ? new Response(syntheticCover(), { headers: { 'Content-Type': 'image/png' } })
      : new Response(null, { status: 404 })
  })
  const endpoint = `${rom.id}/match`
  await assertProblem(f.request(`${endpoint}?query=lantern`, undefined, 502), 'catalog-provider')
  const patch = new FormData()
  patch.set('gameDescription', 'Keep my notes')
  await f.request(rom.id, { body: patch, method: 'PATCH' })
  const result = await f.request(`${endpoint}?query=lantern`)
  const { candidates, snapshot } = matchesSchema.parse(await result.json())
  const choice = candidates.find(({ name }) => name === catalogTitles.sequel)
  assert.ok(choice)
  await assertArtwork(f.request(endpoint, post({ candidateId: choice.id, snapshot })), 'ready')
  const matched = f.byId(rom.id)
  assert.equal(matched.gameName, choice.name)
  assert.equal(matched.gameDescription, 'Keep my notes')
  assert.ok(matched.gameBoxartFileIds)
  assert.deepEqual(await readFile(path.join(f.storage, matched.gameBoxartFileIds)), syntheticCover())
  assert.equal(await readFile(path.join(f.roms, relative), 'utf8'), 'synthetic intact archive')
  assert.equal(catalogRequests, 2)
  const expected = [
    `${origin}${choice.name}.png`,
    `${mirror}${choice.name}.png`,
    `${origin}Circuit Lantern II.png`,
    `${mirror}Circuit Lantern II.png`,
  ]
  assert.deepEqual(covers, expected)
  const retry = `${rom.id}/retry-artwork`
  await assertArtwork(f.request(retry, post()), 'ready')
  assert.deepEqual(covers, [...expected, ...expected])
  process.env.RETROASSEMBLY_RUN_TIME_SHARED_ROM_METADATA_ENABLED = 'false'
  await assertProblem(f.request(retry, post(), 403), 'metadata-policy')
  assert.deepEqual(covers, [...expected, ...expected])
})

await it('prefers an exact ADF digest, accepts intact Amiga media and requires consistent playlist identities', async (t) => {
  const f = await setup(t, {
    'amiga/Agony.adf': 'unrecognized bytes',
    'amiga/Agony.hdz': 'intact hardfile',
    'amiga/Breathless (1995)(Fields Of Vision)(AGA).hdz': 'different release',
    'amiga/Private folder/Lemmings.adf': 'synthetic disk',
    'amiga/SpellBook.adz': 'not a manual',
    'Amiga600/Agony (1992)(Psygnosis)(Disk 1 of 3).adz': 'intact floppy',
    'Amiga1200/Mixed.m3u/Agony.adz': 'first game',
    'Amiga1200/Mixed.m3u/Lemmings.adz': 'other game',
    'Amiga1200/Mixed.m3u/Mixed.m3u': 'Agony.adz\nLemmings.adz',
    'Amiga1200/Set.m3u/Agony (Disk 1 of 2).adz': 'first floppy',
    'Amiga1200/Set.m3u/Agony (Disk 2 of 2).adz': 'second floppy',
    'WHDLoad/Shared_v1.0.zip': 'ambiguous alias',
    'WHDLoad/SuperStardust_v1.2_AGA_0175.lha': 'original archive',
  })
  mockComputerCatalog(t)
  const covers: string[] = []
  let regional = false
  mockProvider(t, (url) => {
    if (url.origin === 'https://raw.githubusercontent.com') {
      assert.ok(decodeURIComponent(url.pathname).endsWith('/Commodore - Amiga.rdb'))
      return new Response(syntheticCatalog('nes'), { headers: { 'Content-Type': 'application/octet-stream' } })
    }
    const { name } = path.posix.parse(decodeURIComponent(url.pathname))
    covers.push(name)
    return name === 'Agony' || name === 'Breathless' || (regional && name === 'Super Stardust (Europe) (AGA)')
      ? new Response(syntheticCover(), { headers: { 'Content-Type': 'image/png' } })
      : new Response(null, { status: 404 })
  })
  f.mounted.updateSettings({ automaticMetadata: true })
  await f.mounted.enrichPending()
  const rows = f.library.select().from(romTable).all()
  function row(name: string) {
    const found = rows.find((rom) => rom.fileName === name)
    assert.ok(found, name)
    return found
  }
  const renamed = row('Private folder/Lemmings.adf')
  assert.equal(renamed.mountedSource?.identification?.confidence, 'content')
  assert.equal(renamed.gameName, 'Agony')
  assert.equal(renamed.gamePublisher, 'Psygnosis')
  assert.equal(renamed.gameReleaseYear, 1992)
  const different = row('Breathless (1995)(Fields Of Vision)(AGA).hdz')
  assert.equal(different.gameName, 'Breathless')
  assert.equal(different.gameReleaseYear, null)
  assert.equal(different.gamePublisher, null)
  assert.equal(different.mountedSource?.catalogMatch?.id, undefined)
  assert.deepEqual(different.mountedSource?.catalogMatch?.coverNames, ['Breathless'])
  assert.equal(different.mountedSource?.artwork, 'ready')
  for (const file of ['Agony.adf', 'Agony.hdz', 'Agony (1992)(Psygnosis)(Disk 1 of 3).adz', 'Set.m3u/Set.m3u']) {
    const rom = row(file)
    assert.equal(rom.gameName, 'Agony', file)
    assert.equal(rom.mountedSource?.identification?.confidence, 'filename')
    assert.equal(rom.mountedSource?.artwork, 'ready')
  }
  for (const file of ['Mixed.m3u/Mixed.m3u', 'Shared_v1.0.zip', 'SpellBook.adz']) {
    assert.equal(row(file).mountedSource?.metadataOutcome, 'no-match')
  }
  const grouped = rows.filter((rom) => rom.mountedSource?.groupedBy)
  assert.equal(grouped.length, 4)
  assert.ok(grouped.every((rom) => !rom.mountedSource?.identification))
  const whd = row('SuperStardust_v1.2_AGA_0175.lha')
  assert.equal(whd.gameName, 'Super Stardust')
  assert.equal(whd.mountedSource?.artwork, 'missing')
  assert.equal(whd.mountedSource?.identification?.mode, 'name-only')
  assert.deepEqual(
    covers.filter((name) => name.startsWith('Super Stardust')),
    ['Super Stardust', 'Super Stardust', 'Super Stardust (Europe) (AGA)', 'Super Stardust (Europe) (AGA)'],
  )
  regional = true
  covers.length = 0
  await enrichMountedRom(f.library, whd)
  assert.deepEqual(covers, [], 'a metadata refresh honors the negative artwork cache')
  await assertArtwork(f.request(`${whd.id}/retry-artwork`, post()), 'ready')
  assert.deepEqual(covers, ['Super Stardust', 'Super Stardust', 'Super Stardust (Europe) (AGA)'])
  assert.equal(f.byId(whd.id).gameName, whd.gameName)
})

await it('recovers an undated regional cover without assigning a conflicting release year', async (t) => {
  const f = await setup(t, { 'amiga/Waxworks (1992)(Accolade).hdz': 'hardfile' })
  mockComputerCatalog(t)
  const requests: string[] = []
  mockProvider(t, (url) => {
    if (url.origin === 'https://raw.githubusercontent.com') {
      return new Response(syntheticCatalog('nes'), { headers: { 'Content-Type': 'application/octet-stream' } })
    }
    const { name } = path.posix.parse(decodeURIComponent(url.pathname))
    requests.push(name)
    return name === 'Waxworks (Europe)'
      ? new Response(syntheticCover(), { headers: { 'Content-Type': 'image/png' } })
      : new Response(null, { status: 404 })
  })
  const [rom] = f.library.select().from(romTable).all()
  const result = await enrichMountedRom(f.library, rom)
  assert.equal(result.gameName, 'Waxworks')
  assert.equal(result.gamePublisher, null)
  assert.equal(result.gameReleaseYear, null)
  assert.equal(result.mountedSource?.catalogMatch?.id, undefined)
  assert.deepEqual(result.mountedSource?.catalogMatch?.coverNames, ['Waxworks', 'Waxworks (Europe)'])
  assert.deepEqual(requests, ['Waxworks', 'Waxworks', 'Waxworks (Europe)'])
  assert.equal(result.mountedSource?.artwork, 'ready')
  assert.ok(result.gameBoxartFileIds)
  assert.deepEqual(await readFile(path.join(f.storage, result.gameBoxartFileIds)), syntheticCover())
})

await it('distinguishes a catalog failure from no match and rejects a changed mounted revision', async (t) => {
  const arcadeFile = 'arcade/Unknown arcade.zip'
  const f = await setup(t, {
    [arcadeFile]: 'arcade fixture',
    'PCENGINECD/Synthetic disc.bin': 'disc fixture',
    'psx/Unused.chd': 'PS1 disc fixture',
    'supergrafx/Synthetic cart.pce': 'SuperGrafx fixture',
  })
  const rows = f.library.select().from(romTable).all()
  const arcade = rows.find(({ platform }) => platform === 'arcade')
  const psx = rows.find(({ platform }) => platform === 'psx')
  assert.ok(arcade && psx)
  let requests = 0
  mockProvider(t, (url, init) => {
    assert.equal(url.origin, 'https://raw.githubusercontent.com')
    assert.equal(init?.redirect, 'error')
    requests += 1
    if (url.pathname.endsWith('/MAME.rdb')) {
      return new Response(syntheticCatalog('arcade'), { headers: { 'Content-Type': 'application/octet-stream' } })
    }
    assert.ok(url.pathname.endsWith('/Sony%20-%20PlayStation.rdb'))
    return new Response('Oversized fixture', {
      headers: { 'Content-Length': `${11 * 1024 * 1024}`, 'Content-Type': 'application/octet-stream' },
    })
  })
  const wrongScopes = rows.filter(({ platform }) => platform === 'pcengine')
  assert.equal(wrongScopes.length, 2)
  for (const { id } of wrongScopes) {
    await assertProblem(f.request(`${id}/match?query=any`, undefined, 422), 'catalog-unsupported')
    const forged = { candidateId: '0'.repeat(64), snapshot: '0'.repeat(64) }
    await assertProblem(f.request(`${id}/match`, post(forged), 422), 'catalog-unsupported')
  }
  assert.equal(requests, 0, 'cartridge catalog must not be downloaded for PC Engine CD or SuperGrafx')
  await assertProblem(f.request(`${psx.id}/match?query=any`, undefined, 502), 'catalog-provider')
  assert.deepEqual(f.byId(psx.id), psx)
  const response = await f.request(`${arcade.id}/match?query=lntrn`)
  const { candidates, snapshot } = matchesSchema.parse(await response.json())
  assert.deepEqual(
    candidates.map(({ name, shortName }) => [name, shortName]),
    [['Lantern’s Circuit (World)', 'lntrn']],
  )
  await writeFile(path.join(f.roms, arcadeFile), 'Changed source replacement')
  await assertProblem(
    f.request(`${arcade.id}/match`, post({ candidateId: candidates[0].id, snapshot }), 409),
    'metadata-stale',
  )
  assert.deepEqual(f.byId(arcade.id), arcade)
  assert.equal(requests, 2)
})

await it('preserves only changed full-form fields on a later catalog selection', async (t) => {
  const f = await setup(t, { 'famicom/Existing identification.nes': 'synthetic Famicom fixture' })
  const [indexed] = f.library.select().from(romTable).all()
  assert.ok(indexed.mountedSource)
  assert.equal(indexed.platform, 'nes')
  const releaseDate = new Date('1991-08-04T12:37:00Z')
  await f.library
    .update(romTable)
    .set({
      gameDescription: 'Old provider description',
      gameDeveloper: 'Old provider developer',
      gameGenres: '',
      gameName: 'Existing identification',
      gameReleaseDate: releaseDate,
      mountedSource: { ...indexed.mountedSource, metadata: 'ready', metadataOutcome: 'matched' },
    })
    .where(eq(romTable.id, indexed.id))
  const before = f.byId(indexed.id)
  const form = new FormData()
  for (const [field, value] of Object.entries({
    gameDescription: 'Old provider description',
    gameDeveloper: 'Old provider developer',
    gameGenres: '',
    gameName: 'Existing identification',
    gamePlayers: 'unknown',
    gamePublisher: '',
    gameReleaseDate: '08/04/1991',
  })) {
    form.set(field, value)
  }
  const edit = { body: form, headers: { 'Accept-Language': 'en' }, method: 'PATCH' }
  await f.request(indexed.id, edit)
  assert.deepEqual(f.byId(indexed.id), before, 'a no-op does not write, round the date, or disable automatic updates')

  form.set('gameDescription', 'Only my description')
  await f.request(indexed.id, edit)
  const edited = f.byId(indexed.id)
  assert.deepEqual(edited.mountedSource?.manualMetadataFields, ['gameDescription'])
  assert.deepEqual(edited.gameReleaseDate, releaseDate)

  mockProvider(t, (url) => {
    if (url.origin === 'https://raw.githubusercontent.com') {
      assert.match(url.pathname, /\/Nintendo%20-%20Nintendo%20Entertainment%20System\.rdb$/u)
      return new Response(syntheticCatalog('nes'), { headers: { 'Content-Type': 'application/octet-stream' } })
    }
    return new Response(null, { status: 404 })
  })
  const results = await f.request(`${indexed.id}/match?query=circuit`)
  const { candidates, snapshot } = matchesSchema.parse(await results.json())
  const sequel = candidates.find(({ name }) => name === catalogTitles.sequel)
  assert.ok(sequel)
  await assertArtwork(f.request(`${indexed.id}/match`, post({ candidateId: sequel.id, snapshot })), 'missing')
  const matched = f.byId(indexed.id)
  assert.equal(matched.gameName, catalogTitles.sequel)
  assert.equal(matched.gameDescription, 'Only my description')
  assert.equal(matched.gameDeveloper, 'Synthetic Works')
  assert.equal(matched.gameReleaseDate, null)
  assert.equal(matched.gameReleaseYear, 1996)

  assert.ok(matched.mountedSource)
  await f.library
    .update(romTable)
    .set({
      gameDeveloper: 'Curated before field-level tracking',
      mountedSource: { ...matched.mountedSource, catalogMatch: undefined, manualMetadataFields: undefined },
    })
    .where(eq(romTable.id, indexed.id))
  const legacySearch = await f.request(`${indexed.id}/match?query=circuit`)
  const legacy = matchesSchema.parse(await legacySearch.json())
  const original = legacy.candidates.find(({ name }) => name === catalogTitles.original)
  assert.ok(original)
  await assertArtwork(
    f.request(`${indexed.id}/match`, post({ candidateId: original.id, snapshot: legacy.snapshot })),
    'missing',
  )
  assert.equal(f.byId(indexed.id).gameDeveloper, 'Curated before field-level tracking')
})

await it('uses only authorized legacy provider artwork, including title and gameplay screenshots', () => {
  const source = {
    artwork: 'missing',
    available: true,
    metadata: 'ready',
    path: 'nes/Game.nes',
    revision: 'fixture',
  } as const
  const legacy: Parameters<typeof getLegacyMountedCoverFallbacks>[0] = {
    fileName: 'Nested/Fixture cartridge.nes',
    gameBoxartFileIds: null,
    gameName: 'Legacy Lantern',
    mountedSource: source,
    platform: 'nes',
    rawGameMetadata: {
      launchbox: { name: 'Legacy Lantern' },
      libretro: { name: 'Legacy Lantern (World)', platform: 'Nintendo - Nintendo Entertainment System' },
    },
  }
  const enabled = getLegacyMountedCoverFallbacks(legacy, true).map((url) => new URL(url))
  assert.deepEqual(
    enabled.slice(0, 3).map((url) => decodeURIComponent(url.pathname)),
    ['Boxarts', 'Titles', 'Snaps'].map(
      (type) => `/Nintendo - Nintendo Entertainment System/Named_${type}/Legacy Lantern (World).png`,
    ),
  )
  assert.ok(enabled.some((url) => url.origin === 'https://cdn.jsdelivr.net' && url.pathname.includes('/Named_Titles/')))
  assert.ok(enabled.some((url) => decodeURIComponent(url.pathname).endsWith('/Fixture cartridge.png')))
  assert.deepEqual(getLegacyMountedCoverFallbacks(legacy, false), [])
  for (const rom of [
    { ...legacy, gameBoxartFileIds: 'attachments/fixture/manual.png' },
    { ...legacy, mountedSource: { ...source, artwork: 'manual' as const } },
    { ...legacy, mountedSource: { ...source, artworkMatch: { name: 'Chosen cover' } } },
    { ...legacy, mountedSource: { ...source, catalogMatch: { id: 'another', name: 'Chosen title' } } },
    { ...legacy, gameName: 'Replaced by a new title' },
    { ...legacy, rawGameMetadata: null },
    {
      ...legacy,
      rawGameMetadata: {
        libretro: { name: 'Legacy Lantern', platform: 'Nintendo - Nintendo 64' },
      },
    },
  ]) {
    assert.deepEqual(getLegacyMountedCoverFallbacks(rom, true), [])
  }
})

await it('keeps the digest authoritative, uses only the ZIP payload basename, and falls back to the outer basename', async (t) => {
  const payload = new Uint8Array([1, 2, 3])
  const zip = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false })
  await zip.add('synthetic/Filename association.nes', new Uint8ArrayReader(payload))
  const archive = await zip.close()
  const zipPath = 'nes/other folder/Archive association.zip'
  const f = await setup(t, { [zipPath]: archive, 'n64/Cartridge.z64': 'N64 fixture' })
  const rows = f.library.select().from(romTable).all()
  const nes = rows.find(({ platform }) => platform === 'nes')
  const n64 = rows.find(({ platform }) => platform === 'n64')
  assert.ok(nes && n64)
  const md5 = createHash('md5').update(payload).digest('hex')
  let hashFound = true
  const names: string[] = []
  const coverRequests: string[] = []
  mockProvider(t, (url, init) => {
    if (url.origin === 'https://metadata.fixture.invalid') {
      assert.equal(url.pathname, '/api/v1/metadata/identify')
      const request = z
        .object({ files: z.array(z.object({ md5: z.string().optional(), name: z.string() })), platform: z.string() })
        .parse(JSON.parse(String(init?.body)))
      const [file] = request.files
      assert.ok(file)
      names.push(file.name)
      if (request.platform === 'n64') {
        return Response.json([{ libretro: { name: catalogTitles.n64 } }])
      }
      if (file.name === 'Filename association.nes') {
        assert.equal(file.md5, md5)
        return hashFound ? Response.json([{ libretro: { md5, name: 'Real hash match' } }]) : Response.json([{}])
      }
      assert.deepEqual(file, { name: 'Archive association.zip' })
      return Response.json([{ libretro: { name: 'Outer fallback match' } }])
    }
    assert.equal(init?.redirect, 'error')
    const file = decodeURIComponent(url.pathname)
    coverRequests.push(file)
    return url.origin === 'https://thumbnails.libretro.com'
      ? new Response(null, { status: 404 })
      : new Response(syntheticCover(), { headers: { 'Content-Type': 'image/png' } })
  })

  const exact = await enrichMountedRom(f.library, nes, { root: f.configuration.roms })
  assert.equal(exact.gameName, 'Real hash match')
  assert.equal(exact.mountedSource?.identification?.confidence, 'content')
  assert.deepEqual(names, ['Filename association.nes'])
  hashFound = false
  const fallback = await enrichMountedRom(f.library, exact, { root: f.configuration.roms })
  assert.equal(fallback.gameName, 'Outer fallback match')
  assert.equal(fallback.mountedSource?.identification?.confidence, 'filename')
  assert.deepEqual(names, ['Filename association.nes', 'Filename association.nes', 'Archive association.zip'])
  assert.equal(digest(await readFile(path.join(f.roms, zipPath))), digest(archive))

  const captured = await enrichMountedRom(f.library, n64, { root: f.configuration.roms })
  assert.equal(captured.mountedSource?.artwork, 'ready')
  assert.equal(getMountedCoverUrl('n64', catalogTitles.n64).origin, 'https://thumbnails.libretro.com')
  assert.deepEqual(coverRequests.slice(-2), [
    `/Nintendo - Nintendo 64/Named_Boxarts/${catalogTitles.n64}.png`,
    `/gh/libretro-thumbnails/Nintendo_-_Nintendo_64@ff0badea277f2d2d15e9008b04f1a0fd6abc40a3/Named_Boxarts/${catalogTitles.n64}.png`,
  ])
})
