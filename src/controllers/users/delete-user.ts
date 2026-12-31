import { and, eq } from 'drizzle-orm'
import { getContext } from 'hono/context-storage'
import { HTTPException } from 'hono/http-exception'
import { sessionTable, statusEnum, userTable } from '#@/databases/schema.ts'
import { getManagedUserCondition, requireSuperUser } from './get-super-user.ts'

export async function deleteUser(userIdToDelete: string) {
  const { currentUser, db } = getContext().var
  await requireSuperUser()

  // Prevent self-deletion
  if (userIdToDelete === currentUser.id) {
    throw new HTTPException(400, { message: 'Cannot delete yourself' })
  }

  const [deleted] = await db.library
    .update(userTable)
    .set({ status: statusEnum.deleted })
    .where(and(eq(userTable.id, userIdToDelete), getManagedUserCondition()))
    .returning({ id: userTable.id })
  if (!deleted) {
    throw new HTTPException(404, { message: 'User not found' })
  }

  // Invalidate all sessions for this user
  await db.library
    .update(sessionTable)
    .set({ status: statusEnum.deleted })
    .where(and(eq(sessionTable.userId, userIdToDelete), eq(sessionTable.status, statusEnum.normal)))
}
