import { hash, randomUUID } from 'node:crypto'
import { type APIRequestContext, expect, type Page, test } from '@playwright/test'
import type { MountedPlaylistState, MountedSource } from '../../src/constants/mounted-library.ts'
import { syntheticAmigaControlsDisk, syntheticAmigaControlsPlaylist } from './fixtures/synthetic-amiga-controls.ts'
import { syntheticNebulaDisks, syntheticOrbitDisks } from './fixtures/synthetic-amiga.ts'

interface Save {
  fileId: string
  id: string
  playlist: MountedPlaylistState | null
  thumbnailFileId: string
}

const deployment = process.env.RETROASSEMBLY_MOUNTED_TEST_URL
const base = deployment ? new URL(deployment).pathname.replace(/\/$/u, '') : ''
test.skip(!deployment, 'Requires the mounted synthetic Amiga interaction fixtures')

async function register(request: APIRequestContext) {
  const response = await request.post(`${base}/api/v1/auth/register`, {
    form: { password: `fixture-only-${randomUUID()}`, username: `input-${randomUUID().slice(0, 8)}` },
  })
  expect(response.ok(), await response.text()).toBe(true)
}

async function selectA1200(page: Page) {
  // Repeated AROS resets are faster on the A1200. Standalone disks retain auto A500/A600 coverage.
  const response = await page.request.post(`${base}/api/v1/preference`, {
    data: { emulator: { core: { puae: { puae_model: 'A1200' } } } },
  })
  expect(response.ok(), await response.text()).toBe(true)
}

async function search(page: Page, query: string, platform = 'amiga') {
  const result = await page.request.get(`${base}/api/v1/roms/search`, { params: { query } })
  expect(result.ok(), await result.text()).toBe(true)
  const { roms }: { roms: { fileName: string; id: string; mountedSource: MountedSource; platform: string }[] } =
    await result.json()
  return roms.filter((rom) => rom.platform === platform)
}

async function open(page: Page, fileName: string) {
  const roms = await search(page, fileName === syntheticAmigaControlsDisk ? 'Input' : 'Controls')
  const game = roms.find((rom) => rom.fileName === fileName)
  if (!game) {
    throw new Error(`Missing indexed Amiga fixture: ${fileName}`)
  }
  await page.goto(`${base}/library/platform/amiga/rom/${encodeURIComponent(fileName)}?rom_id=${game.id}`)
  await page.getByRole('button', { exact: true, name: 'Start' }).click({ timeout: 90_000 })
  await expectColor(page, '35d')
  return game
}

async function colorOf(page: Page, png: Buffer) {
  return await page.evaluate(
    async (bytes) => {
      const image = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: 'image/png' }))
      const context = new OffscreenCanvas(1, 1).getContext('2d')
      if (!context) {
        throw new Error('Could not sample the PUAE frame')
      }
      context.drawImage(image, Math.floor(image.width / 2), Math.floor(image.height / 2), 1, 1, 0, 0, 1, 1)
      image.close()
      const [red, green, blue] = context.getImageData(0, 0, 1, 1).data
      return [red, green, blue].map((channel) => Math.round(channel / 17).toString(16)).join('')
    },
    [...png],
  )
}

async function expectColor(page: Page, color: string) {
  const canvas = page.locator('#canvas')
  await expect(canvas).toHaveCSS('opacity', '1', { timeout: 90_000 })
  await expect
    .poll(
      async () => {
        const bounds = await canvas.boundingBox()
        if (!bounds) {
          return 'no display'
        }
        const x = Math.floor(bounds.x + bounds.width / 2)
        const y = Math.floor(bounds.y + bounds.height / 2)
        return await colorOf(page, await page.screenshot({ clip: { height: 1, width: 1, x, y } }))
      },
      { timeout: 35_000 },
    )
    .toBe(color)
}

function overlayButton(page: Page, name: string) {
  return page.locator('.game-overlay').getByRole('button', { exact: true, name })
}

async function pause(page: Page) {
  await page.keyboard.press('Escape')
  await expect(overlayButton(page, 'Resume')).toBeFocused()
}

function discButton(page: Page, index: number) {
  return page.getByRole('group', { name: 'Change disc' }).getByRole('button', { exact: true, name: `Disc ${index}` })
}

async function selectDisc(page: Page, index: number) {
  const button = discButton(page, index)
  await button.press('Enter')
  await expect(button).toHaveAttribute('aria-pressed', 'true')
  await expect(button).toBeEnabled()
}

async function saveAndExit(page: Page, color: string) {
  const saved = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `${base}/api/v1/states` && response.request().method() === 'POST',
  )
  await overlayButton(page, 'Save & Exit').click()
  const result = await saved
  expect(result.ok(), await result.text()).toBe(true)
  const save: Save = await result.json()
  expect(save).toMatchObject({ core: 'puae', type: 'manual' })
  await expect(page.locator('#canvas')).not.toBeAttached()
  const state = await page.request.get(`${base}/api/v1/files/${encodeURIComponent(save.fileId)}`)
  expect(state.status()).toBe(200)
  const data = await state.body()
  expect(data.length).toBeGreaterThan(64 * 1024)
  expect(data.subarray(0, 7).toString()).toBe('RASTATE')
  const thumbnail = await page.request.get(`${base}/api/v1/files/${encodeURIComponent(save.thumbnailFileId)}`)
  expect(thumbnail.status()).toBe(200)
  expect(await colorOf(page, await thumbnail.body())).toBe(color)
  return save
}

test('Amiga mouse and keyboard reach the guest and Continue restores the owner’s paused machine', async ({
  page,
  request,
}) => {
  await register(page.request)
  await selectA1200(page)
  const game = await open(page, syntheticAmigaControlsDisk)
  const canvas = page.locator('#canvas')
  await canvas.hover({ position: { x: 380, y: 350 } })
  await canvas.hover({ position: { x: 410, y: 370 } })
  await expectColor(page, 'da2')
  await page.mouse.down()
  await expectColor(page, 'd2d')
  await page.mouse.up()
  await page.getByRole('toolbar').getByRole('button', { name: 'Pause' }).click()
  await expect(overlayButton(page, 'Resume')).toBeFocused()
  await expect(page.locator('.game-overlay').getByText('Rewind')).toHaveCount(0)
  await expect(page.locator('.game-overlay').getByText('Fast forward')).toHaveCount(0)
  await overlayButton(page, 'Resume').click()
  await expect(page.locator('.game-overlay')).not.toBeVisible()
  await page.keyboard.down('a')
  await expectColor(page, '2cf')
  await page.keyboard.up('a')
  await pause(page)
  const save = await saveAndExit(page, '2cf')
  expect(save.playlist).toBeNull()

  await register(request)
  for (const id of [save.fileId, save.thumbnailFileId]) {
    const forbidden = await request.get(`${base}/api/v1/files/${encodeURIComponent(id)}`)
    expect(forbidden.status()).toBe(404)
  }
  const privateList = await request.get(`${base}/api/v1/states?rom=${game.id}&type=manual`)
  expect(await privateList.json()).toEqual([])

  await page.reload()
  await page.getByRole('button', { name: /^Continue\b/u }).click({ timeout: 90_000 })
  await expectColor(page, '2cf')
  await pause(page)
  await overlayButton(page, 'Restart').click()
  await expectColor(page, '35d')
})

test('Amiga joystick fire, DF0 changes, and playlist saves use the selected ADF and mounted revision', async ({
  page,
}) => {
  await register(page.request)
  const initial = await page.request.get(`${base}/api/v1/preference`)
  expect(initial.ok(), await initial.text()).toBe(true)
  const { input }: { input: { keyboardMapping: Record<string, string> } } = await initial.json()
  const prefs = await page.request.post(`${base}/api/v1/preference`, {
    data: {
      emulator: { core: { puae: { puae_joyport: 'joystick', puae_model: 'A1200' } } },
      input: { keyboardMapping: { ...input.keyboardMapping, input_player1_b: 'j' } },
    },
  })
  expect(prefs.ok(), await prefs.text()).toBe(true)
  const game = await open(page, syntheticAmigaControlsPlaylist)
  const { playlist } = game.mountedSource
  if (!playlist) {
    throw new Error('The indexed Amiga M3U has no mounted playlist')
  }
  await page.keyboard.down('j')
  await expectColor(page, '2d4')
  await page.keyboard.up('j')
  await pause(page)
  await expect(discButton(page, 1)).toHaveAttribute('aria-pressed', 'true')
  await page.route(
    (url) =>
      url.pathname === `${base}/api/v1/roms/${game.id}/discs/2` &&
      url.searchParams.get('revision') === playlist.revision,
    (route) => route.fulfill({ status: 409 }),
    { times: 1 },
  )
  await discButton(page, 2).press('Enter')
  await expect(page.locator('.game-overlay').getByRole('alert')).toHaveText(/Could not load the disc/u)
  await expect(discButton(page, 1)).toHaveAttribute('aria-pressed', 'true')
  await selectDisc(page, 2)
  // Save while still paused. The guest has not advanced through the drive's
  // insertion delay, but the user's selected disk must survive both restores.
  const save = await saveAndExit(page, '2d4')
  expect(save.playlist).toEqual({ disc: 2, revision: playlist.revision })
  await page.getByRole('button', { name: /^Continue\b/u }).click({ timeout: 90_000 })
  await expectColor(page, '2d4')
  await pause(page)
  await expect(discButton(page, 2)).toHaveAttribute('aria-pressed', 'true')
  await overlayButton(page, 'Restart').click()
  await expectColor(page, 'b43')
  await page.evaluate(() => {
    const gamepad = {
      axes: [0, 0, 0, 0],
      buttons: Array.from({ length: 17 }, (_, index) => ({
        pressed: index === 0,
        touched: index === 0,
        value: index === 0 ? 1 : 0,
      })),
      connected: true,
      id: 'Amiga fixture controller',
      index: 0,
      mapping: 'standard',
      timestamp: performance.now(),
    }
    Object.defineProperty(navigator, 'getGamepads', { configurable: true, value: () => [gamepad] })
  })
  await expectColor(page, '2d4')
  await page.evaluate(() => {
    Reflect.deleteProperty(navigator, 'getGamepads')
  })
  await pause(page)
  await selectDisc(page, 1)
  await overlayButton(page, 'Restart').click()
  await expectColor(page, '35d')
  await pause(page)
  const state = page.locator('button.game-state').filter({ has: page.getByAltText(save.id, { exact: true }) })
  await state.press('Enter')
  await expectColor(page, '2d4')
  await pause(page)
  await expect(discButton(page, 2)).toHaveAttribute('aria-pressed', 'true')
  await overlayButton(page, 'Restart').click()
  await expectColor(page, 'b43')
})

test('one ES-DE Amiga card boots ZIPs in M3U order, signals DF0 live and restores the selected disk', async ({
  page,
  request,
}, testInfo) => {
  await register(page.request)
  const results = await search(page, 'Orbit', 'amiga1200')
  const games = results.filter(({ fileName }) => fileName.startsWith('Orbit.m3u/'))
  expect(games.map(({ fileName }) => fileName)).toEqual(['Orbit.m3u/Orbit.m3u'])
  const [{ id, mountedSource }] = games
  const { playlist } = mountedSource
  if (!playlist) {
    throw new Error('Missing ES-DE Amiga playlist')
  }
  expect(playlist.discs.map(({ path }) => path)).toEqual(
    syntheticOrbitDisks.map(({ fileName }) => `amiga1200/Orbit.m3u/${fileName}`),
  )
  const discPath = `${base}/api/v1/roms/${id}/discs/`
  const anonymous = await request.get(`${discPath}1?revision=${playlist.revision}`)
  expect(anonymous.status()).toBe(400)
  expect(await anonymous.json()).toEqual({ message: 'Unauthorized' })
  const stale = await page.request.get(`${discPath}2?revision=${'0'.repeat(64)}`)
  expect(stale.status()).toBe(409)
  for (const [index, disk] of syntheticOrbitDisks.entries()) {
    const response = await page.request.get(`${discPath}${index + 1}?revision=${playlist.revision}`)
    expect(response.status()).toBe(200)
    expect(response.headers().etag).toBe(`"${playlist.discs[index].revision}"`)
    expect(hash('sha256', await response.body())).toBe(hash('sha256', await disk.create()))
  }

  await page.setViewportSize({ height: 960, width: 1440 })
  await page.goto(`${base}/library/platform/amiga`)
  const main = page.getByRole('main')
  const sidebar = page.locator('.sidebar-link.active')
  await expect(sidebar).toHaveText('Amiga')
  await expect(main.getByText('Commodore', { exact: true })).toBeVisible()
  const cards = page.locator('main .game-entry')
  await main.getByRole('searchbox', { exact: true, name: 'Filter games' }).fill('.m3u')
  await expect(cards).toHaveCount(2)
  const orbit = cards.and(page.getByTitle(/^Orbit\.m3u\//u))
  await expect(orbit).toHaveCount(0)
  const banner = main.getByRole('heading', { exact: true, level: 1, name: 'Amiga' }).getByRole('img')
  for (const [image, asset] of [
    [sidebar.getByAltText('Amiga', { exact: true }), 'amiga-check.svg'],
    [banner, 'amiga-wordmark.svg'],
    [cards.getByAltText('Controls', { exact: true }), 'amiga-check.svg'],
  ] as const) {
    await expect(image).toHaveAttribute('src', `${base}/assets/${asset}`)
    await image.evaluate((element: HTMLImageElement) => element.decode())
  }
  await page.locator(`.sidebar-link[href="${base}/library/platform/amiga1200"]`).click()
  await expect(sidebar).toHaveText('Amiga 1200')
  await main.getByRole('searchbox', { exact: true, name: 'Filter games' }).fill('.m3u')
  await expect(cards).toHaveCount(1)
  await expect(orbit.getByText('Orbit', { exact: true })).toBeVisible()
  await page.screenshot({ animations: 'disabled', path: testInfo.outputPath('amiga-esde-grid.png') })
  await orbit.click()
  await page.getByRole('button', { exact: true, name: 'Start' }).click({ timeout: 90_000 })
  await expectColor(page, '3ad')
  await pause(page)
  await expect(discButton(page, 1)).toHaveAttribute('aria-pressed', 'true')
  await selectDisc(page, 2)
  await overlayButton(page, 'Resume').click()
  // Only disk one's running bootblock can latch this color in response to DF0 /CHNG.
  await expectColor(page, 'b4d')
  await pause(page)
  const save = await saveAndExit(page, 'b4d')
  expect(save.playlist).toEqual({ disc: 2, revision: playlist.revision })
  await page.getByRole('button', { name: /^Continue\b/u }).click({ timeout: 90_000 })
  await expectColor(page, 'b4d')
  await pause(page)
  await expect(discButton(page, 2)).toHaveAttribute('aria-pressed', 'true')
  await overlayButton(page, 'Restart').click()
  await expectColor(page, 'e63')
  await pause(page)
  await page.screenshot({ animations: 'disabled', path: testInfo.outputPath('amiga-esde-disc-two.png') })
  await selectDisc(page, 3)
  await overlayButton(page, 'Restart').click()
  await expectColor(page, 'ac5')
})

test('a numbered ES-DE Amiga folder without a descriptor boots and resumes disk 20', async ({ page }, testInfo) => {
  await register(page.request)
  await selectA1200(page)
  const results = await search(page, 'Nebula')
  const games = results.filter(({ fileName }) => fileName.startsWith('Nebula'))
  expect(games.map(({ fileName }) => fileName)).toEqual(['Nebula.m3u/Nebula.m3u'])
  const [{ fileName, id, mountedSource }] = games
  const { playlist } = mountedSource
  if (!playlist?.inferred) {
    throw new Error('Missing inferred playlist for the numbered Amiga disks')
  }
  expect(playlist.discs.map(({ path }) => path)).toEqual(
    syntheticNebulaDisks.map(({ fileName }) => `amiga/Nebula.m3u/${fileName}`),
  )
  const descriptor = await page.request.get(`${base}/api/v1/roms/${id}/content`)
  expect(descriptor.status()).toBe(200)
  expect(await descriptor.text()).toBe(`${syntheticNebulaDisks.map(({ fileName }) => fileName).join('\n')}\n`)
  const discPath = `${base}/api/v1/roms/${id}/discs/`
  const last = await page.request.get(`${discPath}20?revision=${playlist.revision}`)
  expect(last.status()).toBe(200)
  expect(hash('sha256', await last.body())).toBe(hash('sha256', syntheticNebulaDisks[19].create()))
  const invalid = await page.request.get(`${discPath}21?revision=${playlist.revision}`)
  expect(invalid.status()).toBe(400)

  await page.setViewportSize({ height: 960, width: 1440 })
  await page.goto(`${base}/library/platform/amiga/rom/${encodeURIComponent(fileName)}?rom_id=${id}`)
  await page.getByRole('button', { exact: true, name: 'Start' }).click({ timeout: 90_000 })
  await expectColor(page, 'a40')
  await pause(page)
  await expect(page.getByRole('group', { name: 'Change disc' }).getByRole('button')).toHaveCount(20)
  await selectDisc(page, 20)
  await overlayButton(page, 'Restart').click()
  await expectColor(page, '3d6')

  // The last disk latches a keypress so Continue cannot pass by simply rebooting it.
  await page.keyboard.down('a')
  await expectColor(page, '2cf')
  await page.keyboard.up('a')
  await pause(page)
  const save = await saveAndExit(page, '2cf')
  expect(save.playlist).toEqual({ disc: 20, revision: playlist.revision })
  await page.getByRole('button', { name: /^Continue\b/u }).click({ timeout: 90_000 })
  await expectColor(page, '2cf')
  await pause(page)
  await expect(discButton(page, 20)).toHaveAttribute('aria-pressed', 'true')
  await page.screenshot({ animations: 'disabled', path: testInfo.outputPath('amiga-esde-disc-twenty.png') })
  await overlayButton(page, 'Restart').click()
  await expectColor(page, '3d6')
})
