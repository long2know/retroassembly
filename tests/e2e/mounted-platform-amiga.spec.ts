import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { syntheticAmigaDisk } from './fixtures/synthetic-amiga.ts'

test('boots an indexed Amiga floppy in the browser without a proprietary ROM', async ({ page }) => {
  const deployment = process.env.RETROASSEMBLY_MOUNTED_TEST_URL
  test.skip(!deployment, 'Requires the mounted synthetic Amiga fixture')
  const base = new URL(deployment || '').pathname.replace(/\/$/u, '')
  const registration = await page.request.post(`${base}/api/v1/auth/register`, {
    form: { password: `fixture-only-${randomUUID()}`, username: `amiga-${randomUUID().slice(0, 8)}` },
  })
  expect(registration.ok(), await registration.text()).toBe(true)
  const listing = await page.request.get(`${base}/api/v1/roms/search?query=Teal%20Signal`)
  expect(listing.ok(), await listing.text()).toBe(true)
  const { roms }: { roms: { fileName: string; id: string; platform: string }[] } = await listing.json()
  const game = roms.find(({ fileName, platform }) => platform === 'amiga' && fileName === syntheticAmigaDisk)
  if (!game) {
    throw new Error('Missing indexed Amiga disk')
  }
  await page.goto(`${base}/library/platform/amiga/rom/${encodeURIComponent(game.fileName)}?rom_id=${game.id}`)
  await page.getByRole('button', { exact: true, name: 'Start' }).click({ timeout: 60_000 })
  const canvas = page.locator('#canvas')
  await expect(canvas).toHaveCSS('opacity', '1', { timeout: 90_000 })
  await expect
    .poll(
      async function bootColor() {
        const bounds = await canvas.boundingBox()
        if (!bounds) {
          return false
        }
        const png = await page.screenshot({
          clip: {
            height: 1,
            width: 1,
            x: Math.floor(bounds.x + bounds.width / 2),
            y: Math.floor(bounds.y + bounds.height / 2),
          },
        })
        return await page.evaluate(
          async (bytes) => {
            const image = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: 'image/png' }))
            const context = new OffscreenCanvas(1, 1).getContext('2d')
            if (!context) {
              return false
            }
            context.drawImage(image, 0, 0)
            image.close()
            const [red, green, blue] = context.getImageData(0, 0, 1, 1).data
            return Math.abs(red - 34) < 10 && Math.abs(green - 187) < 10 && Math.abs(blue - 221) < 10
          },
          [...png],
        )
      },
      { timeout: 60_000 },
    )
    .toBe(true)
})
