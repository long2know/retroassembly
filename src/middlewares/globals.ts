import { and, eq } from 'drizzle-orm'
import type { Context } from 'hono'
import { accepts } from 'hono/accepts'
import { getCookie } from 'hono/cookie'
import { createMiddleware } from 'hono/factory'
import { match } from 'path-to-regexp'
import type { AuthMode } from '#@/constants/auth.ts'
import { getRunTimeEnv } from '#@/constants/env.ts'
import type { ResolvedPreference } from '#@/constants/preference.ts'
import { getPreference } from '#@/controllers/preference/get-preference.ts'
import { getAuthentikUser } from '#@/controllers/users/get-authentik-user.ts'
import { getCurrentUser } from '#@/controllers/users/get-current-user.ts'
import { getManagedUserCondition, getSuperUser } from '#@/controllers/users/get-super-user.ts'
import { libraryModeEnum, userTable } from '#@/databases/schema.ts'
import { locales } from '#@/locales/locales.ts'
import { defaultLanguage, i18n } from '#@/utils/isomorphic/i18n.ts'
import { getAuthMode } from '#@/utils/server/auth.ts'
import { proxySecretHeader } from '#@/utils/server/authentik.ts'

declare module 'hono' {
  interface ContextVariableMap {
    authentik?: ReturnType<typeof getAuthentikUser>
    authMode: AuthMode
    authorized: boolean
    currentUser: NonNullable<Awaited<ReturnType<typeof getCurrentUser>>>
    detectedLanguage: string
    effectiveLibraryUserId: string
    i18n: typeof i18n
    language: string
    preference: ResolvedPreference
    t: typeof i18n.t
    token: string
    unauthorized: boolean
  }
}

const supportLanguages = locales.map(({ code }) => code)

function getDetectedLanguage(c: Context) {
  return accepts(c, {
    default: defaultLanguage,
    header: 'Accept-Language',
    supports: supportLanguages,
  })
}

function getLanguage(c: Context) {
  const { detectedLanguage, preference } = c.var

  const path = c.var.appPath.endsWith('.data') ? c.var.appPath.slice(0, -5) : c.var.appPath
  const segments = path.split('/').slice(1)
  const [segment] = segments
  const isDemo = match('/demo{/*path}')(path)
  const isLibrary = match('/library{/*path}')(path)
  const isLogin = path === '/login'
  const isHome = !isDemo && !isLibrary && !isLogin && match('/{:language}')(path)

  let language = detectedLanguage
  if (isHome) {
    language = locales.find(({ code }) => segment === code.toLowerCase())?.code || defaultLanguage
  } else if (isLibrary || isDemo) {
    language =
      !preference?.ui?.language || preference?.ui?.language === 'auto' ? detectedLanguage : preference?.ui?.language
  }

  if (!supportLanguages.includes(language)) {
    language = defaultLanguage
  }

  return language
}

async function getTempUserOrCurrentUser(c: Context, supervisorIds: string) {
  let currentUser = await getCurrentUser()

  const isSupervisor = currentUser?.id && supervisorIds.split(',').includes(currentUser.id)

  if (isSupervisor) {
    const tempUserId = getCookie(c, 'temp-user-id') || c.req.query('temp-user-id')
    if (tempUserId) {
      if (c.var.supabase) {
        const { data } = await c.var.supabase.auth.admin.getUserById(tempUserId)
        if (data.user) {
          currentUser = { ...data.user, libraryMode: libraryModeEnum.isolated }
        }
      } else {
        const [managedUser] = await c.var.db.library
          .select({ id: userTable.id })
          .from(userTable)
          .where(and(eq(userTable.id, tempUserId), getManagedUserCondition()))
          .limit(1)
        if (managedUser) {
          currentUser = { id: tempUserId, libraryMode: libraryModeEnum.isolated, username: '' }
        }
      }
    }
  }
  return currentUser
}

export function globals() {
  return createMiddleware(async (c, next) => {
    const env = getRunTimeEnv()
    const authMode = getAuthMode()
    c.set('authMode', authMode)
    const proxyEnabled = env.RETROASSEMBLY_RUN_TIME_AUTH_MODE !== 'default'
    if (proxyEnabled) {
      c.header('Cache-Control', 'private, no-store')
    }
    let currentUser
    if (authMode === 'authentik') {
      const authentik = getAuthentikUser()
      c.set('authentik', authentik)
      c.set('token', '')
      currentUser = authentik.user
    } else {
      const token = c.req.header('Authorization')?.replace('Bearer ', '') || getCookie(c, 'token') || ''
      c.set('token', token)
      currentUser = await getTempUserOrCurrentUser(c, env.RETROASSEMBLY_RUN_TIME_SUPERVISER_USER_IDS)
    }
    if (proxyEnabled) {
      c.req.raw.headers.delete(proxySecretHeader)
    }
    c.set('authorized', Boolean(currentUser))
    c.set('unauthorized', !currentUser)
    if (currentUser) {
      c.set('currentUser', currentUser)

      // Compute effective library user ID
      let effectiveLibraryUserId = currentUser.id
      if (currentUser.libraryMode === libraryModeEnum.shared) {
        const superUser = await getSuperUser()
        if (superUser && superUser.id !== currentUser.id) {
          effectiveLibraryUserId = superUser.id
        }
      }
      c.set('effectiveLibraryUserId', effectiveLibraryUserId)

      const preference = await getPreference()
      c.set('preference', preference)
    }

    c.set('detectedLanguage', getDetectedLanguage(c))

    const language = getLanguage(c)
    await i18n.changeLanguage(language)
    c.set('language', language)
    c.set('i18n', i18n)
    c.set('t', i18n.t)

    await next()
    if (proxyEnabled) {
      c.header('Cache-Control', 'private, no-store')
    }
  })
}
