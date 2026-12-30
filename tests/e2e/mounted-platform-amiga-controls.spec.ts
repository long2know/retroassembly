import { randomUUID } from 'node:crypto'
import { type APIRequestContext, expect, type Page, test } from '@playwright/test'
import type { MountedPlaylistState, MountedSource } from '../../src/constants/mounted-library.ts'
import { syntheticAmigaControlsDisk, syntheticAmigaControlsPlaylist } from './fixtures/synthetic-amiga-controls.ts'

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

async function open(page: Page, fileName: string) {
  const query = fileName === syntheticAmigaControlsDisk ? 'Input' : 'Controls'
  const result = await page.request.get(`${base}/api/v1/roms/search?query=${query}`)
  expect(result.ok(), await result.text()).toBe(true)
  const { roms }: { roms: { fileName: string; id: string; mountedSource: MountedSource; platform: string }[] } =
    await result.json()
  const game = roms.find((rom) => rom.fileName === fileName && rom.platform === 'amiga')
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
      emulator: { core: { puae: { puae_joyport: 'joystick' } } },
      input: { keyboardMapping: { ...input.keyboardMapping, input_player1_b: 'j' } },
    },
  })
  expect(prefs.ok(), await prefs.text()).toBe(true)
  const game = await open(page, syntheticAmigaControlsPlaylist)
  const { playlist } = game.mountedSource
  if (!playlist) {
    throw new Error('The indexed Amiga M3U has no mounted playlist')
  }
  const choices = page.getByRole('group', { name: 'Change disc' })
  function disc(index: number) {
    return choices.getByRole('button', { exact: true, name: `Disc ${index}` })
  }
  async function switchAndBoot(index: number, color: string) {
    await disc(index).press('Enter')
    await expect(disc(index)).toHaveAttribute('aria-pressed', 'true')
    await expect(disc(index)).toBeEnabled()
    await overlayButton(page, 'Restart').click()
    await expectColor(page, color)
  }

  await page.keyboard.down('j')
  await expectColor(page, '2d4')
  await page.keyboard.up('j')
  await pause(page)
  await expect(disc(1)).toHaveAttribute('aria-pressed', 'true')
  await page.route(
    (url) =>
      url.pathname === `${base}/api/v1/roms/${game.id}/discs/2` &&
      url.searchParams.get('revision') === playlist.revision,
    (route) => route.fulfill({ status: 409 }),
    { times: 1 },
  )
  await disc(2).press('Enter')
  await expect(page.locator('.game-overlay').getByRole('alert')).toHaveText(/Could not load the disc/u)
  await expect(disc(1)).toHaveAttribute('aria-pressed', 'true')
  await disc(2).press('Enter')
  await expect(disc(2)).toHaveAttribute('aria-pressed', 'true')
  // Save while still paused. The guest has not advanced through the drive's
  // insertion delay, but the user's selected disk must survive both restores.
  const save = await saveAndExit(page, '2d4')
  expect(save.playlist).toEqual({ disc: 2, revision: playlist.revision })
  await page.getByRole('button', { name: /^Continue\b/u }).click({ timeout: 90_000 })
  await expectColor(page, '2d4')
  await pause(page)
  await expect(disc(2)).toHaveAttribute('aria-pressed', 'true')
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
  await switchAndBoot(1, '35d')
  await pause(page)
  const state = page.locator('button.game-state').filter({ has: page.getByAltText(save.id, { exact: true }) })
  await state.press('Enter')
  await expectColor(page, '2d4')
  await pause(page)
  await expect(disc(2)).toHaveAttribute('aria-pressed', 'true')
  await overlayButton(page, 'Restart').click()
  await expectColor(page, 'b43')
})
