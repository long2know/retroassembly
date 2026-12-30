import { hash } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { expectAmigaColor, expectAmigaRestart, openMountedAmiga } from './fixtures/synthetic-amiga-browser.ts'
import { syntheticAmigaMedia } from './fixtures/synthetic-amiga.ts'

for (const { color, media } of [
  { color: '2bd', media: syntheticAmigaMedia.adf },
  { color: '2ca', media: syntheticAmigaMedia.floppyZip },
  { color: '69f', media: syntheticAmigaMedia.adz },
  { color: '73b', media: syntheticAmigaMedia.paddedAdz },
  { color: '82e', media: syntheticAmigaMedia.dms },
  { color: 'ec3', media: syntheticAmigaMedia.zip },
  { color: 'b0b', media: syntheticAmigaMedia.lha },
]) {
  test(`boots mounted Amiga ${media.fileName} in the browser without a proprietary ROM`, async ({ page }) => {
    const { base, contentUrl, expectedHash, game } = await openMountedAmiga(page, media)
    if (media === syntheticAmigaMedia.floppyZip) {
      expect(game.mountedSource.path).toBe(`amiga600/${media.fileName}`)
      await expect(page.getByRole('heading', { exact: true, name: 'Polar Signal' })).toBeVisible()
    }
    await page.getByRole('button', { exact: true, name: 'Start' }).click({ timeout: 60_000 })
    await expectAmigaColor(page, color)
    if (media === syntheticAmigaMedia.paddedAdz) {
      await expectAmigaRestart(page, color)
    }

    const content = await page.request.get(contentUrl)
    expect(content.status()).toBe(200)
    expect(hash('sha256', await content.body())).toBe(expectedHash)
    if (media === syntheticAmigaMedia.floppyZip) {
      await page.goto(`${base}/library/platform/amiga`)
      const polar = page.locator('main .game-entry').and(page.getByTitle(media.fileName, { exact: true }))
      await expect(polar.getByText('Polar Signal', { exact: true })).toBeVisible()
    }
  })
}

test('recognizes mounted amigacd32 optical media and requires both CD32 firmware files', async ({ page }) => {
  const { game } = await openMountedAmiga(page, syntheticAmigaMedia.cd32)
  expect(game.mountedSource.path).toBe('amigacd32/Phase Signal.iso')
  await expect(page.getByRole('alert')).toContainText(/kick40060\.CD32\b.*kick40060\.CD32\.ext/iu)
  await expect(page.getByRole('button', { exact: true, name: 'Start' })).toHaveCount(0)
  await expect(page.locator('#canvas')).not.toBeAttached()
})

test('explains why a mounted WHDLoad installer with a slave but no game data cannot start', async ({ page }) => {
  await openMountedAmiga(page, syntheticAmigaMedia.installer)
  await expect(page.getByRole('alert')).toContainText(/installed WHDLoad game.*\.slave.*not an installer/iu, {
    timeout: 60_000,
  })
  await expect(page.getByRole('button', { exact: true, name: 'Retry' })).toBeEnabled()
  await expect(page.getByRole('button', { exact: true, name: 'Start' })).not.toBeVisible()
  await expect(page.locator('#canvas')).not.toBeAttached()
})
