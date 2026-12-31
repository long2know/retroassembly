import assert from 'node:assert'
import { env, getRuntimeKey } from 'hono/adapter'
import { tryGetContext } from 'hono/context-storage'
import { defaultRedirectTo, type AuthMode } from '#@/constants/auth.ts'
import { getBasePath, stripBasePath, withBasePath } from '#@/utils/isomorphic/base-url.ts'
import { authentikIssuer, isTrustedLocalRequest, resolveProxyAuthMode } from './authentik.ts'

export function getAuthMode(): AuthMode {
  const c = tryGetContext()
  const effectiveMode = c?.get('authMode')
  if (effectiveMode) {
    return effectiveMode
  }
  // Check explicitly supplied settings before OIDC scope and session defaults are applied.
  const mode = resolveAuthMode(c ? env<Env>(c) : process.env, getRuntimeKey())
  if (mode === 'split') {
    return c && isTrustedLocalRequest(c) ? 'local' : 'authentik'
  }
  return mode
}

export function resolveAuthMode(env: Record<string, unknown>, runtimeKey: string): AuthMode | 'split' {
  const proxyMode = resolveProxyAuthMode(env, runtimeKey)
  if (proxyMode) {
    const mixed = Object.entries(env).some(
      ([key, value]) => /^RETROASSEMBLY_RUN_TIME_(?:OIDC|SUPABASE)_/u.test(key) && Boolean(value),
    )
    assert.ok(!mixed, 'Authentik cannot be enabled together with OIDC or Supabase')
    return proxyMode
  }
  const oidcValues = [
    env.RETROASSEMBLY_RUN_TIME_OIDC_ISSUER,
    env.RETROASSEMBLY_RUN_TIME_OIDC_CLIENT_ID,
    env.RETROASSEMBLY_RUN_TIME_OIDC_CLIENT_SECRET,
  ]
  const hasOidcConfiguration = oidcValues.some(Boolean)

  if (hasOidcConfiguration) {
    assert.ok(runtimeKey === 'node', 'OIDC authentication is only supported by the Node.js runtime')
    assert.ok(oidcValues.every(Boolean), 'OIDC issuer, client ID, and client secret must all be set')
    assert.ok(env.RETROASSEMBLY_RUN_TIME_OIDC_ISSUER !== authentikIssuer, 'Reserved identity issuer')
    assert.ok(
      !env.RETROASSEMBLY_RUN_TIME_SUPABASE_ANON_KEY && !env.RETROASSEMBLY_RUN_TIME_SUPABASE_URL,
      'OIDC and Supabase authentication cannot be enabled together',
    )
    return 'oidc'
  }

  if (env.RETROASSEMBLY_RUN_TIME_SUPABASE_ANON_KEY && env.RETROASSEMBLY_RUN_TIME_SUPABASE_URL) {
    return 'supabase'
  }
  return 'local'
}

export function getSafeRedirectTo(value: null | string | undefined, basePath = getBasePath()) {
  const fallback = withBasePath(defaultRedirectTo, basePath)
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.includes('\\')) {
    return fallback
  }
  const baseUrl = new URL('https://retroassembly.invalid')
  const redirectUrl = new URL(value, baseUrl)
  if (redirectUrl.origin !== baseUrl.origin || stripBasePath(redirectUrl.pathname, basePath) === undefined) {
    return fallback
  }
  return `${redirectUrl.pathname}${redirectUrl.search}${redirectUrl.hash}`
}

export function getSafeRouterRedirectTo(value: null | string | undefined, basePath = getBasePath()) {
  // React Router prepends its basename to root-relative loader redirects.
  const routerPath = stripBasePath(getSafeRedirectTo(value, basePath), basePath)
  return routerPath?.startsWith('/') && !routerPath.startsWith('//') ? routerPath : defaultRedirectTo
}
