import { createMiddleware } from 'hono/factory'
import { HTTPException } from 'hono/http-exception'
import { defaultRedirectTo } from '#@/constants/auth.ts'
import { withBasePath } from '#@/utils/isomorphic/base-url.ts'
import { getAuthentikLogoutUrl } from '#@/utils/server/authentik.ts'

export function managedAuthOnly() {
  return createMiddleware(async (c, next) => {
    if (c.var.authMode === 'authentik') {
      throw new HTTPException(403, { message: 'Accounts are managed by the identity provider' })
    }
    await next()
  })
}

export function auth() {
  return createMiddleware(async (c, next) => {
    const { currentUser } = c.var

    const { origin, pathname, search } = new URL(c.req.raw.url)
    const { appPath, basePath } = c.var
    if (c.var.authMode === 'authentik' && /^\/logout\/?$/iu.test(appPath) && ['GET', 'HEAD'].includes(c.req.method)) {
      // Handle document navigation before React Router can prepend its basename.
      return c.redirect(getAuthentikLogoutUrl())
    }
    const needAuth = ['/library', '/library.data'].includes(appPath) || appPath.startsWith('/library/')
    if (!needAuth || currentUser) {
      await next()
      return
    }

    const redirectTo = `${pathname}${search}`
    const loginUrl = new URL(withBasePath('/login', basePath), origin)
    if (redirectTo !== withBasePath(defaultRedirectTo, basePath)) {
      loginUrl.searchParams.set('redirect_to', redirectTo)
    }
    const loginUrlPath = `${loginUrl.pathname}${loginUrl.search}`

    return c.redirect(loginUrlPath)
  })
}
