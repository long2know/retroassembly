import { and, eq } from 'drizzle-orm'
import { getContext } from 'hono/context-storage'
import { HTTPException } from 'hono/http-exception'
import { libraryModeEnum, oidcIdentityTable, statusEnum, userTable } from '#@/databases/schema.ts'
import { authentikIssuer, requireAuthentikIdentity } from '#@/utils/server/authentik.ts'
import { nanoid } from '#@/utils/server/nanoid.ts'

export function getAuthentikUser() {
  const c = getContext()
  const { isMountedAdmin, uid, username } = requireAuthentikIdentity(c)
  const id = c.var.db.library.transaction((transaction) => {
    const identity = transaction
      .select({ id: userTable.id, status: oidcIdentityTable.status, userStatus: userTable.status })
      .from(oidcIdentityTable)
      .leftJoin(userTable, eq(oidcIdentityTable.userId, userTable.id))
      .where(and(eq(oidcIdentityTable.issuer, authentikIssuer), eq(oidcIdentityTable.subject, uid)))
      .get()
    if (identity) {
      if (!identity.id || identity.status !== statusEnum.normal || identity.userStatus !== statusEnum.normal) {
        throw new HTTPException(403, { message: 'This account is no longer active' })
      }
      return identity.id
    }

    // The proxy's mutable display name must never identify or claim an existing app account.
    const userId = nanoid()
    transaction
      .insert(userTable)
      .values({ id: userId, passwordHash: null, username: `authentik:${userId}` })
      .run()
    transaction.insert(oidcIdentityTable).values({ issuer: authentikIssuer, subject: uid, userId }).run()
    return userId
  })
  return { isMountedAdmin, user: { id, libraryMode: libraryModeEnum.isolated, username } }
}
