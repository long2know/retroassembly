import { getTableColumns, sql } from 'drizzle-orm'
import { getRunTimeEnv, isMountedLibraryEnabled } from '#@/constants/env.ts'
import type { MountedMetadataField } from '#@/constants/mounted-library.ts'
import { romTable } from '#@/databases/schema.ts'

const stored = getTableColumns(romTable)

// Keep the provider and manual columns intact. Apply the same fallback before filtering,
// pagination and edits, including a user's explicit clear and legacy whole-row edits.
function withGamelist<Field extends MountedMetadataField>(field: Field) {
  const column = stored[field]
  const source = stored.mountedSource
  const local = sql`json_extract(${source}, ${`$.esde.metadata.${field}`})`
  const conflictingYear =
    field === 'gameReleaseDate'
      ? sql`WHEN ${stored.gameReleaseYear} != cast(strftime('%Y', ${local} / 1000, 'unixepoch') AS integer) THEN ${column}`
      : sql.empty()
  return sql<(typeof romTable.$inferSelect)[Field]>`CASE
    WHEN ${source} IS NULL OR nullif(trim(${column}), '') IS NOT NULL OR ${local} IS NULL THEN ${column}
    WHEN json_extract(${source}, '$.metadata') = 'manual'
      AND json_extract(${source}, '$.manualMetadataFields') IS NULL THEN ${column}
    WHEN ${field} IN (SELECT value FROM json_each(${source}, '$.manualMetadataFields')) THEN ${column}
    ${conflictingYear}
    ELSE ${local}
  END`
}

const displayed = {
  ...stored,
  gameDescription: withGamelist('gameDescription'),
  gameDeveloper: withGamelist('gameDeveloper'),
  gameGenres: withGamelist('gameGenres'),
  gameName: withGamelist('gameName'),
  gamePlayers: withGamelist('gamePlayers'),
  gamePublisher: withGamelist('gamePublisher'),
  gameReleaseDate: withGamelist('gameReleaseDate').mapWith((value: number | null) =>
    value === null ? null : new Date(value),
  ),
}

export function getDisplayedRomFields() {
  return isMountedLibraryEnabled() && getRunTimeEnv().RETROASSEMBLY_RUN_TIME_ESDE_GAMELISTS_DIRECTORY
    ? displayed
    : stored
}
