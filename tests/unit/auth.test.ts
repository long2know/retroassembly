import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { describe, it } from 'node:test'
import { Hono } from 'hono'
import { contextStorage } from 'hono/context-storage'
import { getAuthMode, getSafeRedirectTo, getSafeRouterRedirectTo, resolveAuthMode } from '#@/utils/server/auth.ts'
import { getAuthentikLogoutUrl } from '#@/utils/server/authentik.ts'
import { getOidcConfiguration, getOidcUsernameAndRoles } from '#@/utils/server/oidc.ts'
import { resolveRequestUrl } from '#@/utils/server/request-url.ts'

await describe('authentication helpers', async () => {
  await it('accepts only application-relative redirects', () => {
    assert.equal(getSafeRedirectTo('/library/roms?sort=name'), '/library/roms?sort=name')
    assert.equal(getSafeRedirectTo('https://example.com'), '/library')
    assert.equal(getSafeRedirectTo('//example.com'), '/library')
    assert.equal(getSafeRedirectTo('/a/..//example.com'), '/library')
    assert.equal(getSafeRedirectTo('/a/%2e%2e//example.com'), '/library')
    assert.equal(getSafeRedirectTo('/a/../library?sort=name#games'), '/library?sort=name#games')
    assert.equal(getSafeRedirectTo(String.raw`/\example.com`), '/library')
    assert.equal(getSafeRedirectTo(undefined), '/library')
  })

  await it('rejects scheme-relative router redirects exposed by stripping the public prefix', function rejectsStrippedRedirects() {
    for (const basePath of ['/games/retroassembly', '/assets', '/api', '/login']) {
      const redirectTo = `${basePath}//outside.example?next=%2Flibrary#games`
      assert.equal(getSafeRedirectTo(redirectTo, basePath), redirectTo)
      assert.equal(getSafeRouterRedirectTo(redirectTo, basePath), '/library')
      assert.equal(getSafeRouterRedirectTo(`${basePath}/return/..//outside.example`, basePath), '/library')
    }
  })

  await it('preserves encoded internal router returns without repeating the public prefix', function preservesRouterReturns() {
    const routerPath = '/library/rom/Homebrew%20Pulse%2F1?sort=name%26region#saves%20latest'
    for (const basePath of ['/', '/games/retroassembly', '/assets', '/login']) {
      const publicPath = `${basePath === '/' ? '' : basePath}${routerPath}`
      assert.equal(getSafeRedirectTo(publicPath, basePath), publicPath)
      assert.equal(getSafeRouterRedirectTo(publicPath, basePath), routerPath)
    }
  })

  await it('retries failed discovery and caches successful discovery across callers', async (t) => {
    const issuer = 'https://id.example'
    t.mock.property(process, 'env', {
      ...process.env,
      RETROASSEMBLY_RUN_TIME_OIDC_CLIENT_ID: 'retroassembly',
      RETROASSEMBLY_RUN_TIME_OIDC_CLIENT_SECRET: 'secret',
      RETROASSEMBLY_RUN_TIME_OIDC_ISSUER: issuer,
    })
    const fetchMock = t.mock.method(globalThis, 'fetch', () => Promise.reject(new Error('Temporary provider outage')))

    const failures = await Promise.allSettled([getOidcConfiguration(), getOidcConfiguration()])
    assert.deepEqual(
      failures.map((result) => result.status),
      ['rejected', 'rejected'],
    )
    assert.equal(fetchMock.mock.callCount(), 1)

    fetchMock.mock.mockImplementation(() => Promise.resolve(Response.json({ issuer })))
    const [configuration, concurrentConfiguration] = await Promise.all([getOidcConfiguration(), getOidcConfiguration()])
    assert.equal(configuration.serverMetadata().issuer, issuer)
    assert.equal(concurrentConfiguration, configuration)
    assert.equal(await getOidcConfiguration(), configuration)
    assert.equal(fetchMock.mock.callCount(), 2)
  })

  await it('selects authentication by deployment configuration', () => {
    assert.equal(resolveAuthMode({}, 'node'), 'local')
    assert.equal(
      resolveAuthMode(
        {
          RETROASSEMBLY_RUN_TIME_SUPABASE_ANON_KEY: 'key',
          RETROASSEMBLY_RUN_TIME_SUPABASE_URL: 'https://supabase.example',
        },
        'workerd',
      ),
      'supabase',
    )
    assert.equal(
      resolveAuthMode(
        {
          RETROASSEMBLY_RUN_TIME_OIDC_CLIENT_ID: 'retroassembly',
          RETROASSEMBLY_RUN_TIME_OIDC_CLIENT_SECRET: 'secret',
          RETROASSEMBLY_RUN_TIME_OIDC_ISSUER: 'https://id.example',
        },
        'node',
      ),
      'oidc',
    )
  })

  await it('rejects incomplete, conflicting, and Workers OIDC configuration', () => {
    const oidc = {
      RETROASSEMBLY_RUN_TIME_OIDC_CLIENT_ID: 'retroassembly',
      RETROASSEMBLY_RUN_TIME_OIDC_CLIENT_SECRET: 'secret',
      RETROASSEMBLY_RUN_TIME_OIDC_ISSUER: 'https://id.example',
    }
    assert.throws(() => resolveAuthMode({ RETROASSEMBLY_RUN_TIME_OIDC_ISSUER: 'https://id.example' }, 'node'))
    assert.throws(() => resolveAuthMode(oidc, 'workerd'))
    assert.throws(() =>
      resolveAuthMode(
        {
          ...oidc,
          RETROASSEMBLY_RUN_TIME_SUPABASE_ANON_KEY: 'key',
          RETROASSEMBLY_RUN_TIME_SUPABASE_URL: 'https://supabase.example',
        },
        'node',
      ),
    )
  })

  await it('requires an explicit Node proxy mode and independent, header-safe secrets', () => {
    const secret = randomBytes(16).toString('hex')
    const settings = {
      RETROASSEMBLY_RUN_TIME_AUTH_MODE: 'authentik',
      RETROASSEMBLY_RUN_TIME_AUTHENTIK_PROXY_SECRET: secret,
    }
    const split = { ...settings, RETROASSEMBLY_RUN_TIME_AUTH_MODE: 'split' }
    assert.equal(resolveAuthMode(settings, 'node'), 'authentik')
    assert.equal(resolveAuthMode({ ...settings, RETROASSEMBLY_RUN_TIME_AUTH_MODE: 'external' }, 'node'), 'authentik')
    assert.equal(resolveAuthMode(split, 'node'), 'split')
    assert.equal(
      resolveAuthMode({ ...split, RETROASSEMBLY_RUN_TIME_LOCAL_PROXY_SECRET: randomBytes(32).toString('hex') }, 'node'),
      'split',
    )
    for (const config of [settings, split]) {
      assert.throws(() => resolveAuthMode(config, 'workerd'), /Node/u)
      for (const invalid of ['', secret.slice(1), `${secret}\t`, `${secret}é`, ` ${secret}`]) {
        assert.throws(
          () => resolveAuthMode({ ...config, RETROASSEMBLY_RUN_TIME_AUTHENTIK_PROXY_SECRET: invalid }, 'node'),
          /AUTHENTIK_PROXY_SECRET/u,
        )
      }
      for (const key of ['OIDC_ISSUER', 'OIDC_REQUIRED_ROLE', 'OIDC_SCOPES', 'SUPABASE_ANON_KEY', 'SUPABASE_URL']) {
        assert.throws(
          () => resolveAuthMode({ ...config, [`RETROASSEMBLY_RUN_TIME_${key}`]: 'configured' }, 'node'),
          /OIDC or Supabase/u,
        )
      }
    }
    assert.throws(() => resolveAuthMode({ RETROASSEMBLY_RUN_TIME_AUTH_MODE: 'unknown' }, 'node'), /AUTH_MODE/u)
    assert.throws(() => resolveAuthMode({ RETROASSEMBLY_RUN_TIME_AUTHENTIK_ADMIN_UID: 'uid' }, 'node'), /Proxy/u)
    assert.throws(() => resolveAuthMode({ RETROASSEMBLY_RUN_TIME_LOCAL_PROXY_SECRET: secret }, 'node'), /Proxy/u)
    assert.throws(
      () => resolveAuthMode({ ...settings, RETROASSEMBLY_RUN_TIME_LOCAL_PROXY_SECRET: secret }, 'node'),
      /split/u,
    )
    assert.throws(
      () => resolveAuthMode({ ...split, RETROASSEMBLY_RUN_TIME_LOCAL_PROXY_SECRET: secret }, 'node'),
      /different/u,
    )
    assert.throws(
      () => resolveAuthMode({ ...split, RETROASSEMBLY_RUN_TIME_LOCAL_PROXY_SECRET: 'short' }, 'node'),
      /LOCAL_PROXY_SECRET/u,
    )
    assert.throws(
      () => resolveAuthMode({ ...settings, RETROASSEMBLY_RUN_TIME_AUTHENTIK_REQUIRED_GROUP: 'A|B' }, 'node'),
      /GROUP/u,
    )
  })

  await it('checks the direct Node peer as well as the URL and proxy markers in split mode', async (t) => {
    t.mock.property(process, 'env', {
      RETROASSEMBLY_RUN_TIME_AUTH_MODE: 'split',
      RETROASSEMBLY_RUN_TIME_AUTHENTIK_PROXY_SECRET: randomBytes(32).toString('hex'),
    })
    const app = new Hono().use(contextStorage()).get('/', (c) => c.text(getAuthMode()))
    async function mode(remoteAddress: string, hostname: string, headers?: HeadersInit) {
      const response = await app.request(
        `http://${hostname}/`,
        { headers },
        { incoming: { socket: { remoteAddress } } },
      )
      return await response.text()
    }
    assert.equal(await mode('::ffff:127.0.0.1', '127.0.0.1:8000'), 'local')
    assert.equal(await mode('::1', '[::1]'), 'local')
    assert.equal(await mode('127.0.0.2', 'localhost', { 'X-RetroAssembly-Account': 'save-owner' }), 'local')
    assert.equal(await mode('::ffff:192.0.2.1', 'localhost'), 'authentik')
    assert.equal(await mode('127.0.0.1', '127.arcade.example'), 'authentik')
    for (const marker of ['Via', 'X-Forwarded-Port', 'X-Authentik-Email', 'X-RetroAssembly-Proxy-Secret']) {
      assert.equal(await mode('127.0.0.1', 'localhost', { [marker]: '' }), 'authentik', marker)
    }
  })

  await it('accepts only HTTPS or unambiguous origin-relative Authentik logout destinations', () => {
    const settings = {
      RETROASSEMBLY_RUN_TIME_AUTH_MODE: 'external',
      RETROASSEMBLY_RUN_TIME_AUTHENTIK_PROXY_SECRET: randomBytes(32).toString('hex'),
    }
    assert.equal(getAuthentikLogoutUrl(''), '/outpost.goauthentik.io/sign_out')
    for (const url of ['https://id.example/logout?next=%2F', '/auth/sign-out?next=%2F']) {
      assert.equal(
        resolveAuthMode({ ...settings, RETROASSEMBLY_RUN_TIME_AUTHENTIK_LOGOUT_URL: url }, 'node'),
        'authentik',
      )
      assert.equal(getAuthentikLogoutUrl(url), url)
    }
    for (const url of [
      'http://id.example/logout',
      'https://user:password@id.example/logout',
      'https:///external.example',
      '//external.example',
      '/a/%2e%2e//external.example',
      String.raw`/\external.example`,
      '/%2Fexternal.example',
      '/path\r\nLocation: /other',
      'logout',
    ]) {
      assert.throws(
        () => resolveAuthMode({ ...settings, RETROASSEMBLY_RUN_TIME_AUTHENTIK_LOGOUT_URL: url }, 'node'),
        /AUTHENTIK_LOGOUT_URL/u,
        url,
      )
    }
  })

  await it('reads OIDC usernames and role arrays', () => {
    assert.deepEqual(getOidcUsernameAndRoles({ preferred_username: ' arcade ', roles: ['retroassembly', 'other'] }), {
      roles: ['retroassembly', 'other'],
      username: 'arcade',
    })
  })

  await it('normalizes a single OIDC role', () => {
    assert.deepEqual(getOidcUsernameAndRoles({ preferred_username: 'arcade', roles: 'retroassembly' }), {
      roles: ['retroassembly'],
      username: 'arcade',
    })
  })

  await it('allows a missing roles claim when role gating is disabled', () => {
    assert.deepEqual(getOidcUsernameAndRoles({ preferred_username: 'arcade' }), {
      roles: [],
      username: 'arcade',
    })
  })

  await it('rejects missing identity claims', () => {
    assert.throws(() => getOidcUsernameAndRoles({ roles: ['retroassembly'] }))
    assert.throws(() => getOidcUsernameAndRoles({ preferred_username: 'arcade' }, true))
    assert.throws(() => getOidcUsernameAndRoles({ preferred_username: 'arcade', roles: [1] }, true))
  })

  await it('resolves the public request URL behind a reverse proxy', () => {
    assert.equal(
      resolveRequestUrl({
        forwardedHost: 'retroassembly.example.com',
        forwardedProtocol: 'https',
        requestUrl: 'http://retroassembly:3000/login/oidc',
      }).href,
      'https://retroassembly.example.com/login/oidc',
    )
  })

  await it('uses the first value from chained reverse-proxy headers', () => {
    assert.equal(
      resolveRequestUrl({
        forwardedHost: 'retroassembly.example.com, proxy.internal',
        forwardedProtocol: 'https, http',
        requestUrl: 'http://retroassembly:3000/login/oidc',
      }).origin,
      'https://retroassembly.example.com',
    )
  })
})
