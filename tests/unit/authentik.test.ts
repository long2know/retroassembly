import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { it, type TestContext } from 'node:test'
import Database from 'better-sqlite3'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { Hono } from 'hono'
import { contextStorage } from 'hono/context-storage'
import { RouterContextProvider } from 'react-router'
import { z } from 'zod'
import { app as api } from '#@/api/app.ts'
import * as schema from '#@/databases/schema.ts'
import { libraryModeEnum, oidcIdentityTable, sessionTable, statusEnum, userTable } from '#@/databases/schema.ts'
import { auth } from '#@/middlewares/auth.ts'
import { baseUrl } from '#@/middlewares/base-url.ts'
import { globals } from '#@/middlewares/globals.ts'
import { loader as login } from '#@/pages/routes/login.tsx'
import { loader as logout } from '#@/pages/routes/logout.ts'
import { withBasePath } from '#@/utils/isomorphic/base-url.ts'
import { getLibraryLoaderData } from '#@/utils/server/loader-data.ts'
import { setMountedLibrary } from '#@/utils/server/mounted-library-runtime.ts'
import { createMountedLibrary } from '#@/utils/server/mounted-library.ts'

const proxyHeader = 'X-RetroAssembly-Proxy-Secret'
const proxySecret = randomBytes(32).toString('hex')
const localSecret = randomBytes(32).toString('hex')
const credentials = { password: randomUUID(), username: 'player' }
const identity = {
  [proxyHeader]: proxySecret,
  'X-Authentik-Uid': randomUUID(),
  'X-Authentik-Username': credentials.username,
}
const direct = { address: '127.0.0.1', origin: 'http://localhost' }
const users = '/api/v1/users'
const current = `${users}/current`
const hidden = '/api/v1/mounted-library/hidden'
const account = z.strictObject({ id: z.string().min(1), libraryMode: z.number(), username: z.string() })
const sessionResponse = z.object({ session: z.object({ token: z.string().min(1) }), user: account })

type RequestOptions = RequestInit & { address?: string; origin?: string }

function fixture(t: TestContext, mode: 'default' | 'authentik' | 'external' | 'split', basePath = '/') {
  t.mock.property(process, 'env', {
    BASE_URL: basePath,
    RETROASSEMBLY_RUN_TIME_AUTH_MODE: mode,
    RETROASSEMBLY_RUN_TIME_AUTHENTIK_PROXY_SECRET: mode === 'default' ? '' : proxySecret,
    RETROASSEMBLY_RUN_TIME_LOCAL_PROXY_SECRET: mode === 'split' ? localSecret : '',
  })
  const sqlite = new Database(':memory:')
  t.after(() => sqlite.close())
  const library = drizzle(sqlite, { casing: 'snake_case', schema })
  migrate(library, { migrationsFolder: 'src/databases/migrations' })
  const app = new Hono()
    .use(contextStorage())
    .use(baseUrl())
    .use(async (c, next) => {
      c.set('db', { library })
      await next()
    })
    .use(globals(), auth())
    .route(basePath, api)
    .get(withBasePath('/login'), async (c) => {
      const request = c.req.raw
      const context = new RouterContextProvider()
      return c.json(await login({ context, params: {}, pattern: '/login', request, url: new URL(request.url) }))
    })
    .get(withBasePath('/logout'), () => logout())
  for (const path of ['/library', '/library.data']) {
    app.get(withBasePath(path), async (c) => c.json(await getLibraryLoaderData()))
  }

  function enableMount() {
    process.env.RETROASSEMBLY_RUN_TIME_ENABLE_SHARED_ROM_LIBRARY = 'true'
    const roms = { directory: 'unused', identity: 'unused' }
    setMountedLibrary(createMountedLibrary(library, { metadataEnabled: false, roms, scanInterval: 0 }))
    t.after(() => setMountedLibrary(undefined))
  }

  async function request(path: string, options: RequestOptions = {}, status = 200) {
    const { address, origin = 'https://arcade.example', ...init } = options
    const bindings = address ? { incoming: { socket: { remoteAddress: address } } } : undefined
    const response = await app.request(`${origin}${withBasePath(path)}`, init, bindings)
    const headers = new Headers(init.headers)
    assert.equal(response.status, status, `${init.method ?? 'GET'} ${path} [${[...headers.keys()].join(', ')}]`)
    const output = `${JSON.stringify([...response.headers])}\n${await response.clone().text()}`
    const token =
      headers.get('Authorization')?.replace('Bearer ', '') ||
      headers.get('Cookie')?.match(/token=(?<id>[^;]+)/u)?.groups?.id
    const form = init.body instanceof URLSearchParams ? init.body : undefined
    const sensitive = [
      proxySecret,
      localSecret,
      token,
      headers.get('X-Authentik-Uid'),
      form?.get('password'),
      form?.get('new_password'),
    ]
    for (const value of sensitive) {
      assert.ok(!value || !output.includes(value), `Credential or upstream UID exposed by ${path}`)
    }
    if (mode !== 'default') {
      assert.equal(response.headers.get('Cache-Control'), 'private, no-store', path)
    }
    if (mode === 'authentik' || mode === 'external' || (mode === 'split' && headers.has('X-Authentik-Uid'))) {
      assert.equal(response.headers.get('Set-Cookie'), null, path)
    }
    return response
  }

  async function read(path: string, options?: RequestOptions) {
    const response = await request(path, options)
    return await response.json()
  }

  return { enableMount, library, read, request }
}

await it('keeps default login and session cookies independent of proxy headers', async (t) => {
  const { read, request } = fixture(t, 'default')
  const anonymous = await request('/library', { headers: identity }, 302)
  assert.equal(anonymous.headers.get('Location'), '/login')
  const registration = await request('/api/v1/auth/register', {
    body: new URLSearchParams(credentials),
    headers: identity,
    method: 'POST',
  })
  const { user } = z.object({ user: account }).parse(await registration.json())
  const cookie = registration.headers.get('Set-Cookie')?.split(';')[0] ?? ''
  assert.match(cookie, /^token=/u)
  assert.deepEqual(await read(current, { headers: { ...identity, Cookie: cookie } }), user)
})

for (const [mode, basePath] of [
  ['authentik', '/'],
  ['external', '/games/retro'],
] as const) {
  await it(`checks identity and exact group before creating profiles on APIs and pages at ${basePath}`, async (t) => {
    const { library, read, request } = fixture(t, mode, basePath)
    process.env.RETROASSEMBLY_RUN_TIME_AUTHENTIK_REQUIRED_GROUP = 'Arcade'
    const allowed = { ...identity, 'X-Authentik-Groups': 'Readers|Arcade|Staff' }
    for (const path of [current, '/api/v1/roms', '/login', '/library', '/library.data']) {
      await request(path, {}, 401)
      await request(path, { headers: identity }, 403)
    }
    for (const name of [proxyHeader, 'X-Authentik-Uid', 'X-Authentik-Username']) {
      const headers = new Headers(allowed)
      headers.delete(name)
      await request(current, { headers }, 401)
    }
    await request(current, { headers: { ...allowed, [proxyHeader]: localSecret } }, 401)
    await request(current, { headers: { ...allowed, 'X-Authentik-Uid': 'one, two' } }, 401)
    for (const groups of ['ArcadeExtras|NotArcade', 'arcade', 'Staff,Arcade']) {
      await request(current, { headers: { ...identity, 'X-Authentik-Groups': groups } }, 403)
    }
    assert.deepEqual(library.select().from(userTable).all(), [])
    assert.deepEqual(library.select().from(oidcIdentityTable).all(), [])

    const user = account.parse(await read(current, { headers: allowed }))
    assert.equal(user.username, credentials.username)
    assert.deepEqual(library.select({ password: userTable.passwordHash }).from(userTable).all(), [{ password: null }])
    assert.partialDeepStrictEqual(await read('/library.data', { headers: allowed }), {
      authMode: 'authentik',
      basePath,
      currentUser: user,
    })
    await request('/library', { headers: identity }, 403)
    const signOut = await request('/logout', { headers: allowed }, 302)
    assert.equal(signOut.headers.get('Location'), '/outpost.goauthentik.io/sign_out')
    assert.deepEqual(library.select().from(sessionTable).all(), [])
  })
}

await it('keeps play history by UID across renames, ignores impersonation and respects deactivation', async (t) => {
  const { enableMount, library, read, request } = fixture(t, 'authentik')
  enableMount()
  await library.insert(schema.romTable).values({
    fileId: 'mounted-game',
    fileName: 'Fixture.nes',
    id: 'shared',
    mountedSource: { available: true, metadata: 'disabled', path: 'nes/Fixture.nes', revision: 'fixture' },
    platform: 'nes',
  })
  const first = account.parse(await read(current, { headers: identity }))
  const other = { ...identity, 'X-Authentik-Uid': randomUUID() }
  const second = account.parse(await read(current, { headers: other }))
  assert.notEqual(first.id, second.id)
  await request('/api/v1/launch_records', {
    body: new URLSearchParams({ core: 'fceumm', rom: 'shared' }),
    headers: identity,
    method: 'POST',
  })
  process.env.RETROASSEMBLY_RUN_TIME_SUPERVISER_USER_IDS = first.id
  const renamed = { ...identity, 'X-Authentik-Username': 'renamed' }
  const page = z.object({ currentUser: account, recentlyLaunchedRoms: z.array(z.object({ id: z.string() })) })
  for (const [suffix, headers] of [
    [`?temp-user-id=${second.id}`, renamed],
    ['', { ...renamed, Cookie: `temp-user-id=${second.id}` }],
  ] as const) {
    assert.deepEqual(page.parse(await read(`/library${suffix}`, { headers })), {
      currentUser: { ...first, username: 'renamed' },
      recentlyLaunchedRoms: [{ id: 'shared' }],
    })
  }
  const otherPage = page.parse(await read('/library', { headers: other }))
  assert.deepEqual(otherPage, { currentUser: second, recentlyLaunchedRoms: [] })
  const binding = eq(oidcIdentityTable.userId, first.id)
  library.update(oidcIdentityTable).set({ status: statusEnum.deleted }).where(binding).run()
  await request(current, { headers: identity }, 403)
  library.update(oidcIdentityTable).set({ status: statusEnum.normal }).where(binding).run()
  library.update(userTable).set({ status: statusEnum.deleted }).where(eq(userTable.id, first.id)).run()
  await request(current, { headers: identity }, 403)
  assert.equal(await library.$count(userTable), 2)
})

await it('grants mounted administration only to the configured UID, never account or password management', async (t) => {
  const { enableMount, library, read, request } = fixture(t, 'authentik')
  enableMount()
  const first = account.parse(await read(current, { headers: identity }))
  await request(hidden, { headers: identity }, 403)
  await request(`${hidden}/missing/restore`, { headers: identity, method: 'POST' }, 403)
  assert.partialDeepStrictEqual(await read('/library', { headers: identity }), { canRestoreMountedGames: false })

  const headers = { ...identity, 'X-Authentik-Uid': randomUUID() }
  process.env.RETROASSEMBLY_RUN_TIME_AUTHENTIK_ADMIN_UID = headers['X-Authentik-Uid']
  assert.deepEqual(await read(hidden, { headers }), [])
  assert.partialDeepStrictEqual(await read('/library', { headers }), { canRestoreMountedGames: true })
  await request(hidden, { headers: identity }, 403)
  await request(users, { headers }, 403)
  for (const [method, path] of [
    ['POST', '/api/v1/auth/login'],
    ['POST', '/api/v1/auth/register'],
    ['PATCH', '/api/v1/auth/password'],
    ['POST', users],
    ['PATCH', `${users}/${first.id}`],
    ['DELETE', `${users}/${first.id}`],
  ]) {
    const body = new URLSearchParams({ ...credentials, libraryMode: '1', new_password: randomUUID() })
    await request(path, { body, headers, method }, 403)
  }
  assert.deepEqual(await read(current, { headers: identity }), first)
  assert.equal(await library.$count(userTable), 2)
  assert.equal(await library.$count(sessionTable), 0)
})

async function splitFixture(t: TestContext) {
  const { enableMount, library, read, request } = fixture(t, 'split', '/games/retro')
  enableMount()
  const remote = account.parse(await read(current, { headers: identity }))
  assert.partialDeepStrictEqual(await read('/login', direct), { formType: 'register' })
  const registration = await read('/api/v1/auth/register', {
    ...direct,
    body: new URLSearchParams(credentials),
    method: 'POST',
  })
  const { session, user } = sessionResponse.parse(registration)
  const owner = { ...direct, headers: { Authorization: `Bearer ${session.token}`, Cookie: `token=${session.token}` } }
  return { library, owner, read, remote, request, user }
}

await it('bootstraps a separate local owner and shares only that library after a remote visit', async (t) => {
  const { library, owner, read, remote, request, user } = await splitFixture(t)
  assert.notEqual(user.id, remote.id)
  assert.equal(user.username, remote.username)
  const newcomer = account.parse(await read(current, { headers: { ...identity, 'X-Authentik-Uid': randomUUID() } }))
  assert.notEqual(newcomer.id, user.id, 'A new UID cannot claim an existing local username')
  process.env.RETROASSEMBLY_RUN_TIME_SUPERVISER_USER_IDS = user.id
  assert.partialDeepStrictEqual(await read(`/library?temp-user-id=${remote.id}`, owner), {
    authMode: 'local',
    canRestoreMountedGames: true,
    currentUser: user,
  })
  assert.deepEqual(await read(hidden, owner), [])
  await request(hidden, { headers: identity }, 403)
  const accounts = z.array(z.object({ id: z.string(), isSuper: z.boolean() })).parse(await read(users, owner))
  assert.deepEqual(accounts, [{ id: user.id, isSuper: true }])
  const body = new URLSearchParams({ libraryMode: String(libraryModeEnum.shared) })
  await request(`${users}/${remote.id}`, { ...owner, body, method: 'PATCH' }, 404)
  await request(`${users}/${remote.id}`, { ...owner, method: 'DELETE' }, 404)

  const form = new URLSearchParams({ password: randomUUID(), username: 'reader' })
  const reader = account.parse(await read(users, { ...owner, body: form, method: 'POST' }))
  const readerPath = `${users}/${reader.id}`
  assert.deepEqual(await read(readerPath, { ...owner, body, method: 'PATCH' }), {
    ...reader,
    libraryMode: libraryModeEnum.shared,
  })
  const loginResult = await read('/api/v1/auth/login', { ...direct, body: form, method: 'POST' })
  const { session } = sessionResponse.parse(loginResult)
  const guest = { ...direct, headers: { Cookie: `token=${session.token}` } }
  await library.insert(schema.romTable).values([
    { fileId: 'a', fileName: 'Shared.nes', id: 'local', platform: 'nes', userId: user.id },
    { fileId: 'b', fileName: 'Private.nes', id: 'remote', platform: 'nes', userId: remote.id },
  ])
  assert.partialDeepStrictEqual(await read('/api/v1/roms/local', guest), { userId: user.id })
  await request('/api/v1/roms/remote', guest, 404)
  await request('/api/v1/roms/local', { headers: identity }, 404)
  await request(users, guest, 403)
  await request(readerPath, { ...owner, method: 'DELETE' })
  const expired = await request('/library', guest, 302)
  assert.equal(expired.headers.get('Location'), '/games/retro/login')
})

await it('trusts a local session only on direct loopback or the distinct local proxy', async (t) => {
  const { library, owner, read, remote, request, user } = await splitFixture(t)
  const session = owner.headers
  assert.deepEqual(await read(current, owner), user)
  assert.deepEqual(await read(current, { ...owner, address: '::1', origin: 'http://[::1]' }), user)
  await request(current, { ...owner, address: '192.0.2.1' }, 401)
  await request(current, { ...owner, address: undefined }, 401)
  await request(current, { ...owner, origin: 'https://arcade.example' }, 401)
  for (const marker of [
    'Forwarded',
    'X-Forwarded-For',
    'X-Forwarded-Host',
    'X-Forwarded-Proto',
    'X-Real-IP',
    'X-Authentik-Groups',
    'X-Authentik-Uid',
    proxyHeader,
  ]) {
    await request(current, { ...direct, headers: { ...session, [marker]: '127.0.0.1' } }, 401)
  }
  const trusted = { ...session, [proxyHeader]: localSecret, 'X-Forwarded-For': '192.0.2.1' }
  assert.deepEqual(await read(current, { headers: trusted }), user)
  await request(current, { headers: { ...identity, ...trusted } }, 401)
  await request('/library', { headers: session }, 401)
  assert.deepEqual(await read(current, { headers: { ...identity, ...session } }), remote)
  await request('/logout', { headers: { ...identity, ...session } }, 302)
  process.env.RETROASSEMBLY_RUN_TIME_AUTHENTIK_REQUIRED_GROUP = 'Arcade'
  await request(current, { headers: { ...identity, ...session } }, 403)
  assert.deepEqual(await read(current, owner), user)
  assert.equal(await library.$count(sessionTable), 1)
})
