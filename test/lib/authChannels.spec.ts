/* eslint-disable @typescript-eslint/no-explicit-any */
//
// The session in a cookie, by default, and what that changes.
//
// The default mode is `COOKIE`. Each test below guards against one way a cookie mode fails: one
// channel per configuration, so turning the cookie on switches the header off and every
// integration token with it; a cookie that dies before its token; no renewal at all; the platform
// session and the tenant one written into the same cookie. Each goes through `server.inject` with
// the real hook and the real handlers, because the property in doubt is what a request carrying a
// cookie actually gets back, not what a helper returns when called.
//
// The refresh credential is not a second JWT signed with the same secret as the access one: it is
// an opaque secret that means nothing without the session row, it rotates at every renewal, and
// presenting a spent one closes the session instead of renewing it.
//
import { expect } from 'expect'
import fastify from 'fastify'
import jwtValidator from '@fastify/jwt'
import cookie from '@fastify/cookie'
import authHook from '../../lib/hooks/onRequest.js'
import { logout, refreshToken } from '../../lib/api/auth/controller/auth.js'
import { logout as systemLogout, renew as systemRenew } from '../../lib/api/system/controller/systemAuth.js'
import { impersonate, endImpersonation } from '../../lib/api/tenants/controller/tenants.js'
import { authMode, INTEGRATION_TYP, loadAuthMode, refreshCookiePath } from '../../lib/util/credential.js'
import { parseRefreshCredential } from '../../lib/util/session.js'
import { fakeSessionStore } from './fixtures/sessionStore.js'
import { fakeFlowStore } from './fixtures/flowStore.js'
import { controlStart, decorateAuthRegistry, passwordLogin, tenantStart, useFrameworkFlows } from './fixtures/flowLogin.js'
import { fakeGovernanceLog } from './fixtures/governanceLog.js'

const SECRET = 'auth-channels-test-secret-32-chars!!'
const COOKIE_SECRET = 'auth-channels-cookie-secret-32-chars'
const ACCESS_TTL = 7200
// The default idle clock of the session registry, which is what both cookies of a session live by.
const IDLE_TTL = 30 * 86400

const ACME = { id: 'id-acme', slug: 'acme', status: 'active' }
const USER: any = { id: 'u1', externalId: 'u-ext-1', email: 'anna@acme.test', roles: ['admin'], confirmed: true, blocked: false }
const MFA_USER: any = { ...USER, id: 'u2', externalId: 'u-ext-2', email: 'mfa@acme.test', mfaEnabled: true }
const TARGET: any = { id: 'u3', externalId: 'u-ext-3', email: 'target@acme.test', roles: ['admin'], confirmed: true, blocked: false }
const INTEGRATION = { id: 't1', externalId: 't-ext-1', roles: ['admin'] }
const OPERATOR: any = { id: 's1', externalId: 's-ext-1', email: 'root@system.test', roles: ['system:admin'], blocked: false }

;(global as any).log = {}

const PUBLIC = [{ code: 'public' }]
const ADMIN = [{ code: 'admin' }]
const SYSTEM_ADMIN = [{ code: 'system:admin' }]

async function build() {
  const users = [USER, MFA_USER, TARGET]
  const records = new Map<string, any>()

  const server: any = fastify()
  await server.register(cookie, { secret: COOKIE_SECRET })
  await server.register(jwtValidator, { secret: SECRET, sign: { expiresIn: `${ACCESS_TTL}s` } })
  // No refresh namespace: the refresh credential is an opaque secret whose only meaning is a row
  // in the registry, so the store below is what makes renewal exist at all.
  const sessions = fakeSessionStore()
  server.decorate('sessionManager', sessions.manager)
  server.decorate('sessionRows', sessions.rows)
  server.decorate('authFlowManager', fakeFlowStore().manager)
  decorateAuthRegistry(server)

  server.decorate('userManager', {
    isImplemented: () => true,
    isValidUser: async (u: any) => !!u && !u.blocked,
    isPasswordToBeChanged: () => false,
    retrieveUserByPassword: async (_c: any, email: string, pw: string) => (pw === 'pw' ? users.find((u) => u.email === email) ?? null : null),
    retrieveUserByEmail: async (_c: any, email: string) => users.find((u) => u.email === email) ?? null,
    retrieveUserById: async (_c: any, id: string) => users.find((u) => u.id === id) ?? null,
    retrieveUserByExternalId: async (_c: any, ext: string) => users.find((u) => u.externalId === ext) ?? null,
    retrieveMfaSecret: async () => 'MFA-SECRET',
    updateUserById: async () => ({})
  })
  server.decorate('tokenManager', {
    isImplemented: () => true,
    isValidToken: async () => true,
    retrieveTokenByExternalId: async (_c: any, ext: string) => (ext === INTEGRATION.externalId ? INTEGRATION : null)
  })
  server.decorate('systemUserManager', {
    isImplemented: () => true,
    retrieveSystemUserByPassword: async (_c: any, email: string, pw: string) => (email === OPERATOR.email && pw === 'pw' ? OPERATOR : null),
    retrieveSystemUserByExternalId: async (_c: any, ext: string) => (ext === OPERATOR.externalId ? OPERATOR : null)
  })
  server.decorate('tenantManager', {
    isImplemented: () => true,
    getTenant: async (_c: any, id: string) => (id === ACME.id ? ACME : null)
  })
  server.decorate('provider', { tenant: async (row: any) => ({ kind: 'tenant', tenantId: row.id }) })
  server.decorate('governanceLogManager', fakeGovernanceLog())
  server.decorate('mfaManager', { verify: (code: string) => (code === '123456' ? 1 : null) })
  server.decorate('impersonationManager', {
    isImplemented: () => true,
    openImpersonation: async (_c: any, data: any) => {
      const record = { id: `imp-${records.size + 1}`, revokedAt: null, ...data }
      records.set(record.id, record)
      return record
    },
    getImpersonation: async (_c: any, id: string) => {
      const r = records.get(id)
      return r && !r.revokedAt ? r : null
    },
    revokeImpersonation: async (_c: any, id: string) => {
      const r = records.get(id)
      if (!r || r.revokedAt) return false
      r.revokedAt = new Date()
      return true
    }
  })

  // What the tenant resolution would have done: every tenant route of this server is acme's.
  server.addHook('onRequest', async (req: any) => {
    req.control = { kind: 'control' }
    req.dataScope = { requestId: String(req.id) }
    if (req.routeOptions?.config?.tenantContext !== false) {
      req.tenant = { kind: 'tenant', tenantId: ACME.id }
      req.tenantInfo = { id: ACME.id, slug: ACME.slug }
    }
  })
  server.addHook('onRequest', authHook)

  const tenant = (requiredRoles: any[]) => ({ config: { tenantContext: true, requiredRoles } })
  const control = (requiredRoles: any[]) => ({ config: { tenantContext: false, requiredRoles } })

  server.post('/auth/flow/start', tenant(PUBLIC), tenantStart)
  server.post('/auth/logout', tenant(PUBLIC), logout)
  server.post('/auth/refresh-token', tenant(PUBLIC), refreshToken)
  server.get('/orders', tenant(ADMIN), async (req: any) => ({ who: req.user?.email ?? req.token?.id, imp: req.impersonation?.id ?? null }))
  server.get('/open', tenant(PUBLIC), async (req: any) => ({ who: req.user?.email ?? null }))

  server.post('/system/auth/flow/start', control(PUBLIC), controlStart)
  server.post('/system/auth/logout', control(PUBLIC), systemLogout)
  server.post('/system/auth/refresh-token', control(PUBLIC), systemRenew)
  server.get('/platform', control(SYSTEM_ADMIN), async (req: any) => ({ who: req.systemUser?.email ?? null }))
  server.post('/tenants/:id/impersonate', control(SYSTEM_ADMIN), impersonate)
  server.post('/tenants/impersonate/end', control(SYSTEM_ADMIN), endImpersonation)

  await server.ready()
  return server
}

const cookieOf = (res: any, name: string) => res.cookies.find((c: any) => c.name === name)
const codeOf = (res: any) => JSON.parse(res.body)?.code
const unsigned = (server: any, value: string) => server.unsignCookie(value).value as string

async function tenantLogin(server: any, email = USER.email) {
  return server.inject({ method: 'POST', url: '/auth/flow/start', payload: passwordLogin(email) })
}

async function systemLogin(server: any) {
  return server.inject({ method: 'POST', url: '/system/auth/flow/start', payload: passwordLogin(OPERATOR.email) })
}

async function systemSession(server: any) {
  return cookieOf(await systemLogin(server), 'control_token').value as string
}

/** The same cookie once its token is past its time: same claims, signed by the same server. */
function expiredCopy(server: any, value: string) {
  const { exp: _exp, iat: _iat, ...claims } = server.jwt.decode(unsigned(server, value))
  return server.signCookie(server.jwt.sign({ ...claims, iat: Math.floor(Date.now() / 1000) - ACCESS_TTL - 60 })) as string
}

let saved: Record<string, string | undefined>

describe('auth channels · the session in a cookie by default (T-10.37, T-10.38, T-10.39)', () => {
  let restoreFlows: () => void
  before(() => (restoreFlows = useFrameworkFlows()))
  after(() => restoreFlows())

  before(() => {
    saved = { mode: process.env.AUTH_MODE, prefix: process.env.COOKIE_PATH_PREFIX }
    ;(global as any).savedAuthChannels = { roles: (global as any).roles, config: (global as any).config }
    ;(global as any).roles = { public: { code: 'public', name: 'Public' }, admin: { code: 'admin', name: 'Admin' } }
    ;(global as any).config = { options: { tenants: { strategy: 'schema', engine: 'postgres' } } }
    delete process.env.AUTH_MODE
    loadAuthMode()
    delete process.env.COOKIE_PATH_PREFIX
  })

  after(() => {
    const prev = (global as any).savedAuthChannels
    ;(global as any).roles = prev.roles
    ;(global as any).config = prev.config
    if (saved.mode === undefined) delete process.env.AUTH_MODE
    else process.env.AUTH_MODE = saved.mode
    loadAuthMode()
    if (saved.prefix === undefined) delete process.env.COOKIE_PATH_PREFIX
    else process.env.COOKIE_PATH_PREFIX = saved.prefix
  })

  describe('the mode', () => {
    afterEach(() => {
      delete process.env.AUTH_MODE
      loadAuthMode()
    })

    it('is COOKIE when nobody sets it', () => {
      expect(authMode()).toBe('COOKIE')
    })

    it('refuses a value that is not a mode, instead of reading it as the other one', () => {
      // Case does not matter, and a value that is not a mode is never read as `BEARER`.
      process.env.AUTH_MODE = 'cookie'
      expect(loadAuthMode()).toBe('COOKIE')
      process.env.AUTH_MODE = 'COOKIES'
      expect(() => loadAuthMode()).toThrow(/COOKIE or BEARER/)
    })

    it('is read once at boot, not from the environment on every request', () => {
      process.env.AUTH_MODE = 'BEARER'
      expect(loadAuthMode()).toBe('BEARER')
      process.env.AUTH_MODE = 'COOKIE'
      expect(authMode()).toBe('BEARER')
      expect(loadAuthMode()).toBe('COOKIE')
    })
  })

  describe('T-10.37 · one kind of credential per channel', () => {
    it('writes the session into httpOnly cookies and leaves the body without tokens', async () => {
      const server = await build()
      const res = await tenantLogin(server)

      expect(res.statusCode).toBe(200)
      const body = JSON.parse(res.body)
      expect(body.token).toBeNull()
      expect(body.refreshToken).toBeNull()

      const access = cookieOf(res, 'auth_token')
      expect(access).toMatchObject({ path: '/', httpOnly: true, sameSite: 'Strict' })
      const refresh = cookieOf(res, 'refresh_token')
      // Only the renewal route ever receives the refresh token.
      expect(refresh).toMatchObject({ path: '/auth/refresh-token', httpOnly: true, sameSite: 'Strict' })
      await server.close()
    })

    it('writes them Secure in every environment that is not a developer or a test one', async () => {
      const server = await build()
      const env = process.env.NODE_ENV
      const secure = async (nodeEnv?: string, insecure?: string) => {
        if (nodeEnv === undefined) delete process.env.NODE_ENV
        else process.env.NODE_ENV = nodeEnv
        if (insecure !== undefined) process.env.COOKIE_INSECURE = insecure
        try {
          const res = await tenantLogin(server)
          return ['auth_token', 'refresh_token'].map((name) => cookieOf(res, name).secure === true)
        } finally {
          process.env.NODE_ENV = env
          delete process.env.COOKIE_INSECURE
        }
      }
      try {
        // A name nobody thought of is a server somebody reaches over the network.
        for (const name of [undefined, '', 'production', 'staging', 'demo', 'Production']) {
          expect([name, await secure(name)]).toEqual([name, [true, true]])
        }
        for (const name of ['development', 'memory', 'test']) {
          expect([name, await secure(name)]).toEqual([name, [false, false]])
        }
        // The way out is written by hand, and only a yes opens it.
        expect(await secure('staging', 'true')).toEqual([false, false])
        expect(await secure('staging', 'maybe')).toEqual([true, true])
      } finally {
        await server.close()
      }
    })

    it('authenticates a request by the cookie alone', async () => {
      const server = await build()
      const token = cookieOf(await tenantLogin(server), 'auth_token').value
      const res = await server.inject({ method: 'GET', url: '/orders', cookies: { auth_token: token } })
      expect(res.statusCode).toBe(200)
      expect(JSON.parse(res.body).who).toBe(USER.email)
      await server.close()
    })

    it('still accepts an integration token from the header, which v4 cookie mode did not read at all', async () => {
      const server = await build()
      const integration = server.jwt.sign({ sub: INTEGRATION.externalId, typ: INTEGRATION_TYP })
      const res = await server.inject({ method: 'GET', url: '/orders', headers: { authorization: `Bearer ${integration}` } })
      expect(res.statusCode).toBe(200)
      expect(JSON.parse(res.body).who).toBe(INTEGRATION.id)
      await server.close()
    })

    it('refuses a session token taken out of its cookie and replayed in the header', async () => {
      const server = await build()
      const session = unsigned(server, cookieOf(await tenantLogin(server), 'auth_token').value)
      const res = await server.inject({ method: 'GET', url: '/orders', headers: { authorization: `Bearer ${session}` } })
      expect(res.statusCode).toBe(401)
      expect(codeOf(res)).toBe('CREDENTIAL_CHANNEL')
      await server.close()
    })

    it('treats that same header as no credential on a public route, as it does any bad token', async () => {
      const server = await build()
      const session = server.jwt.sign({ sub: USER.externalId, tid: ACME.id })
      const res = await server.inject({ method: 'GET', url: '/open', headers: { authorization: `Bearer ${session}` } })
      expect(res.statusCode).toBe(200)
      expect(JSON.parse(res.body).who).toBeNull()
      await server.close()
    })

    it('never resolves an integration token out of a cookie', async () => {
      const server = await build()
      const planted = server.signCookie(server.jwt.sign({ sub: INTEGRATION.externalId, typ: INTEGRATION_TYP }))
      const res = await server.inject({ method: 'GET', url: '/orders', cookies: { auth_token: planted } })
      expect(res.statusCode).toBe(401)
      expect(codeOf(res)).toBe('CREDENTIAL_CHANNEL')
      // Without the label it is a person's credential, looked up among the persons alone.
      const unlabelled = server.signCookie(server.jwt.sign({ sub: INTEGRATION.externalId }))
      const asPerson = await server.inject({ method: 'GET', url: '/orders', cookies: { auth_token: unlabelled } })
      expect(asPerson.statusCode).toBe(404)
      await server.close()
    })

    it('keeps the platform session in its own cookie, which a tenant route does not read', async () => {
      const server = await build()
      const res = await server.inject({ method: 'POST', url: '/system/auth/flow/start', payload: passwordLogin(OPERATOR.email) })
      expect(res.statusCode).toBe(200)
      expect(JSON.parse(res.body).refreshToken).toBeNull()
      expect(cookieOf(res, 'auth_token')).toBeUndefined()
      expect(cookieOf(res, 'control_refresh_token')).toMatchObject({ path: '/system/auth/refresh-token' })

      const control = cookieOf(res, 'control_token').value
      const platform = await server.inject({ method: 'GET', url: '/platform', cookies: { control_token: control } })
      expect(platform.statusCode).toBe(200)
      expect(JSON.parse(platform.body).who).toBe(OPERATOR.email)

      const tenantSide = await server.inject({ method: 'GET', url: '/orders', cookies: { control_token: control } })
      expect(tenantSide.statusCode).toBe(401)
      await server.close()
    })

    it('does not let a platform route read the tenant cookie either', async () => {
      const server = await build()
      const token = cookieOf(await tenantLogin(server), 'auth_token').value
      const res = await server.inject({ method: 'GET', url: '/platform', cookies: { auth_token: token } })
      expect(res.statusCode).toBe(401)
      await server.close()
    })

    it('clears both cookies of the plane on logout', async () => {
      const server = await build()
      const res = await server.inject({ method: 'POST', url: '/auth/logout' })
      expect(cookieOf(res, 'auth_token')).toMatchObject({ value: '', path: '/' })
      expect(cookieOf(res, 'refresh_token')).toMatchObject({ value: '', path: '/auth/refresh-token' })
      await server.close()
    })

    it('clears both cookies of the plane when the session names a subject that no longer exists', async () => {
      // A user deleted while their browser still held a session: the signature stays good, so
      // every request the browser sends would answer 404, the login included, and only the
      // server can remove an httpOnly cookie.
      const server = await build()
      const vanished = server.signCookie(server.jwt.sign({ sub: 'u-ext-vanished' }))
      const res = await server.inject({ method: 'GET', url: '/orders', cookies: { auth_token: vanished } })
      expect([res.statusCode, codeOf(res)]).toEqual([404, 'SUBJECT_NOT_FOUND'])
      expect(cookieOf(res, 'auth_token')).toMatchObject({ value: '', path: '/' })
      expect(cookieOf(res, 'refresh_token')).toMatchObject({ value: '', path: '/auth/refresh-token' })

      const operator = server.signCookie(server.jwt.sign({ sub: 'op-ext-vanished', scp: 'control' }))
      const platform = await server.inject({ method: 'GET', url: '/platform', cookies: { control_token: operator } })
      expect([platform.statusCode, codeOf(platform)]).toEqual([404, 'SUBJECT_NOT_FOUND'])
      expect(cookieOf(platform, 'control_token')).toMatchObject({ value: '' })
      expect(cookieOf(platform, 'control_refresh_token')).toMatchObject({ value: '' })
      expect(cookieOf(platform, 'auth_token')).toBeUndefined()
      await server.close()
    })

    it('limits the refresh cookie to the path the browser sees behind a prefix-stripping proxy', () => {
      process.env.COOKIE_PATH_PREFIX = '/api/'
      try {
        expect(refreshCookiePath('tenant')).toBe('/api/auth/refresh-token')
        expect(refreshCookiePath('control')).toBe('/api/system/auth/refresh-token')
      } finally {
        delete process.env.COOKIE_PATH_PREFIX
      }
      expect(refreshCookiePath('tenant')).toBe('/auth/refresh-token')
    })
  })

  describe('T-10.37 · MFA and impersonation go through the cookie too', () => {
    it('writes no session cookie while the second factor is owed, and its credential opens no route (F36)', async () => {
      const server = await build()
      const first = await tenantLogin(server, MFA_USER.email)
      expect(first.statusCode).toBe(202)
      expect(JSON.parse(first.body).flow).toBeNull()
      // The flow has a cookie of its own, scoped to the flow routes; the session cookies are untouched.
      const flow = cookieOf(first, 'auth_flow')
      expect(flow).toMatchObject({ path: '/auth/flow', httpOnly: true })
      expect(cookieOf(first, 'auth_token')).toBeUndefined()
      expect(cookieOf(first, 'refresh_token')).toBeUndefined()

      // Planted where a session goes, it is not a JWT and authenticates nobody.
      const planted = await server.inject({ method: 'GET', url: '/orders', cookies: { auth_token: flow.value } })
      expect(planted.statusCode).toBe(401)
      await server.close()
    })

    it('opens an impersonation in the tenant cookie, and the operator keeps the session that can end it', async () => {
      const server = await build()
      const control = await systemSession(server)

      const opened = await server.inject({
        method: 'POST',
        url: `/tenants/${ACME.id}/impersonate`,
        cookies: { control_token: control },
        payload: { userId: TARGET.email, reason: 'ticket 4412' }
      })
      expect(opened.statusCode).toBe(200)
      const body = JSON.parse(opened.body)
      expect(body.token).toBeNull()
      expect(cookieOf(opened, 'control_token')).toBeUndefined()
      expect(cookieOf(opened, 'refresh_token')).toMatchObject({ value: '' })
      const imp = cookieOf(opened, 'auth_token')
      // Thirty minutes, the impersonation TTL, read from the token: an impersonation does not renew.
      expect(Math.abs(imp.maxAge - 1800)).toBeLessThanOrEqual(1)

      const acting = await server.inject({ method: 'GET', url: '/orders', cookies: { auth_token: imp.value } })
      expect(acting.statusCode).toBe(200)
      expect(JSON.parse(acting.body)).toEqual({ who: TARGET.email, imp: body.impersonationId })

      const ended = await server.inject({
        method: 'POST',
        url: '/tenants/impersonate/end',
        cookies: { control_token: control, auth_token: imp.value },
        payload: { impersonationId: body.impersonationId }
      })
      expect(ended.statusCode).toBe(200)
      expect(cookieOf(ended, 'auth_token')).toMatchObject({ value: '' })

      const after = await server.inject({ method: 'GET', url: '/orders', cookies: { auth_token: imp.value } })
      expect(after.statusCode).toBe(403)
      expect(codeOf(after)).toBe('IMPERSONATION_ENDED')
      // Ended from somewhere else, the cookie is still in the browser: it goes, and does not close a public route.
      expect(cookieOf(after, 'auth_token')).toMatchObject({ value: '' })
      const open = await server.inject({ method: 'GET', url: '/open', cookies: { auth_token: imp.value } })
      expect([open.statusCode, JSON.parse(open.body)]).toEqual([200, { who: null }])
      expect(cookieOf(open, 'auth_token')).toMatchObject({ value: '' })
      await server.close()
    })

    it('leaves the tenant cookie alone when it holds another session than the one being ended', async () => {
      const server = await build()
      const control = await systemSession(server)
      const open = async () =>
        JSON.parse(
          (
            await server.inject({
              method: 'POST',
              url: `/tenants/${ACME.id}/impersonate`,
              cookies: { control_token: control },
              payload: { userId: TARGET.email, reason: 'ticket 4412' }
            })
          ).body
        )
      const first = await open()
      const tenantCookie = cookieOf(await tenantLogin(server), 'auth_token').value

      const ended = await server.inject({
        method: 'POST',
        url: '/tenants/impersonate/end',
        cookies: { control_token: control, auth_token: tenantCookie },
        payload: { impersonationId: first.impersonationId }
      })
      expect(ended.statusCode).toBe(200)
      expect(cookieOf(ended, 'auth_token')).toBeUndefined()
      await server.close()
    })
  })

  describe('T-10.38 · the cookies live as long as the session', () => {
    it('keeps both cookies as long as the session, and the access token as long as its own exp', async () => {
      const server = await build()
      const login = await tenantLogin(server)
      const renewed = await server.inject({
        method: 'POST',
        url: '/auth/refresh-token',
        cookies: { refresh_token: cookieOf(login, 'refresh_token').value }
      })
      for (const res of [login, renewed]) {
        const access = cookieOf(res, 'auth_token')
        const claims = server.jwt.decode(unsigned(server, access.value))
        expect(claims.exp - claims.iat).toBe(ACCESS_TTL)
        // The earlier of the two clocks of the row, which with the defaults is the idle one.
        expect(Math.abs(access.maxAge - IDLE_TTL)).toBeLessThanOrEqual(2)
        const refresh = cookieOf(res, 'refresh_token')
        expect(Math.abs(refresh.maxAge - IDLE_TTL)).toBeLessThanOrEqual(2)
        expect(parseRefreshCredential(unsigned(server, refresh.value))).toBeTruthy()
      }
      await server.close()
    })

    it('keeps the access cookie as long as its token when no row backs the session', async () => {
      process.env.JWT_REFRESH = 'false'
      try {
        const server = await build()
        const res = await tenantLogin(server)
        expect(Math.abs(cookieOf(res, 'auth_token').maxAge - ACCESS_TTL)).toBeLessThanOrEqual(1)
        expect(cookieOf(res, 'refresh_token')).toMatchObject({ value: '' })
        await server.close()
      } finally {
        delete process.env.JWT_REFRESH
      }
    })

    for (const plane of [
      { name: 'tenant', login: tenantLogin, access: 'auth_token', refresh: 'refresh_token', base: '/auth' },
      { name: 'control', login: systemLogin, access: 'control_token', refresh: 'control_refresh_token', base: '/system/auth' }
    ]) {
      it(`closes the session at a logout that comes after the access token expired, on the ${plane.name} plane`, async () => {
        const server = await build()
        const login = await plane.login(server)
        // What the browser still holds: the cookie the login wrote, with a token past its time.
        expect(cookieOf(login, plane.access).maxAge).toBeGreaterThan(ACCESS_TTL)
        const held = expiredCopy(server, cookieOf(login, plane.access).value)
        const refresh = cookieOf(login, plane.refresh).value

        const out = await server.inject({ method: 'POST', url: `${plane.base}/logout`, cookies: { [plane.access]: held } })
        expect(out.statusCode).toBe(200)
        const res = await server.inject({ method: 'POST', url: `${plane.base}/refresh-token`, cookies: { [plane.refresh]: refresh } })
        expect(res.statusCode).toBe(401)
        expect(codeOf(res)).toBe('REFRESH_REQUIRED')
        await server.close()
      })
    }

    it('takes an expired token in the cookie for no token: anonymous where the route is public, 401 elsewhere', async () => {
      const server = await build()
      const held = expiredCopy(server, cookieOf(await tenantLogin(server), 'auth_token').value)
      const operator = expiredCopy(server, await systemSession(server))
      const open = await server.inject({ method: 'GET', url: '/open', cookies: { auth_token: held } })
      expect([open.statusCode, JSON.parse(open.body).who]).toEqual([200, null])
      for (const [url, cookies] of [['/orders', { auth_token: held }], ['/platform', { control_token: operator }]] as const) {
        for (const sent of [cookies, {}]) {
          const res = await server.inject({ method: 'GET', url, cookies: sent as Record<string, string> })
          expect([url, res.statusCode, codeOf(res)]).toEqual([url, 401, 'UNAUTHORIZED'])
        }
      }
      await server.close()
    })

    it('closes nothing at a logout whose token this server did not sign', async () => {
      const server = await build()
      const login = await tenantLogin(server)
      const [head, body] = unsigned(server, cookieOf(login, 'auth_token').value).split('.')
      const forged = server.signCookie(`${head}.${body}.${Buffer.alloc(32, 1).toString('base64url')}`)
      await server.inject({ method: 'POST', url: '/auth/logout', cookies: { auth_token: forged } })
      const cookies = { refresh_token: cookieOf(login, 'refresh_token').value }
      expect((await server.inject({ method: 'POST', url: '/auth/refresh-token', cookies })).statusCode).toBe(200)
      await server.close()
    })
  })

  describe('T-11.8 · renewal rotates the credential', () => {
    it('renews from the refresh cookie alone, and hands back a different credential', async () => {
      const server = await build()
      const first = cookieOf(await tenantLogin(server), 'refresh_token').value

      const res = await server.inject({ method: 'POST', url: '/auth/refresh-token', cookies: { refresh_token: first } })
      expect(res.statusCode).toBe(200)
      expect(JSON.parse(res.body).token).toBeNull()

      const second = cookieOf(res, 'refresh_token').value
      expect(second).not.toBe(first)

      const renewed = cookieOf(res, 'auth_token').value
      const orders = await server.inject({ method: 'GET', url: '/orders', cookies: { auth_token: renewed } })
      expect(orders.statusCode).toBe(200)
      // The access token names the session it belongs to, so an action can be attributed to a
      // device and not only to a person.
      expect(server.jwt.decode(unsigned(server, renewed)).sid).toBeTruthy()
      await server.close()
    })

    it('accepts the just-rotated credential inside the grace window, because two tabs renew together', async () => {
      const server = await build()
      const first = cookieOf(await tenantLogin(server), 'refresh_token').value
      await server.inject({ method: 'POST', url: '/auth/refresh-token', cookies: { refresh_token: first } })

      // The same credential the other tab already spent, one instant later: an honest client, not
      // a thief, and throwing it out would be the bug this window exists to avoid.
      const late = await server.inject({ method: 'POST', url: '/auth/refresh-token', cookies: { refresh_token: first } })
      expect(late.statusCode).toBe(200)
      await server.close()
    })

    it('closes the session when a spent credential comes back outside the window (T-11.9)', async () => {
      process.env.SESSION_GRACE_SECONDS = '0'
      try {
        const server = await build()
        const stolen = cookieOf(await tenantLogin(server), 'refresh_token').value
        const legitimate = cookieOf(
          await server.inject({ method: 'POST', url: '/auth/refresh-token', cookies: { refresh_token: stolen } }),
          'refresh_token'
        ).value

        const replay = await server.inject({ method: 'POST', url: '/auth/refresh-token', cookies: { refresh_token: stolen } })
        expect(replay.statusCode).toBe(401)
        expect(codeOf(replay)).toBe('SESSION_REUSE_DETECTED')
        expect(cookieOf(replay, 'refresh_token')).toMatchObject({ value: '' })

        // The whole family goes, not only the copy that came back: the server cannot tell which
        // of the two holders is the owner, so the owner logs in again and the thief gets nothing.
        const after = await server.inject({ method: 'POST', url: '/auth/refresh-token', cookies: { refresh_token: legitimate } })
        expect(after.statusCode).toBe(401)
        expect(codeOf(after)).toBe('REFRESH_REQUIRED')
        await server.close()
      } finally {
        delete process.env.SESSION_GRACE_SECONDS
      }
    })

    it('closes the session for a credential spent many renewals ago, and for no other secret', async () => {
      const server = await build()
      const renewWith = async (raw: string) => {
        const res = await server.inject({ method: 'POST', url: '/auth/refresh-token', cookies: { refresh_token: server.signCookie(raw) } })
        return { status: res.statusCode, code: res.statusCode === 200 ? null : codeOf(res), next: unsigned(server, cookieOf(res, 'refresh_token')?.value ?? '') }
      }
      const loggedIn = async () => unsigned(server, cookieOf(await tenantLogin(server), 'refresh_token').value) as string
      // A session rotates once in a window, so between two renewals the window has to be over.
      const pastTheWindow = () => {
        for (const row of server.sessionRows.values()) if (row.rotatedAt) row.rotatedAt = new Date(Date.now() - 11_000)
      }
      const twice = async (raw: string) => {
        const { next } = await renewWith(raw)
        pastTheWindow()
        const again = await renewWith(next as string)
        pastTheWindow()
        return again.next as string
      }
      const [first, foreign] = [await loggedIn(), await loggedIn()]
      const [third, other] = [await twice(first), await twice(foreign)]

      // A secret that names this session and never belonged to it: made up, or spent by another one.
      const [version, routing, sid] = third.split('.')
      const invented = [version, routing, sid, Buffer.alloc(32, 1).toString('base64url'), Buffer.alloc(32, 2).toString('base64url')]
      const swapped = [version, routing, sid, ...foreign.split('.').slice(3)]
      for (const forged of [invented, swapped]) {
        expect(await renewWith(forged.join('.'))).toMatchObject({ status: 401, code: 'REFRESH_REQUIRED' })
      }
      const fourth = await renewWith(third)
      expect(fourth.status).toBe(200)

      expect(await renewWith(first)).toMatchObject({ status: 401, code: 'SESSION_REUSE_DETECTED' })
      expect(await renewWith(fourth.next as string)).toMatchObject({ status: 401, code: 'REFRESH_REQUIRED' })
      expect((await renewWith(other)).status).toBe(200)
      await server.close()
    })

    it('ends the session on logout, so the credential that survived the browser does not renew (T-11.10)', async () => {
      const server = await build()
      const login = await tenantLogin(server)
      const access = cookieOf(login, 'auth_token').value
      const refresh = cookieOf(login, 'refresh_token').value

      const out = await server.inject({ method: 'POST', url: '/auth/logout', cookies: { auth_token: access, refresh_token: refresh } })
      expect(out.statusCode).toBe(200)
      expect(cookieOf(out, 'refresh_token')).toMatchObject({ value: '', path: '/auth/refresh-token' })

      // Clearing the cookies is not a logout: the refresh credential they carried must stop working.
      const res = await server.inject({ method: 'POST', url: '/auth/refresh-token', cookies: { refresh_token: refresh } })
      expect(res.statusCode).toBe(401)
      expect(codeOf(res)).toBe('REFRESH_REQUIRED')
      await server.close()
    })

    it('renews the platform session from its own refresh cookie', async () => {
      const server = await build()
      const login = await server.inject({ method: 'POST', url: '/system/auth/flow/start', payload: passwordLogin(OPERATOR.email) })
      const refresh = cookieOf(login, 'control_refresh_token').value

      const res = await server.inject({ method: 'POST', url: '/system/auth/refresh-token', cookies: { control_refresh_token: refresh } })
      expect(res.statusCode).toBe(200)
      const platform = await server.inject({ method: 'GET', url: '/platform', cookies: { control_token: cookieOf(res, 'control_token').value } })
      expect(platform.statusCode).toBe(200)
      await server.close()
    })

    it('answers 401 REFRESH_REQUIRED when there is no refresh cookie, so the client goes to the login', async () => {
      const server = await build()
      const res = await server.inject({ method: 'POST', url: '/auth/refresh-token' })
      expect(res.statusCode).toBe(401)
      expect(codeOf(res)).toBe('REFRESH_REQUIRED')
      await server.close()
    })

    it('refuses a credential nobody issued, and clears the cookies when it names no session', async () => {
      const server = await build()
      const raw = unsigned(server, cookieOf(await tenantLogin(server), 'refresh_token').value)
      const renewWith = (forged: string) =>
        server.inject({ method: 'POST', url: '/auth/refresh-token', cookies: { refresh_token: server.signCookie(forged) } })
      const [version, routing] = raw.split('.')
      const bytes = (fill: number) => Buffer.alloc(32, fill).toString('base64url')
      const nowhere = await renewWith([version, routing, globalThis.crypto.randomUUID(), bytes(1), bytes(2)].join('.'))
      expect(nowhere.statusCode).toBe(401)
      expect(cookieOf(nowhere, 'refresh_token')).toMatchObject({ value: '' })

      // The session it names is alive, and the cookies may be the ones a password change has just written.
      const forged = await renewWith(raw.slice(0, -4) + 'AAAA')
      expect(forged.statusCode).toBe(401)
      expect(cookieOf(forged, 'refresh_token')).toBeUndefined()
      expect((await renewWith(raw)).statusCode).toBe(200)
      await server.close()
    })

    it('does not let an access token stand in for the refresh credential', async () => {
      const server = await build()
      const access = unsigned(server, cookieOf(await tenantLogin(server), 'auth_token').value)
      const res = await server.inject({ method: 'POST', url: '/auth/refresh-token', cookies: { refresh_token: server.signCookie(access) } })
      // Not even a shape this version recognises: a JWT is three segments, a credential is four
      // and starts with its own version marker.
      expect(res.statusCode).toBe(401)
      await server.close()
    })

    it('does not let a refresh credential open a route', async () => {
      const server = await build()
      const refresh = unsigned(server, cookieOf(await tenantLogin(server), 'refresh_token').value)
      const res = await server.inject({ method: 'GET', url: '/orders', cookies: { auth_token: server.signCookie(refresh) } })
      expect(res.statusCode).toBe(401)
      await server.close()
    })
  })

  describe('bearer mode keeps its contract, and rotates too', () => {
    beforeEach(() => {
      process.env.AUTH_MODE = 'BEARER'
      loadAuthMode()
    })
    afterEach(() => {
      delete process.env.AUTH_MODE
      loadAuthMode()
    })

    it('returns both credentials in the body and rotates the refresh one on renewal', async () => {
      const server = await build()
      const res = await tenantLogin(server)
      expect(cookieOf(res, 'auth_token')).toBeUndefined()
      const { token, refreshToken: refresh } = JSON.parse(res.body)
      expect(typeof token).toBe('string')
      expect(parseRefreshCredential(refresh)).toBeTruthy()

      const renewed = await server.inject({ method: 'POST', url: '/auth/refresh-token', payload: { refreshToken: refresh } })
      expect(renewed.statusCode).toBe(200)
      const body = JSON.parse(renewed.body)
      expect(typeof body.token).toBe('string')
      // A refresh token left untouched for its whole lifetime would make a stolen one worth months.
      expect(body.refreshToken).not.toBe(refresh)
      await server.close()
    })

    it('refuses an access token in the place of the refresh credential', async () => {
      const server = await build()
      const { token } = JSON.parse((await tenantLogin(server)).body)
      const res = await server.inject({ method: 'POST', url: '/auth/refresh-token', payload: { refreshToken: token } })
      expect(res.statusCode).toBe(401)
      await server.close()
    })

    it('refuses a refresh credential in the Authorization header', async () => {
      const server = await build()
      const { refreshToken: refresh } = JSON.parse((await tenantLogin(server)).body)
      const res = await server.inject({ method: 'GET', url: '/orders', headers: { authorization: `Bearer ${refresh}` } })
      expect(res.statusCode).toBe(401)
      await server.close()
    })

    it('answers a refusal, not a 500, for a credential that is not one', async () => {
      const server = await build()
      const res = await server.inject({ method: 'POST', url: '/auth/refresh-token', payload: { refreshToken: 'not.a.credential' } })
      expect(res.statusCode).toBe(401)
      await server.close()
    })
  })
})
