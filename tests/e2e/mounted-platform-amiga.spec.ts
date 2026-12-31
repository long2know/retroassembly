import { hash, randomUUID } from 'node:crypto'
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
      const oldPath = `${base}/library/platform/amiga/rom/${encodeURIComponent(media.fileName)}?rom_id=${game.id}`
      const legacy = await page.request.get(oldPath, { maxRedirects: 0 })
      expect(legacy.status()).toBe(302)
      expect(legacy.headers().location).toBe(oldPath.replace('/platform/amiga/', '/platform/amiga600/'))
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
      await page.goto(`${base}/library/platform/amiga600`)
      const polar = page.locator('main .game-entry').and(page.getByTitle(media.fileName, { exact: true }))
      await expect(polar.getByText('Polar Signal', { exact: true })).toBeVisible()
    }
  })
}

test('saves and resets Kickstart and input per Amiga profile without changing the other systems', async ({ page }) => {
  const deployment = process.env.RETROASSEMBLY_MOUNTED_TEST_URL
  test.skip(!deployment, 'Requires the mounted Amiga profile fixtures')
  const base = new URL(deployment || '').pathname.replace(/\/$/u, '')
  const auth = await page.request.post(`${base}/api/v1/auth/register`, {
    form: { password: `fixture-${randomUUID()}`, username: `profiles-${randomUUID().slice(0, 8)}` },
  })
  expect(auth.ok(), await auth.text()).toBe(true)
  const dialog = page.getByRole('dialog', { name: 'Settings' })
  const profile = dialog.getByRole('heading', { name: 'Emulation for' }).getByRole('combobox')
  const kickstart = dialog.getByRole('combobox', { name: 'Kickstart ROM' })
  const input = dialog.getByRole('combobox', { name: 'RetroPad' })
  async function openSettings() {
    await page.locator('button[aria-label="Menu"][aria-haspopup="menu"]').click()
    await page.getByRole('menuitem', { exact: true, name: 'Settings' }).click()
    await dialog.getByRole('tab', { exact: true, name: 'Emulating' }).click()
    await expect(profile).toHaveText('Amiga 1200')
  }
  async function selectProfile(name: string) {
    await profile.click()
    await page.getByRole('option').filter({ hasText: name }).click()
    await expect(profile).toHaveText(name)
  }
  async function choose(control: typeof input, option: string) {
    await control.click()
    await page.getByRole('option', { exact: true, name: option }).click()
    await expect(control).toHaveText(option)
  }
  await page.goto(`${base}/library/platform/amiga1200`)
  await openSettings()
  await choose(kickstart, 'kick40068.A1200')
  await choose(input, 'joystick')
  await selectProfile('Amiga 600')
  await expect(kickstart).toHaveText('auto')
  await expect(input).toHaveText('mouse')
  await choose(kickstart, 'kick37350.A600')
  await page.reload()
  await openSettings()
  await expect(kickstart).toHaveText('kick40068.A1200')
  await expect(input).toHaveText('joystick')
  await dialog.getByRole('button', { name: /Reset the emulator/u }).click()
  await expect(kickstart).toHaveText('auto')
  await expect(input).toHaveText('mouse')
  await selectProfile('Amiga 600')
  await expect(kickstart).toHaveText('kick37350.A600')
  await selectProfile('Commodore CDTV')
  await expect(kickstart).toHaveCount(0)
  await expect(dialog.getByText('kick34005.CDTV', { exact: true })).toBeVisible()
})

test('recognizes mounted amigacd32 optical media and requires both CD32 firmware files', async ({ page }) => {
  const { game } = await openMountedAmiga(page, syntheticAmigaMedia.cd32)
  expect(game.mountedSource.path).toBe('amigacd32/Phase Signal.iso')
  await expect(page.getByRole('alert')).toContainText(/kick40060\.CD32\b.*kick40060\.CD32\.ext/iu)
  await expect(page.getByRole('button', { exact: true, name: 'Start' })).toHaveCount(0)
  await expect(page.locator('#canvas')).not.toBeAttached()
})

test('uses the CDTV shelf and requires the CDTV pair for a same-named optical disc', async ({ page }) => {
  const { game } = await openMountedAmiga(page, syntheticAmigaMedia.cdtv)
  expect(game.mountedSource.path).toBe('cdtv/Phase Signal.iso')
  await expect(page.locator('.sidebar-link.active')).toHaveText('Commodore CDTV')
  await expect(page.getByRole('alert')).toContainText(/kick34005\.A500\b.*kick34005\.CDTV/iu)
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
