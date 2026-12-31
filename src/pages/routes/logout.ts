import { getContext } from 'hono/context-storage'
import { deleteCookie } from 'hono/cookie'
import { redirectDocument } from 'react-router'
import { invalidateSession } from '#@/controllers/sessions/invalidate-session.ts'
import { getBasePath } from '#@/utils/isomorphic/base-url.ts'
import { getAuthentikLogoutUrl } from '#@/utils/server/authentik.ts'

export async function loader() {
  const c = getContext()

  const { authMode, supabase, token } = c.var
  if (authMode === 'authentik') {
    return redirectDocument(getAuthentikLogoutUrl())
  }

  if (supabase) {
    await supabase.auth.signOut()
  }

  if (token) {
    await invalidateSession()
    deleteCookie(c, 'token', { path: getBasePath() })
  }

  return c.redirect('/')
}

export { noop as default } from 'es-toolkit'
