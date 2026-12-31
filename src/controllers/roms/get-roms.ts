import { and, count, desc, eq, inArray, isNotNull, or, sql } from 'drizzle-orm'
import { getContext } from 'hono/context-storage'
import type { PlatformName } from '#@/constants/platform.ts'
import { favoriteTable, romTable, statusEnum } from '#@/databases/schema.ts'
import { getUngroupedRomCondition, getVisibleRomCondition } from '#@/utils/server/rom-access.ts'
import { getDisplayedRomFields } from '#@/utils/server/rom-fields.ts'

type GetRomsReturning = Awaited<ReturnType<typeof getRoms>>
export type Roms = GetRomsReturning['roms']
export type Rom = Roms[number]
export type RomsPagination = GetRomsReturning['pagination']

interface GetRomsParams {
  direction?: 'asc' | 'desc'
  favorite?: boolean
  gameFilter?: string
  id?: string
  orderBy?: 'added' | 'name' | 'released'
  page?: number
  pageSize?: number
  platform?: PlatformName
}

function getLiteralCaseInsensitiveGlob(filter: string) {
  // SQLite's lower() only folds ASCII. Escape GLOB metacharacters before adding case alternatives.
  const characters = [...filter].map((character) => {
    if ('*?['.includes(character)) {
      return `[${character}]`
    }
    const variants = new Set(
      [character, character.toLowerCase(), character.toUpperCase()].filter((variant) => [...variant].length === 1),
    )
    return variants.size === 1 ? character : `[${[...variants].join('')}]`
  })
  return `*${characters.join('')}*`
}

export async function getRoms({
  direction = 'asc',
  favorite = false,
  gameFilter,
  id,
  orderBy = 'name',
  page = 1,
  pageSize = 100,
  platform,
}: GetRomsParams = {}) {
  const { currentUser, db, preference } = getContext().var

  const { library } = db
  const fields = getDisplayedRomFields()

  const conditions = [getVisibleRomCondition()]
  if (id) {
    conditions.push(eq(romTable.id, id))
  } else if (!favorite) {
    conditions.push(getUngroupedRomCondition(library))
  }
  if (platform) {
    conditions.push(eq(romTable.platform, platform))
    if (gameFilter) {
      const title =
        platform === 'arcade'
          ? sql`coalesce(nullif(${fields.gameName}, ''), json_extract(${romTable.rawGameMetadata}, '$.libretro.name'))`
          : fields.gameName
      const pattern =
        /\P{ASCII}/u.test(gameFilter) && !gameFilter.includes('\0') ? getLiteralCaseInsensitiveGlob(gameFilter) : ''
      const needle = gameFilter.toLowerCase()
      conditions.push(
        or(
          ...[title, romTable.fileName].map((column) =>
            pattern ? sql`${column} glob ${pattern}` : sql`instr(lower(${column}), ${needle}) > 0`,
          ),
        ),
      )
    }
  } else if (!id) {
    conditions.push(inArray(romTable.platform, preference.ui.platforms))
  }
  const where = and(...conditions)

  const offset = (page - 1) * pageSize
  const columnMap = {
    added: romTable.createdAt,
    name: sql`LOWER(${romTable.fileName})`,
    released: fields.gameReleaseDate,
  }
  const column = columnMap[orderBy]
  const columns = [sql`${column} IS NULL`, direction === 'desc' ? desc(column) : column]
  if (orderBy !== 'name') {
    columns.push(columnMap.name)
  }
  const favoriteJoinCondition = and(
    eq(favoriteTable.romId, romTable.id),
    eq(favoriteTable.userId, currentUser.id),
    eq(favoriteTable.status, statusEnum.normal),
  )

  const baseQuery = library
    .select({
      isFavorite: sql<boolean>`CASE WHEN ${favoriteTable.id} IS NOT NULL THEN 1 ELSE 0 END`,
      rom: fields,
    })
    .from(romTable)
    .leftJoin(favoriteTable, favoriteJoinCondition)

  const favoriteWhere = favorite ? and(where, isNotNull(favoriteTable.id)) : where

  const romsRaw = await baseQuery
    .orderBy(...columns)
    .where(favoriteWhere)
    .offset(offset)
    .limit(pageSize)

  const roms = romsRaw.map(({ isFavorite, rom }) => Object.assign(rom, { isFavorite }))

  const [{ total }] = await library
    .select({ total: count() })
    .from(romTable)
    .leftJoin(favoriteTable, favoriteJoinCondition)
    .where(favoriteWhere)

  return { pagination: { current: page, pages: Math.ceil(total / pageSize), size: pageSize, total }, roms }
}
