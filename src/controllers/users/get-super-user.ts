import { and, asc, eq, notExists } from 'drizzle-orm'
import { getContext } from 'hono/context-storage'
import { HTTPException } from 'hono/http-exception'
import { oidcIdentityTable, statusEnum, userTable } from '#@/databases/schema.ts'
import { authentikIssuer } from '#@/utils/server/authentik.ts'

export function getManagedUserCondition() {
  const { db } = getContext().var
  return and(
    eq(userTable.status, statusEnum.normal),
    notExists(
      db.library
        .select({ id: oidcIdentityTable.id })
        .from(oidcIdentityTable)
        .where(and(eq(oidcIdentityTable.userId, userTable.id), eq(oidcIdentityTable.issuer, authentikIssuer))),
    ),
  )
}

export async function getSuperUser() {
  const { db } = getContext().var
  const [superUser] = await db.library
    .select({ id: userTable.id })
    .from(userTable)
    .where(getManagedUserCondition())
    .orderBy(asc(userTable.createdAt))
    .limit(1)
  return superUser
}

export async function requireSuperUser() {
  const { authMode, currentUser } = getContext().var
  const superUser = authMode !== 'authentik' && currentUser ? await getSuperUser() : undefined
  if (!superUser || superUser.id !== currentUser.id) {
    throw new HTTPException(403, { message: 'Forbidden' })
  }
  return superUser
}

export async function canRestoreMountedGames() {
  const { authentik, authMode, currentUser } = getContext().var
  if (!currentUser) {
    return false
  }
  if (authMode === 'authentik') {
    return Boolean(authentik?.isMountedAdmin)
  }
  const superUser = await getSuperUser()
  return superUser?.id === currentUser.id
}
