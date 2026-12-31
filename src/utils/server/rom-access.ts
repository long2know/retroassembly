import { and, eq, getTableColumns, isNotNull, isNull, notExists, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import { getContext } from 'hono/context-storage'
import { HTTPException } from 'hono/http-exception'
import { isMountedLibraryEnabled, isMountedLibraryOnly } from '#@/constants/env.ts'
import { libraryModeEnum, romTable, statusEnum } from '#@/databases/schema.ts'
import type { createDrizzle } from './drizzle.ts'
import type { getDisplayedRomFields } from './rom-fields.ts'

export function getMountedRomCondition() {
  return and(
    isNull(romTable.userId),
    isNotNull(romTable.mountedSource),
    sql`json_extract(${romTable.mountedSource}, '$.available') = 1`,
  )
}

export function getRomAccessCondition() {
  const { effectiveLibraryUserId } = getContext().var
  const owned = eq(romTable.userId, effectiveLibraryUserId)
  if (!isMountedLibraryEnabled()) {
    return owned
  }
  return isMountedLibraryOnly() ? getMountedRomCondition() : or(owned, getMountedRomCondition())
}

export function getVisibleRomCondition() {
  return and(getRomAccessCondition(), eq(romTable.status, statusEnum.normal))
}

// Grouping changes browse results, never access to the underlying ROM or a user's activity.
export function getUngroupedRomCondition(library: ReturnType<typeof createDrizzle>['library']) {
  if (!isMountedLibraryEnabled()) {
    return
  }
  const parent = alias(romTable, 'playlist')
  const groupedBy = sql`json_extract(${romTable.mountedSource}, '$.groupedBy')`
  const visibleParent = library
    .select({ id: parent.id })
    .from(parent)
    .where(
      and(
        eq(parent.fileId, groupedBy),
        isNull(parent.userId),
        eq(parent.status, statusEnum.normal),
        sql`json_extract(${parent.mountedSource}, '$.available') = 1`,
      ),
    )
  return or(isNull(groupedBy), notExists(visibleParent))
}

export async function requireRom(
  id: string,
  fields: ReturnType<typeof getDisplayedRomFields> = getTableColumns(romTable),
) {
  const { currentUser, db } = getContext().var
  if (!currentUser) {
    throw new HTTPException(401, { message: 'Authentication required' })
  }
  const [rom] = await db.library
    .select(fields)
    .from(romTable)
    .where(and(eq(romTable.id, id), getVisibleRomCondition()))
    .limit(1)
  if (!rom) {
    throw new HTTPException(404, { message: 'ROM not found' })
  }
  return rom
}

export async function requireEditableRom(id: string, fields?: ReturnType<typeof getDisplayedRomFields>) {
  const rom = await requireRom(id, fields)
  const { currentUser, t } = getContext().var
  if (!rom.mountedSource && currentUser.libraryMode === libraryModeEnum.shared) {
    throw new HTTPException(403, { message: t('error.sharedLibraryReadOnly') })
  }
  return rom
}
