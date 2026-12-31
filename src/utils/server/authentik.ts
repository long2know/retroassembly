import assert from 'node:assert'
import { timingSafeEqual } from 'node:crypto'
import { isIPv4 } from 'node:net'
import type { Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { getRunTimeEnv } from '#@/constants/env.ts'
import { getConnInfo } from './misc.ts'

export const authentikIssuer = 'urn:retroassembly:authentik:forward-auth'
export const proxySecretHeader = 'X-RetroAssembly-Proxy-Secret'

function validSecret(value: unknown): value is string {
  return typeof value === 'string' && value === value.trim() && /^[ -~]{32,}$/u.test(value)
}

function validUid(value: unknown): value is string {
  return typeof value === 'string' && /^[!-~]+$/u.test(value) && !/[,|]/u.test(value)
}

function validName(value: unknown): value is string {
  return typeof value === 'string' && Boolean(value.trim()) && value === value.trim() && !/[\p{Cc},|]/u.test(value)
}

export function getAuthentikLogoutUrl(value: unknown = getRunTimeEnv().RETROASSEMBLY_RUN_TIME_AUTHENTIK_LOGOUT_URL) {
  if (value === '') {
    return '/outpost.goauthentik.io/sign_out'
  }
  const message = 'AUTHENTIK_LOGOUT_URL must be an HTTPS URL or a safe origin-relative path'
  assert.ok(typeof value === 'string' && !/[\s\\\p{Cc}]/u.test(value), message)
  if (value.startsWith('/')) {
    const url = URL.parse(value, 'https://retroassembly.invalid')
    assert.ok(
      url &&
        !value.startsWith('//') &&
        url.pathname === value.split(/[?#]/u)[0] &&
        !/%(?:2f|5c|0a|0d)/iu.test(url.pathname),
      message,
    )
  } else {
    const url = URL.parse(value)
    assert.ok(/^https:\/\/[^/]/iu.test(value) && url?.protocol === 'https:' && !url.username && !url.password, message)
  }
  return value
}

export function resolveProxyAuthMode(env: Record<string, unknown>, runtimeKey: string) {
  const mode = env.RETROASSEMBLY_RUN_TIME_AUTH_MODE ?? 'default'
  const secret = env.RETROASSEMBLY_RUN_TIME_AUTHENTIK_PROXY_SECRET
  const localSecret = env.RETROASSEMBLY_RUN_TIME_LOCAL_PROXY_SECRET
  const group = env.RETROASSEMBLY_RUN_TIME_AUTHENTIK_REQUIRED_GROUP
  const admin = env.RETROASSEMBLY_RUN_TIME_AUTHENTIK_ADMIN_UID
  const logout = env.RETROASSEMBLY_RUN_TIME_AUTHENTIK_LOGOUT_URL
  if (mode === 'default') {
    assert.ok(!secret && !localSecret && !group && !admin && !logout, 'Proxy settings require authentik or split mode')
    return
  }

  assert.ok(mode === 'authentik' || mode === 'external' || mode === 'split', 'Unsupported AUTH_MODE')
  assert.ok(runtimeKey === 'node', 'Authentik authentication is only supported by the Node.js runtime')
  assert.ok(validSecret(secret), 'AUTHENTIK_PROXY_SECRET must contain at least 32 printable ASCII characters')
  if (localSecret) {
    assert.ok(mode === 'split', 'LOCAL_PROXY_SECRET is only supported in split mode')
    assert.ok(validSecret(localSecret), 'LOCAL_PROXY_SECRET must contain at least 32 printable ASCII characters')
    assert.ok(secret !== localSecret, 'The local and Authentik proxy secrets must be different')
  }
  assert.ok(!admin || validUid(admin), 'Invalid AUTHENTIK_ADMIN_UID')
  assert.ok(!group || validName(group), 'AUTHENTIK_REQUIRED_GROUP must be one group name')
  if (logout) {
    getAuthentikLogoutUrl(logout)
  }
  return mode === 'split' ? 'split' : 'authentik'
}

function matchesSecret(value: string | undefined, secret: string) {
  if (!value || !secret) {
    return false
  }
  const provided = Buffer.from(value)
  const expected = Buffer.from(secret)
  return provided.length === expected.length && timingSafeEqual(provided, expected)
}

function isLoopback(address: string | undefined) {
  const ipv4 = address?.replace(/^::ffff:/u, '') ?? ''
  return address === '::1' || (isIPv4(ipv4) && ipv4.startsWith('127.'))
}

const forwardingMarker =
  /^(?:forwarded|via|proxy-|cf-connecting-ip|true-client-ip|x-(?:forwarded|real-ip|proxy-|original-|client-ip|auth-request-|remote-user|retroassembly-proxy-))/iu

export function isTrustedLocalRequest(c: Context) {
  const { headers } = c.req.raw
  const names = [...headers.keys()]
  if (names.some((name) => name.startsWith('x-authentik-'))) {
    return false
  }
  if (headers.has(proxySecretHeader)) {
    return matchesSecret(c.req.header(proxySecretHeader), getRunTimeEnv().RETROASSEMBLY_RUN_TIME_LOCAL_PROXY_SECRET)
  }
  if (names.some((name) => forwardingMarker.test(name)) || !isLoopback(getConnInfo(c)?.remote.address)) {
    return false
  }
  const { hostname } = new URL(c.req.url)
  return hostname === 'localhost' || hostname === '[::1]' || isLoopback(hostname)
}

export function requireAuthentikIdentity(c: Context) {
  const env = getRunTimeEnv()
  const uid = c.req.header('X-Authentik-Uid')
  const username = c.req.header('X-Authentik-Username')
  if (
    !matchesSecret(c.req.header(proxySecretHeader), env.RETROASSEMBLY_RUN_TIME_AUTHENTIK_PROXY_SECRET) ||
    !validUid(uid) ||
    !validName(username)
  ) {
    throw new HTTPException(401, { message: 'Authentication required' })
  }
  const group = env.RETROASSEMBLY_RUN_TIME_AUTHENTIK_REQUIRED_GROUP
  if (group && !c.req.header('X-Authentik-Groups')?.split('|').includes(group)) {
    throw new HTTPException(403, { message: 'Forbidden' })
  }
  return { isMountedAdmin: uid === env.RETROASSEMBLY_RUN_TIME_AUTHENTIK_ADMIN_UID, uid, username }
}
