import { count } from 'drizzle-orm'
import { getContext } from 'hono/context-storage'
import { userTable } from '#@/databases/schema.ts'
import { getManagedUserCondition } from './get-super-user.ts'

export async function countUsers() {
  const { db } = getContext().var

  const [{ value }] = await db.library.select({ value: count() }).from(userTable).where(getManagedUserCondition())

  return value
}
