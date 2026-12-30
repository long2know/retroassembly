import { hash, randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { syntheticAmigaMedia } from './fixtures/synthetic-amiga.ts'

type AmigaMedia = (typeof syntheticAmigaMedia)[keyof typeof syntheticAmigaMedia]

async function switchMissingKickstartToAros(page: Page, base: string, gameUrl: string) {
  async function selectKickstart(name: string) {
    const response = await page.request.post(`${base}/api/v1/preference`, {
      data: { emulator: { core: { puae: { puae_kickstart: name, puae_model: 'A1200' } } } },
    })
    expect(response.ok(), await response.text()).toBe(true)
  }

  await selectKickstart('kick40068.A1200')
  await page.goto(gameUrl)
  await expect(page.getByRole('alert')).toContainText(/Kickstart kick40068\.A1200 is missing.*Amiga BIOS.*Settings/iu)
  await expect(page.getByRole('button', { exact: true, name: 'Start' })).toHaveCount(0)
  await expect(page.locator('#canvas')).not.toBeAttached()
  const history = await page.request.get(`${base}/api/v1/launch_records`)
  expect(history.status()).toBe(200)
  expect(await history.json()).toMatchObject({ roms: [] })
  await selectKickstart('aros')
}

async function openMountedAmiga(page: Page, media: AmigaMedia) {
  const deployment = process.env.RETROASSEMBLY_MOUNTED_TEST_URL
  test.skip(!deployment, 'Requires the mounted synthetic Amiga fixture')
  const base = new URL(deployment || '').pathname.replace(/\/$/u, '')
  const registration = await page.request.post(`${base}/api/v1/auth/register`, {
    form: { password: `fixture-only-${randomUUID()}`, username: `amiga-${randomUUID().slice(0, 8)}` },
  })
  expect(registration.ok(), await registration.text()).toBe(true)
  const listing = await page.request.get(`${base}/api/v1/roms/search?query=Signal`)
  expect(listing.ok(), await listing.text()).toBe(true)
  const { roms }: { roms: { fileId: string; fileName: string; id: string; platform: string }[] } = await listing.json()
  const game = roms.find(({ fileName, platform }) => platform === 'amiga' && fileName === media.fileName)
  if (!game) {
    throw new Error(`Missing indexed Amiga media: ${media.fileName}`)
  }

  const expectedHash = hash('sha256', await media.create())
  const download = await page.request.get(`${base}/api/v1/files/${encodeURIComponent(game.fileId)}`)
  expect(download.status()).toBe(200)
  expect(hash('sha256', await download.body())).toBe(expectedHash)
  const gameUrl = `${base}/library/platform/amiga/rom/${encodeURIComponent(game.fileName)}?rom_id=${game.id}`
  if (media === syntheticAmigaMedia.adf) {
    await switchMissingKickstartToAros(page, base, gameUrl)
  }
  await page.goto(gameUrl)
  return { contentUrl: `${base}/api/v1/roms/${game.id}/content`, expectedHash }
}

async function displayColors(page: Page) {
  const bounds = await page.locator('#canvas').boundingBox()
  if (!bounds) {
    return []
  }
  const png = await page.screenshot({
    clip: {
      height: 1,
      width: Math.floor(bounds.width / 2),
      x: Math.floor(bounds.x + bounds.width / 4),
      y: Math.floor(bounds.y + bounds.height / 2),
    },
  })
  return await page.evaluate(
    async (bytes) => {
      const image = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: 'image/png' }))
      const { width } = image
      const context = new OffscreenCanvas(width, 1).getContext('2d')
      if (!context) {
        throw new Error('Could not sample the Amiga display')
      }
      context.drawImage(image, 0, 0)
      image.close()
      // Convert three separate displayed pixels back to the Amiga's 12-bit RGB.
      return [0, Math.floor(width / 2), width - 1].map((x) => {
        const [red, green, blue] = context.getImageData(x, 0, 1, 1).data
        return [red, green, blue].map((channel) => Math.round(channel / 17).toString(16)).join('')
      })
    },
    [...png],
  )
}

for (const { color, media } of [
  { color: '2bd', media: syntheticAmigaMedia.adf },
  { color: 'ec3', media: syntheticAmigaMedia.zip },
  { color: 'b0b', media: syntheticAmigaMedia.lha },
]) {
  test(`boots mounted Amiga ${media.fileName} in the browser without a proprietary ROM`, async ({ page }) => {
    const { contentUrl, expectedHash } = await openMountedAmiga(page, media)
    await page.getByRole('button', { exact: true, name: 'Start' }).click({ timeout: 60_000 })
    await expect(page.locator('#canvas')).toHaveCSS('opacity', '1', { timeout: 90_000 })
    await expect.poll(() => displayColors(page), { timeout: 60_000 }).toEqual([color, color, color])

    const content = await page.request.get(contentUrl)
    expect(content.status()).toBe(200)
    expect(hash('sha256', await content.body())).toBe(expectedHash)
  })
}

test('explains why a mounted WHDLoad installer with a slave but no game data cannot start', async ({ page }) => {
  await openMountedAmiga(page, syntheticAmigaMedia.installer)
  await expect(page.getByRole('alert')).toContainText(/installed WHDLoad game.*\.slave.*not an installer/iu, {
    timeout: 60_000,
  })
  await expect(page.getByRole('button', { exact: true, name: 'Retry' })).toBeEnabled()
  await expect(page.getByRole('button', { exact: true, name: 'Start' })).not.toBeVisible()
  await expect(page.locator('#canvas')).not.toBeAttached()
})
