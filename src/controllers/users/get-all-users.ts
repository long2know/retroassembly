import { asc, eq } from 'drizzle-orm'
import { getContext } from 'hono/context-storage'
import { sessionTable, userTable } from '#@/databases/schema.ts'
import { getManagedUserCondition, requireSuperUser } from './get-super-user.ts'

export async function getAllUsers() {
  const { db } = getContext().var
  const superUser = await requireSuperUser()

  // Get all users with their most recent activity
  const users = await db.library
    .select({
      createdAt: userTable.createdAt,
      id: userTable.id,
      lastActivityAt: sessionTable.lastActivityAt,
      libraryMode: userTable.libraryMode,
      username: userTable.username,
    })
    .from(userTable)
    .leftJoin(sessionTable, eq(sessionTable.userId, userTable.id))
    .where(getManagedUserCondition())
    .orderBy(asc(userTable.createdAt))

  // Group by user and get the most recent activity
  const userMap = new Map<string, (typeof users)[0]>()
  for (const user of users) {
    const existing = userMap.get(user.id)
    if (
      !existing ||
      (user.lastActivityAt && (!existing.lastActivityAt || user.lastActivityAt > existing.lastActivityAt))
    ) {
      userMap.set(user.id, user)
    }
  }

  const groupedUsers = [...userMap.values()].map((user) => ({
    createdAt: user.createdAt,
    id: user.id,
    isSuper: user.id === superUser.id,
    lastActivityAt: user.lastActivityAt,
    libraryMode: user.libraryMode,
    username: user.username,
  }))

  return groupedUsers
}
