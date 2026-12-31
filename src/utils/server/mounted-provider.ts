import { inArray, sql } from 'drizzle-orm'
import { getRunTimeEnv } from '#@/constants/env.ts'
import { amigaPlatformNames } from '#@/constants/platform.ts'
import { romTable } from '#@/databases/schema.ts'
import { MountedRepairError } from './mounted-library-runtime.ts'

export function pendingMountedMetadata(retryErrors = true) {
  const source = romTable.mountedSource
  return sql`(
    json_extract(${source}, '$.metadata') IN ('pending', 'disabled')
    OR (${inArray(romTable.platform, [...amigaPlatformNames])} AND json_extract(${source}, '$.amigaCatalogVersion') IS NULL
      AND json_extract(${source}, '$.metadata') IN ('ready', 'error')
      AND (${romTable.gameName} IS NULL OR json_extract(${source}, '$.metadataOutcome') = 'no-match'
        OR (${romTable.gameBoxartFileIds} IS NULL AND json_extract(${source}, '$.artwork') IN ('missing', 'error'))))
    OR (${retryErrors ? 1 : 0} = 1 AND json_extract(${source}, '$.metadata') = 'error'
      AND coalesce(json_extract(${source}, '$.metadataAttemptedAt'), 0) < ${Date.now() - 300_000})
  )`
}

export function assertMountedMetadataNetworkAllowed() {
  if (getRunTimeEnv().RETROASSEMBLY_RUN_TIME_SHARED_ROM_METADATA_ENABLED !== 'true') {
    throw new MountedRepairError('metadata-policy')
  }
}

export async function readMountedProviderBytes(response: Response, limit: number, label: string) {
  const limitMiB = limit / (1024 * 1024)
  if (Number(response.headers.get('Content-Length')) > limit || !response.body) {
    await response.body?.cancel()
    throw new Error(`${label} is missing or larger than ${limitMiB} MiB`)
  }
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = response.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      size += value.byteLength
      if (size > limit) {
        throw new Error(`${label} is larger than ${limitMiB} MiB`)
      }
      chunks.push(value)
    }
  } finally {
    try {
      await reader.cancel()
    } finally {
      reader.releaseLock()
    }
  }
  if (!size) {
    throw new Error(`${label} is empty`)
  }
  return Buffer.concat(chunks, size)
}
