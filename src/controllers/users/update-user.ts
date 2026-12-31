import { and, eq } from 'drizzle-orm'
import { getContext } from 'hono/context-storage'
import { HTTPException } from 'hono/http-exception'
import { userTable } from '#@/databases/schema.ts'
import { getManagedUserCondition, requireSuperUser } from './get-super-user.ts'

export async function updateUser({ id, libraryMode }: { id: string; libraryMode: number }) {
  const { db } = getContext().var
  const superUser = await requireSuperUser()

  // Prevent modifying super user's own libraryMode
  if (id === superUser.id) {
    throw new HTTPException(400, { message: 'Cannot modify super user' })
  }

  const [updatedUser] = await db.library
    .update(userTable)
    .set({ libraryMode })
    .where(and(eq(userTable.id, id), getManagedUserCondition()))
    .returning()

  if (!updatedUser) {
    throw new HTTPException(404, { message: 'User not found' })
  }

  return {
    id: updatedUser.id,
    libraryMode: updatedUser.libraryMode,
    username: updatedUser.username,
  }
}
