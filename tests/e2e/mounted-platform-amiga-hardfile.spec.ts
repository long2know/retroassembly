import { hash } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { expectAmigaColor, expectAmigaRestart, openMountedAmiga } from './fixtures/synthetic-amiga-browser.ts'
import { syntheticAmigaHardfileMedia } from './fixtures/synthetic-amiga-hardfile.ts'

for (const media of syntheticAmigaHardfileMedia) {
  test(`boots mounted ${media.fileName} from AmigaDOS in PUAE`, async ({ page }) => {
    const { contentUrl, expectedHash } = await openMountedAmiga(page, media)
    await page.getByRole('button', { exact: true, name: 'Start' }).click({ timeout: 90_000 })
    await expectAmigaColor(page, media.color)
    if (media.restart) {
      await expectAmigaRestart(page, media.color)
    }

    const original = await page.request.get(contentUrl)
    expect(original.status()).toBe(200)
    expect(hash('sha256', await original.body())).toBe(expectedHash)
  })
}
