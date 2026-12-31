import { fork, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import { z } from 'zod'
import {
  atariCatalogTitles,
  atariProviderMetadata,
  catalogTitles,
  syntheticCover,
} from './fixtures/synthetic-catalog.ts'
import { esdeGames, writeSyntheticEsde } from './fixtures/synthetic-esde.ts'

const romSchema = z.object({
  fileName: z.string(),
  gameBoxartFileIds: z.string().nullable(),
  gameDescription: z.string().nullable(),
  gameName: z.string().nullable(),
  id: z.string(),
  launchboxGameId: z.number().nullable(),
  libretroGameId: z.string().nullable(),
  platform: z.string(),
  rawGameMetadata: z.record(z.string(), z.unknown()).nullable(),
})

const esdeMedia = z.object({
  fileId: z.string().regex(/^mounted\/esde\/[^/]+\.[a-z0-9]+$/u),
  kind: z.string(),
})
const esdeRom = romSchema.pick({ fileName: true, id: true }).extend({
  mountedSource: z.object({ esde: z.object({ media: z.array(esdeMedia) }) }),
})

function hash(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex')
}

function appAddress(origin: string, basePath: string) {
  return function appUrl(relative: string) {
    return `${origin}${basePath}${relative}`
  }
}

function waitForOrigin(server: ChildProcess, providers: string[]) {
  return new Promise<string>(function listen(resolve, reject) {
    const timeout = setTimeout(() => reject(new Error('Isolated production server did not start')), 15_000)
    server.once('error', reject)
    server.once('exit', (code) => {
      clearTimeout(timeout)
      reject(new Error(`Isolated production server exited (${code})`))
    })
    server.on('message', (message) => {
      if (typeof message === 'object' && message) {
        if ('port' in message) {
          clearTimeout(timeout)
          resolve(`http://127.0.0.1:${message.port}`)
        } else if ('provider' in message && typeof message.provider === 'string') {
          providers.push(message.provider)
        }
      }
    })
  })
}

async function withMetadataHost(
  { basePath, esde = false, root }: { basePath: string; esde?: boolean; root: string },
  run: (origin: string, providers: string[]) => Promise<void>,
) {
  const dataDirectory = path.join(root, 'data')
  let server: ChildProcess | undefined
  let logs = ''
  const providers: string[] = []
  try {
    await mkdir(dataDirectory)
    const host = path.join(root, 'host.mjs')
    await build({
      bundle: true,
      entryPoints: ['tests/e2e/fixtures/mounted-metadata-host.ts'],
      format: 'esm',
      outfile: host,
      packages: 'external',
      platform: 'node',
    })
    server = fork(host, {
      env: {
        ...process.env,
        BASE_URL: basePath,
        NODE_ENV: 'production',
        RETROASSEMBLY_RUN_TIME_DATA_DIRECTORY: dataDirectory,
        RETROASSEMBLY_RUN_TIME_ENABLE_SHARED_ROM_LIBRARY: 'true',
        RETROASSEMBLY_RUN_TIME_ESDE_GAMELISTS_DIRECTORY: esde ? path.join(root, 'gamelists') : '',
        RETROASSEMBLY_RUN_TIME_ESDE_MEDIA_DIRECTORY: esde ? path.join(root, 'downloaded_media') : '',
        RETROASSEMBLY_RUN_TIME_MSLEUTH_FALLBACK_HOST: '',
        RETROASSEMBLY_RUN_TIME_MSLEUTH_HOST: 'https://metadata.fixture.invalid',
        RETROASSEMBLY_RUN_TIME_OIDC_CLIENT_ID: '',
        RETROASSEMBLY_RUN_TIME_OIDC_CLIENT_SECRET: '',
        RETROASSEMBLY_RUN_TIME_OIDC_ISSUER: '',
        RETROASSEMBLY_RUN_TIME_SHARED_BIOS_DIRECTORY: '',
        RETROASSEMBLY_RUN_TIME_SHARED_LIBRARY_ONLY: 'true',
        RETROASSEMBLY_RUN_TIME_SHARED_ROM_DIRECTORY: path.join(root, 'roms'),
        RETROASSEMBLY_RUN_TIME_SHARED_ROM_METADATA_ENABLED: esde ? 'false' : 'true',
        RETROASSEMBLY_RUN_TIME_SHARED_ROM_SCAN_INTERVAL: '0',
        RETROASSEMBLY_RUN_TIME_STORAGE_DIRECTORY: path.join(dataDirectory, 'storage'),
        RETROASSEMBLY_RUN_TIME_SUPABASE_ANON_KEY: '',
        RETROASSEMBLY_RUN_TIME_SUPABASE_URL: '',
      },
      execArgv: [],
      silent: true,
    })
    server.stdout?.on('data', (line) => {
      logs += String(line)
    })
    server.stderr?.on('data', (line) => {
      logs += String(line)
    })
    const origin = await waitForOrigin(server, providers)
    await run(origin, providers)
  } finally {
    const started = server
    if (started?.exitCode === null) {
      await new Promise<void>(function stop(resolve) {
        started.once('close', () => resolve())
        started.kill()
      })
    }
    if (logs) {
      await test.info().attach('isolated-node-server', { body: logs, contentType: 'text/plain' })
    }
    await rm(root, { force: true, recursive: true })
  }
}

for (const basePath of ['', '/fixtures/retro']) {
  test(`chooses and repairs a mounted title in the production UI at ${basePath || '/'}`, async ({ page }, testInfo) => {
    const root = path.resolve('node_modules/.cache', `metadata-browser-${randomUUID()}`)
    const romDirectory = path.join(root, 'roms', 'nes')
    const atariDirectory = path.join(root, 'roms', 'atari7800')
    const fixtureFile = path.join(romDirectory, 'Unknown cartridge.nes')
    const atariFile = path.join(atariDirectory, 'Fixture cartridge.a78')
    await mkdir(romDirectory, { recursive: true })
    await mkdir(atariDirectory, { recursive: true })
    await writeFile(fixtureFile, 'Synthetic fixture; not an actual commercial game.')
    await writeFile(atariFile, 'Synthetic Atari 7800 fixture; not an actual commercial game.')
    const initialHash = hash(await readFile(fixtureFile))
    const atariHash = hash(await readFile(atariFile))
    const { mtimeMs } = await stat(fixtureFile)
    const initialAtariStat = await stat(atariFile)
    await withMetadataHost({ basePath, root }, async (origin, providers) => {
      const appUrl = appAddress(origin, basePath)
      const externalProviderRequests: string[] = []
      const legacyArtworkRequests: string[] = []
      const legacyCover = syntheticCover()
      await page.route('**/*', (route) => {
        const { origin: requestedOrigin, pathname } = new URL(route.request().url())
        if (requestedOrigin === origin) {
          return route.continue()
        }
        if (requestedOrigin === 'https://img.youtube.com' && pathname === '/vi/RAfixture78/mqdefault.jpg') {
          return route.fulfill({
            body: legacyCover,
            contentType: 'image/png',
            headers: { 'Access-Control-Allow-Origin': '*' },
          })
        }
        if (
          requestedOrigin === 'https://thumbnails.libretro.com' &&
          decodeURIComponent(pathname).endsWith(`/${atariCatalogTitles.current}.png`)
        ) {
          return /\/Named_(?:Titles|Snaps)\//u.test(pathname)
            ? route.fulfill({ body: legacyCover, contentType: 'image/png' })
            : route.fulfill({ status: 404 })
        }
        if (
          requestedOrigin === 'https://thumbnails.libretro.com' &&
          decodeURIComponent(pathname).endsWith('/Legacy Lantern (World).png')
        ) {
          legacyArtworkRequests.push(pathname)
          return pathname.includes('/Named_Titles/')
            ? route.fulfill({ body: legacyCover, contentType: 'image/png' })
            : route.fulfill({ status: 404 })
        }
        if (
          ['https://raw.githubusercontent.com', 'https://thumbnails.libretro.com'].includes(requestedOrigin) ||
          route.request().url().includes('/libretro-thumbnails/')
        ) {
          externalProviderRequests.push(route.request().url())
        }
        return route.abort()
      })
      const registered = await page.request.post(appUrl('/api/v1/auth/register'), {
        form: { password: `fixture-only-${randomUUID()}`, username: 'repair-test' },
      })
      expect(registered.status(), await registered.text()).toBe(200)
      const response = await page.request.get(appUrl('/api/v1/roms'))
      const { roms } = z.object({ roms: z.array(romSchema) }).parse(await response.json())
      expect(roms.map(({ fileName }) => fileName).toSorted()).toEqual([
        'Fixture cartridge.a78',
        'Unknown cartridge.nes',
      ])
      const rom = romSchema.parse(roms.find(({ platform }) => platform === 'nes'))
      const atari = romSchema.parse(roms.find(({ platform }) => platform === 'atari7800'))
      const detailsUrl = appUrl(`/library/platform/nes/rom/${encodeURIComponent(rom.fileName)}?rom_id=${rom.id}`)
      await page.goto(detailsUrl)
      await expect(page.getByRole('heading', { name: 'Unknown cartridge' })).toBeVisible()
      expect(providers).toEqual([])

      await page.getByRole('button', { name: 'Find match' }).click()
      const dialog = page.getByRole('dialog', { name: 'Find match' })
      const query = dialog.getByRole('textbox', { name: 'Game title or arcade set name' })
      await query.fill('not in this catalog')
      await query.press('Enter')
      await expect(dialog.getByText('No matches on this platform.', { exact: false })).toBeVisible()
      await query.fill('circuit lan')
      await dialog.getByRole('button', { name: 'Search' }).click()
      await expect(dialog.getByRole('button', { name: 'Use full match' })).toHaveCount(3)
      const sequel = dialog.getByRole('listitem').filter({ hasText: catalogTitles.sequel })
      const fullMatch = sequel.getByRole('button', { name: 'Use full match' })
      await expect(fullMatch).toHaveAccessibleDescription(/Circuit Lantern II.*Europe.*Rev 1.*1996/u)
      const unedited = await page.request.get(appUrl(`/api/v1/roms/${rom.id}`))
      const uneditedRom = romSchema.parse(await unedited.json())
      expect(uneditedRom.gameName).toBeNull()
      expect(providers).toEqual(['https://raw.githubusercontent.com'])

      const screenshot = await page.screenshot({
        animations: 'disabled',
        path: basePath ? undefined : process.env.RETROASSEMBLY_MOUNTED_METADATA_SCREENSHOT,
      })
      await testInfo.attach('mounted-metadata-match-results', { body: screenshot, contentType: 'image/png' })

      await fullMatch.click()
      await expect(dialog.getByText('Match saved. No replacement cover was found.')).toBeVisible()
      await dialog.getByRole('button', { name: 'Close' }).click()
      await page.reload()
      await expect(page).toHaveURL(detailsUrl)
      await expect(page.getByRole('heading', { name: 'Circuit Lantern II' })).toBeVisible()
      await expect(page.getByText('No replacement cover was found.')).toBeVisible()
      await expect(page.getByText('1996', { exact: true })).toBeVisible()

      await page.getByRole('button', { name: 'Retry cover art' }).click()
      await expect(page.getByText('Cover art is ready.')).toBeVisible()
      const repaired = await page.request.get(appUrl(`/api/v1/roms/${rom.id}`))
      const { gameBoxartFileIds } = romSchema.parse(await repaired.json())
      const fileId = z
        .string()
        .regex(/^metadata\//u)
        .parse(gameBoxartFileIds)
      const coverPath = `/api/v1/files/${encodeURIComponent(fileId)}`
      const art = await page.request.get(appUrl(coverPath))
      expect(art.status()).toBe(200)
      expect(hash(await art.body())).toBe(hash(syntheticCover()))
      await page.reload()
      const renderedCover = page.locator(`a img[src="${basePath}${coverPath}"]`).first()
      await expect(renderedCover).toBeVisible()
      await expect(renderedCover).toHaveJSProperty('naturalWidth', 96)

      const refresh = page.waitForResponse(
        (result) =>
          result.url() === appUrl(`/api/v1/roms/${rom.id}/retry-artwork`) && result.request().method() === 'POST',
      )
      await page.getByRole('button', { name: 'Retry cover art' }).click()
      const refreshedResponse = await refresh
      expect(refreshedResponse.status()).toBe(200)
      const refreshed = await page.request.get(appUrl(`/api/v1/roms/${rom.id}`))
      const newArt = romSchema.parse(await refreshed.json())
      expect(newArt.gameBoxartFileIds).not.toBe(gameBoxartFileIds)
      const replacementId = z
        .string()
        .regex(/^metadata\//u)
        .parse(newArt.gameBoxartFileIds)
      const replacement = await page.request.get(appUrl(`/api/v1/files/${encodeURIComponent(replacementId)}`))
      expect(replacement.status()).toBe(200)
      expect(hash(await replacement.body())).toBe(hash(syntheticCover(2)))
      expect(providers).toEqual([
        'https://raw.githubusercontent.com',
        'https://thumbnails.libretro.com',
        'https://cdn.jsdelivr.net',
        'https://thumbnails.libretro.com',
        'https://cdn.jsdelivr.net',
        'https://thumbnails.libretro.com',
        'https://cdn.jsdelivr.net',
      ])
      expect(externalProviderRequests).toEqual([])

      const atariIdentified = await page.request.post(appUrl(`/api/v1/roms/${atari.id}/identify`), {
        data: { name: atariProviderMetadata.launchbox.name },
      })
      expect(atariIdentified.status(), await atariIdentified.text()).toBe(200)
      const atariBefore = romSchema.parse(await atariIdentified.json())
      expect(atariBefore.gameBoxartFileIds).toBeNull()
      expect(atariBefore.rawGameMetadata).toEqual(atariProviderMetadata)

      const automatic = appUrl('/api/v1/mounted-library')
      const enable = await page.request.patch(automatic, { data: { automaticMetadata: true } })
      expect(enable.status(), await enable.text()).toBe(200)
      await page.reload()
      await expect(
        page.locator(`a img[src="${basePath}/api/v1/files/${encodeURIComponent(replacementId)}"]`),
      ).toBeVisible()
      expect(externalProviderRequests).toEqual([])

      const legacy = await page.request.post(appUrl(`/api/v1/roms/${rom.id}/identify`), {
        data: { name: 'Legacy Lantern' },
      })
      expect(legacy.status(), await legacy.text()).toBe(200)
      await page.reload()
      const legacyArt = page.locator('a img[src^="https://thumbnails.libretro.com/"][src*="/Named_Titles/"]')
      await expect(legacyArt).toBeVisible()
      expect(legacyArtworkRequests.some((pathname) => pathname.includes('/Named_Boxarts/'))).toBe(true)

      const disable = await page.request.patch(automatic, { data: { automaticMetadata: false } })
      expect(disable.status()).toBe(200)
      legacyArtworkRequests.length = 0
      await page.reload({ waitUntil: 'networkidle' })
      await expect(legacyArt).toHaveCount(0)
      expect(legacyArtworkRequests).toEqual([])

      const reenable = await page.request.patch(automatic, { data: { automaticMetadata: true } })
      expect(reenable.status()).toBe(200)
      const remove = await page.request.delete(appUrl(`/api/v1/roms/${rom.id}/boxart`))
      expect(remove.status()).toBe(200)
      await page.reload({ waitUntil: 'networkidle' })
      await expect(legacyArt).toHaveCount(0)
      expect(legacyArtworkRequests.some((pathname) => pathname.includes('/Named_Boxarts/'))).toBe(false)

      const atariDetails = appUrl(
        `/library/platform/atari7800/rom/${encodeURIComponent(atari.fileName)}?rom_id=${atari.id}`,
      )
      await page.goto(atariDetails)
      const synopsis = page.getByText(atariProviderMetadata.launchbox.overview)
      const video = page.getByRole('img', { name: 'YouTube thumbnail' })
      await expect(synopsis).toBeVisible()
      await expect(video).toBeVisible()
      await page.getByRole('button', { name: 'Find match' }).click()
      await query.fill('copper')
      await dialog.getByRole('button', { name: 'Search' }).click()
      const alternate = dialog.getByRole('listitem').filter({ hasText: atariCatalogTitles.alternate })
      const coverOnly = alternate.getByRole('button', { name: 'Use cover only' })
      await expect(coverOnly).toHaveAccessibleDescription(/Copper Circuit.*USA.*Rev B/u)
      await expect(alternate.getByRole('button', { name: 'Use full match' })).toBeVisible()
      const coverOnlyScreenshot = await page.screenshot({
        animations: 'disabled',
        path: basePath ? undefined : process.env.RETROASSEMBLY_MOUNTED_COVER_ONLY_SCREENSHOT,
      })
      await testInfo.attach('mounted-cover-only-repair', { body: coverOnlyScreenshot, contentType: 'image/png' })
      await coverOnly.click()
      await expect(dialog.getByRole('status')).toHaveText('Cover art is ready.')
      await dialog.getByRole('button', { name: 'Close' }).click()
      await page.reload()
      const repair = await page.request.get(appUrl(`/api/v1/roms/${atari.id}`))
      const { gameBoxartFileIds: atariCover, ...atariAfter } = romSchema.parse(await repair.json())
      expect(atariAfter).toEqual({
        fileName: atariBefore.fileName,
        gameDescription: atariBefore.gameDescription,
        gameName: atariBefore.gameName,
        id: atariBefore.id,
        launchboxGameId: atariBefore.launchboxGameId,
        libretroGameId: atariBefore.libretroGameId,
        platform: atariBefore.platform,
        rawGameMetadata: atariBefore.rawGameMetadata,
      })
      const atariCoverId = z
        .string()
        .regex(/^metadata\//u)
        .parse(atariCover)
      const atariCoverPath = `/api/v1/files/${encodeURIComponent(atariCoverId)}`
      const served = await page.request.get(appUrl(atariCoverPath))
      expect(served.status()).toBe(200)
      expect(hash(await served.body())).toBe(hash(syntheticCover()))
      await expect(page.locator(`a img[src="${basePath}${atariCoverPath}"]`)).toHaveJSProperty('naturalWidth', 96)
      await expect(synopsis).toBeVisible()
      await expect(video).toBeVisible()
      expect(hash(await readFile(atariFile))).toBe(atariHash)
      const finalAtariStat = await stat(atariFile)
      expect(finalAtariStat.mtimeMs).toBe(initialAtariStat.mtimeMs)
      expect(hash(await readFile(fixtureFile))).toBe(initialHash)
      const final = await stat(fixtureFile)
      expect(final.mtimeMs).toBe(mtimeMs)
    })
  })

  test(`renders offline ES-DE metadata and read-only media at ${basePath || '/'}`, async ({ page }, testInfo) => {
    const root = path.resolve('node_modules/.cache', `esde-browser-${randomUUID()}`)
    await page.setViewportSize({ height: 960, width: 1536 })
    await page.setContent('<h1>Signal Relay</h1><p>Match the lights to guide the beacon home.</p>')
    await writeSyntheticEsde(root, await page.pdf())
    await withMetadataHost({ basePath, esde: true, root }, async (origin, providers) => {
      const appUrl = appAddress(origin, basePath)
      const externalProviders: string[] = []
      await page.route('**/*', (route) => {
        const url = new URL(route.request().url())
        if (url.origin === origin) {
          return route.continue()
        }
        if (/libretro|youtube|metadata\.fixture\.invalid/iu.test(url.href)) {
          externalProviders.push(url.href)
        }
        return route.abort()
      })
      const registered = await page.request.post(appUrl('/api/v1/auth/register'), {
        form: { password: `fixture-only-${randomUUID()}`, username: 'esde-test' },
      })
      expect(registered.status(), await registered.text()).toBe(200)
      const response = await page.request.get(appUrl('/api/v1/roms'))
      expect(await response.text()).not.toContain(root)
      const { roms } = z.object({ roms: z.array(esdeRom) }).parse(await response.json())

      function filePath(id: string) {
        return `${basePath}/api/v1/files/${encodeURIComponent(id)}`
      }

      function findGame(stem: string) {
        const fileName = `${stem}.adz`
        const rom = roms.find((item) => item.fileName === fileName)
        if (!rom) {
          throw new Error(`Missing mounted fixture ${fileName}`)
        }
        const files = Object.fromEntries(
          rom.mountedSource.esde.media.map(({ fileId, kind }) => [kind, filePath(fileId)]),
        )
        const card = page.locator('main .game-entry').and(page.getByTitle(fileName, { exact: true }))
        return { card, files, id: rom.id }
      }

      for (const { images, stem, system } of esdeGames) {
        if (new URL(page.url()).pathname !== `${basePath}/library/platform/${system}`) {
          await page.goto(appUrl(`/library/platform/${system}`))
        }
        const { card, files } = findGame(stem)
        const [preferred] = images
        const image = card.locator(`img[src="${files[preferred]}"]`)
        await expect(image).toHaveJSProperty('naturalWidth', preferred === 'screenshots' ? 128 : 96)
      }
      const { card, files, id } = findGame(esdeGames[0].stem)
      await page.goto(appUrl('/library/platform/amiga600'))
      await expect(card.getByText('Signal Relay', { exact: true })).toBeVisible()
      await card.click()
      await expect(page.getByRole('heading', { name: 'Signal Relay' })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Find match' })).toBeDisabled()
      for (const text of ['Match the lights & guide the beacon home.', 'Signal Lab', 'Beacon Works', 'Puzzle', '2']) {
        await expect(page.getByText(text, { exact: true })).toBeVisible()
      }
      await expect(page.getByText('07/23/1989')).toBeVisible()
      await expect(page.locator(`a[href="${files.covers}"] img`)).toHaveJSProperty('naturalWidth', 96)
      await expect(page.locator(`button img[src="${files.covers}"]`)).toHaveCount(0)
      await expect(page.locator(`button img[src="${files.screenshots}"]`)).toHaveJSProperty('naturalWidth', 128)
      await expect(page.locator(`button video[src="${files.videos}"]`)).toHaveJSProperty('videoWidth', 96)
      const openManual = page.getByRole('button', { name: 'Open PDF' })
      await expect(openManual).toBeVisible()
      const screenshot = await page.screenshot({
        animations: 'disabled',
        path: basePath ? undefined : process.env.RETROASSEMBLY_MOUNTED_ESDE_SCREENSHOT,
      })
      await testInfo.attach('mounted-esde-offline', { body: screenshot, contentType: 'image/png' })

      const manual = page.waitForResponse(`${origin}${files.manuals}`)
      await openManual.click()
      const manualResponse = await manual
      expect(manualResponse.headers()['content-type']).toBe('application/pdf')
      const viewer = page.getByTitle('PDF viewer')
      await expect(viewer).toHaveAttribute('src', files.manuals)
      await expect(viewer).toBeInViewport()
      await page.getByRole('button', { exact: true, name: 'Close' }).click()
      await expect(viewer).toHaveCount(0)
      await page.getByRole('button', { name: 'Open video' }).click()
      const player = page.locator(`video[controls][src="${files.videos}"]`)
      await expect(player).toBeInViewport()
      await expect(player).toHaveJSProperty('videoWidth', 96)

      async function upload(kind: 'boxart' | 'thumbnail') {
        const result = await page.request.post(appUrl(`/api/v1/roms/${id}/${kind}`), {
          multipart: { file: { buffer: syntheticCover(2), mimeType: 'image/png', name: 'personal.png' } },
        })
        expect(result.status(), await result.text()).toBe(200)
        return filePath(
          z
            .string()
            .regex(/^attachments\//u)
            .parse(await result.json()),
        )
      }

      const thumbnail = await upload('thumbnail')
      await page.reload()
      await expect(page.locator(`button img[src="${thumbnail}"]`)).toHaveJSProperty('naturalWidth', 96)
      await page.getByRole('button', { name: 'Edit media' }).first().click()
      const editor = page.getByRole('dialog', { name: 'Signal Relay' })
      await expect(editor.getByRole('button', { name: 'Delete' })).toHaveCount(1)
      await expect(editor.locator(`img[src="${thumbnail}"]`)).toBeVisible()
      await editor.getByTitle('Reset to defaults').click()
      const fallback = `a[href="${basePath}/assets/amiga-models.svg#amiga600"] img`
      await expect(editor.locator(fallback)).toBeVisible()
      await page.reload()
      await expect(page.locator(fallback)).toBeVisible()
      await expect(page.locator(`img[src="${files.covers}"]`)).toHaveCount(0)
      await expect(page.locator(`button img[src="${files.screenshots}"]`)).toBeVisible()
      const custom = await upload('boxart')
      await page.reload()
      await expect(page.locator(`a[href="${custom}"] img`)).toHaveJSProperty('naturalWidth', 96)
      expect(providers).toEqual([])
      expect(externalProviders).toEqual([])
    })
  })
}
