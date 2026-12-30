/* eslint-disable @typescript-eslint/no-explicit-any */
//
// What a new password does to the sessions of the account, and what the mailed tokens leave in the
// database. The handlers run behind the real authentication hook, with the real managers on PGlite:
// a session that survives is one that a request still opens, not a row that says so.
//
import { expect } from 'expect'
import bcrypt from 'bcrypt'
import { eq, sql } from 'drizzle-orm'
import fastify from 'fastify'
import jwtValidator from '@fastify/jwt'
import cookie from '@fastify/cookie'
import authHook from '../../lib/hooks/onRequest.js'
import * as auth from '../../lib/api/auth/controller/auth.js'
import { block, resetPasswordByAdmin } from '../../lib/api/users/controller/user.js'
import { createAccessLogManager } from '../../lib/database/managers/accessLog.js'
import { createExternalIdentityManager } from '../../lib/database/managers/externalIdentity.js'
import { createSessionManager } from '../../lib/database/managers/session.js'
import { createUserManager } from '../../lib/database/managers/user.js'
import { column, table } from '../../lib/database/managers/runtime.js'
import { issueSession, loadAuthMode } from '../../lib/util/credential.js'
import { passwordPace } from '../../lib/util/passwordPace.js'
import { migratedPglite, type Migrated } from './fixtures/migrated.js'

const bag = global as any
bag.log = {}

const ACME = { id: 'id-acme', slug: 'acme', status: 'active' }
const PASSWORD = 'Acme-pw-123456'
const NEXT = 'Next-pw-123456'

describe('database/managers · a new password and the sessions of the account', function () {
  this.timeout(60000)
  const users = createUserManager()
  const sessions = createSessionManager()
  const identities = createExternalIdentityManager()
  let db: Migrated
  let tenant: any
  let saved: any
  let server: any
  let mailed: (string | null)[] = []
  let resets: (string | null)[] = []
  const accounts = () => table(db.raw, 'user')
  const row = async (id: string): Promise<any> => (await db.raw.db.select().from(accounts()).where(eq(column(accounts(), 'id'), id as never)))[0]
  /** The times the access log says that every session of this identifier ended. */
  const endings = async (externalId: string): Promise<number> => {
    const log = table(db.raw, 'accessLog')
    const rows: any[] = await db.raw.db.select().from(log).where(eq(column(log, 'subjectId'), externalId as never))
    return rows.filter((entry) => entry.event === 'tokens.invalidated').length
  }

  before(async () => {
    saved = { roles: bag.roles, config: bag.config, mode: process.env.AUTH_MODE }
    bag.roles = { public: { code: 'public' }, admin: { code: 'admin' } }
    bag.config = { options: { allow_admin_change_password_users: true, tenants: { strategy: 'schema', engine: 'postgres' } } }
    db = await migratedPglite()
    tenant = db.tenant
  })
  after(async () => {
    bag.roles = saved.roles
    bag.config = saved.config
    if (saved.mode === undefined) delete process.env.AUTH_MODE
    else process.env.AUTH_MODE = saved.mode
    loadAuthMode()
    await db?.close()
  })
  afterEach(async () => {
    mailed = []
    resets = []
    await server?.close()
    await db.raw.db.delete(table(db.raw, 'session'))
    await db.raw.db.delete(table(db.raw, 'externalIdentity'))
    await db.raw.db.delete(accounts())
  })

  async function serve(mode: 'BEARER' | 'COOKIE', managers: { users?: any; sessions?: any } = {}) {
    process.env.AUTH_MODE = mode
    loadAuthMode()
    server = fastify()
    await server.register(cookie, { secret: 'password-sessions-cookie-secret-32c' })
    await server.register(jwtValidator, {
      secret: 'password-sessions-jwt-secret-32-chars',
      sign: { expiresIn: '1h' },
      ...(mode === 'COOKIE' ? { cookie: { cookieName: 'auth_token', signed: true } } : {})
    })
    server.decorate('userManager', managers.users ?? users)
    server.decorate('sessionManager', managers.sessions ?? sessions)
    server.decorate('accessLogManager', createAccessLogManager())
    server.decorate('tokenManager', { isImplemented: () => false })
    server.addHook('onRequest', async (req: any) => {
      req.tenant = tenant
      req.tenantInfo = ACME
    })
    server.addHook('onRequest', authHook)

    const open = (requiredRoles: any[]) => ({ config: { tenantContext: true, requiredRoles } })
    const everyone = open([{ code: 'public' }])
    server.post('/login', everyone, async (req: any, reply: any) => {
      const user: any = await users.retrieveUserByEmail(tenant, req.body.email)
      const claims = { sub: user.externalId, tid: ACME.id }
      return await issueSession(reply, 'tenant', claims, { ctx: tenant, manager: sessions, subjectId: user.externalId, scope: 'tenant', routing: ACME.id })
    })
    server.get('/me', everyone, async (req: any) => ({ id: req.user?.id ?? null }))
    server.post('/auth/refresh-token', everyone, auth.refreshToken)
    server.post('/auth/change-password', everyone, auth.changePassword)
    server.post('/auth/reset-password', everyone, auth.resetPassword)
    server.post('/auth/confirm-email', everyone, auth.confirmEmail)
    // What `global.postAuth` receives, which is the project's side of the delivery.
    const deliver = async (req: any, _reply: any, payload: any) => {
      mailed.push(req.confirmationToken ?? null)
      return payload
    }
    server.post('/auth/resend-confirmation', { ...everyone, preSerialization: deliver }, auth.resendConfirmation)
    const deliverReset = async (req: any, _reply: any, payload: any) => {
      resets.push(req.resetToken ?? null)
      return payload
    }
    server.post('/auth/forgot-password', { ...everyone, preSerialization: deliverReset }, auth.forgotPassword)
    server.post('/auth/invalidate-tokens', everyone, auth.invalidateTokens)
    server.post('/auth/unregister', everyone, auth.unregister)
    server.post('/auth/logout', everyone, auth.logout)
    server.post('/users/:id/block', open([{ code: 'admin' }]), block)
    server.post('/users/:id/reset-password', open([{ code: 'admin' }]), resetPasswordByAdmin)
    await server.ready()
  }

  const account = async (email: string, roles: string[] = []) => {
    const user: any = await users.createUser(tenant, { email, password: PASSWORD, roles, confirmed: true })
    return user
  }

  /** One device: it keeps what the server hands it, in the channel of the mode, as a client does. */
  async function device(email: string) {
    const held: { token?: string; refresh?: string; cookies: Record<string, string> } = { cookies: {} }
    const send = async (method: 'GET' | 'POST', url: string, payload?: any) => {
      // The renewal is asked with the refresh credential alone, as when the access token is over.
      const headers = held.token && url !== '/auth/refresh-token' ? { authorization: `Bearer ${held.token}` } : {}
      const res = await server.inject({ method, url, headers, cookies: held.cookies, ...(payload ? { payload } : {}) })
      const body = JSON.parse(res.body || 'null')
      if (body?.token) held.token = body.token
      if (body?.refreshToken) held.refresh = body.refreshToken
      for (const set of res.cookies as any[]) {
        if (set.value) held.cookies[set.name] = set.value
        else delete held.cookies[set.name]
      }
      return { status: res.statusCode, body }
    }
    await send('POST', '/login', { email })
    return {
      send,
      held,
      change: () => send('POST', '/auth/change-password', { email, oldPassword: PASSWORD, newPassword1: NEXT, newPassword2: NEXT }),
      identity: async () => (await send('GET', '/me')).body?.id ?? null,
      renew: async () => (await send('POST', '/auth/refresh-token', held.refresh ? { refreshToken: held.refresh } : {})).status
    }
  }

  /** A renewal asked by somebody else who holds what a device has in its hands at this moment. */
  const copyOf = ({ held }: Awaited<ReturnType<typeof device>>) => {
    const taken = structuredClone(held)
    const payload = taken.refresh ? { refreshToken: taken.refresh } : {}
    return () => server.inject({ method: 'POST', url: '/auth/refresh-token', cookies: taken.cookies, payload })
  }
  const liveRows = async () => {
    const rows: any[] = await db.raw.db.select().from(table(db.raw, 'session'))
    return rows.filter((session) => !session.revokedAt).length
  }
  /** The registry, with something that happens once, right after the call of one of its methods. */
  const interrupted = (method: 'findBySecret' | 'rotate') => {
    const next: { act: (() => Promise<unknown>) | null } = { act: null }
    const manager = {
      ...sessions,
      [method]: async (...args: any[]) => {
        const answer = await (sessions as any)[method](...args)
        const act = next.act
        next.act = null
        await act?.()
        return answer
      }
    }
    return { manager, next }
  }

  for (const mode of ['BEARER', 'COOKIE'] as const) {
    describe(`with AUTH_MODE=${mode}`, () => {
      it('leaves a copy of the refresh credential with nothing to open and nothing to close', async () => {
        await serve(mode)
        const anna = await account('anna@acme.test')
        const here = await device('anna@acme.test')
        const spent = copyOf(here)
        expect(await here.renew()).toBe(200)
        const copy = copyOf(here)

        expect((await here.change()).status).toBe(200)
        for (const thief of [copy, spent, copy]) expect((await thief()).statusCode).toBe(401)
        expect(await here.identity()).toBe(anna.id)
        expect(await here.renew()).toBe(200)
        expect((await copy()).statusCode).toBe(401)
        expect(await liveRows()).toBe(1)
      })

      it('refuses a renewal that a change of password overtakes, and closes nothing with it', async () => {
        const { manager, next } = interrupted('findBySecret')
        await serve(mode, { sessions: manager })
        const anna = await account('anna@acme.test')
        const here = await device('anna@acme.test')
        const renewal = copyOf(here)

        next.act = async () => expect((await here.change()).status).toBe(200)
        const lost = await renewal()
        expect(lost.statusCode).toBe(401)
        // The cookies the change wrote belong to the same browser: a refusal must not take them away.
        expect(lost.cookies).toEqual([])
        expect(await liveRows()).toBe(1)
        expect(await here.identity()).toBe(anna.id)
        expect(await here.renew()).toBe(200)
      })

      it('ends every other session on a change of password, and keeps the caller signed in', async () => {
        await serve(mode)
        const anna = await account('anna@acme.test')
        const [here, elsewhere] = [await device('anna@acme.test'), await device('anna@acme.test')]

        const handed = mode === 'BEARER' ? expect.any(String) : null
        expect(await here.change()).toEqual({ status: 200, body: { ok: true, token: handed, refreshToken: handed } })
        expect(await endings(anna.externalId)).toBe(1)

        expect(await elsewhere.identity()).toBeNull()
        expect(await elsewhere.renew()).toBe(401)
        expect(await here.identity()).toBe(anna.id)
        expect(await here.renew()).toBe(200)
        expect(await here.identity()).toBe(anna.id)
      })

      it('ends every session on a reset by email and on a reset by an administrator', async () => {
        await serve(mode)
        const anna = await account('anna@acme.test')
        await account('root@acme.test', ['admin'])
        const root = await device('root@acme.test')

        const byMail = await device('anna@acme.test')
        expect(await byMail.identity()).toBe(anna.id)
        const code = await users.forgotPassword(tenant, 'anna@acme.test', 600)
        const visitor = await device('root@acme.test')
        expect((await visitor.send('POST', '/auth/reset-password', { code, newPassword1: NEXT, newPassword2: NEXT })).body).toEqual({ ok: true })
        expect(await endings(anna.externalId)).toBe(1)
        expect(await byMail.identity()).toBeNull()
        expect(await byMail.renew()).toBe(401)

        const byAdmin = await device('anna@acme.test')
        const { externalId } = await row(anna.id)
        expect((await root.send('POST', `/users/${anna.id}/reset-password`, { password: PASSWORD })).body).toEqual({ ok: true })
        expect(await endings(externalId)).toBe(1)
        expect(await byAdmin.identity()).toBeNull()
        expect(await byAdmin.renew()).toBe(401)
        expect(await root.identity()).not.toBeNull()
      })
    })
  }

  describe('when something fails between the password and the sessions', () => {
    const broken = async (): Promise<never> => {
      throw new Error('the database went away')
    }
    /** The three ways to a new password, each asked by whoever may ask it. */
    const ways = {
      'a change of password': async (own: any) =>
        await own.send('POST', '/auth/change-password', { email: 'anna@acme.test', oldPassword: PASSWORD, newPassword1: NEXT, newPassword2: NEXT }),
      'a reset by email': async (_own: any, visitor: any) => {
        const code = await users.forgotPassword(tenant, 'anna@acme.test', 600)
        return await visitor.send('POST', '/auth/reset-password', { code, newPassword1: NEXT, newPassword2: NEXT })
      },
      'a reset by an administrator': async (_own: any, visitor: any, id: string) =>
        await visitor.send('POST', `/users/${id}/reset-password`, { password: NEXT })
    }
    const opensWith = async (password: string) => Boolean(await users.retrieveUserByPassword(tenant, 'anna@acme.test', password))

    for (const [name, ask] of Object.entries(ways)) {
      it(`leaves the old password and every session as they were: ${name}`, async () => {
        await serve('BEARER', { users: { ...users, resetExternalId: broken } })
        const anna = await account('anna@acme.test')
        await account('root@acme.test', ['admin'])
        const [own, other, root] = [await device('anna@acme.test'), await device('anna@acme.test'), await device('root@acme.test')]

        expect((await ask(own, root, anna.id)).status).toBe(500)
        expect(await endings(anna.externalId)).toBe(0)
        expect([await opensWith(PASSWORD), await opensWith(NEXT)]).toEqual([true, false])
        expect([await own.identity(), await other.identity()]).toEqual([anna.id, anna.id])
        expect([await own.renew(), await other.renew()]).toEqual([200, 200])
      })

      it(`leaves nobody inside when the manager has no transaction to offer: ${name}`, async () => {
        const after = (write: (...args: any[]) => Promise<unknown>) => async (...args: any[]) => {
          await write(...args)
          return await broken()
        }
        const bare = {
          ...users,
          within: undefined,
          changePassword: after((...args) => (users.changePassword as any)(...args)),
          resetPassword: after((...args) => (users.resetPassword as any)(...args))
        }
        await serve('BEARER', { users: bare })
        const anna = await account('anna@acme.test')
        await account('root@acme.test', ['admin'])
        const [own, other, root] = [await device('anna@acme.test'), await device('anna@acme.test'), await device('root@acme.test')]

        expect((await ask(own, root, anna.id)).status).toBe(500)
        expect([await own.identity(), await other.identity()]).toEqual([null, null])
        // 403 for the session that was to go on: its row names an identifier nobody carries.
        expect([await own.renew(), await other.renew()]).toEqual([name === 'a change of password' ? 403 : 401, 401])
      })
    }

    it('undoes a change whose own session could not be carried on', async () => {
      await serve('BEARER', { sessions: { ...sessions, moveSession: broken } })
      const anna = await account('anna@acme.test')
      const own = await device('anna@acme.test')
      expect((await ways['a change of password'](own)).status).toBe(500)
      expect([await opensWith(PASSWORD), await opensWith(NEXT)]).toEqual([true, false])
      expect([await own.identity(), await own.renew()]).toEqual([anna.id, 200])
    })

    it('ends the sessions with the password where the manager has no transaction to offer', async () => {
      await serve('BEARER', { users: { ...users, within: undefined } })
      const anna = await account('anna@acme.test')
      const [own, other] = [await device('anna@acme.test'), await device('anna@acme.test')]
      expect((await ways['a change of password'](own)).body).toMatchObject({ ok: true })
      expect([await own.identity(), await own.renew()]).toEqual([anna.id, 200])
      expect([await other.identity(), await other.renew()]).toEqual([null, 401])
      expect(await opensWith(NEXT)).toBe(true)
    })
  })

  describe('when another act lands while the new password is being hashed', () => {
    const THIEF = 'Thief-pw-123456'
    const acts = {
      'a reset by mail': async (visitor: any, _id: string, code: any) =>
        await visitor.send('POST', '/auth/reset-password', { code, newPassword1: NEXT, newPassword2: NEXT }),
      'a reset by an administrator': async (root: any, id: string) => await root.send('POST', `/users/${id}/reset-password`, { password: NEXT })
    }
    /**
     * A change of password asked with the old one, `act` committed after the check and before the
     * write. The container of the test has one connection: `within` hands over the plain handle, so
     * the statements of the two interleave as they do between two transactions of Postgres.
     */
    async function changeAcross(act: (root: any, id: string, code: any) => Promise<any>) {
      await serve('BEARER', { users: { ...users, within: async (ctx: any, change: any) => await change(ctx) } })
      const anna = await account('anna@acme.test')
      await account('root@acme.test', ['admin'])
      const [thief, root] = [await device('anna@acme.test'), await device('root@acme.test')]
      const code = await users.forgotPassword(tenant, 'anna@acme.test', 600)
      const hash = bcrypt.hash
      let landed: any
      ;(bcrypt as any).hash = async (password: string, cost: number) => {
        if (password === THIEF) landed = await act(root, anna.id, code)
        return await hash(password, cost)
      }
      try {
        const form = { email: 'anna@acme.test', oldPassword: PASSWORD, newPassword1: THIEF, newPassword2: THIEF }
        const changed = await thief.send('POST', '/auth/change-password', form)
        return { anna, landed, changed }
      } finally {
        ;(bcrypt as any).hash = hash
      }
    }
    const opensWith = async (password: string) => Boolean(await users.retrieveUserByPassword(tenant, 'anna@acme.test', password))

    for (const [name, act] of Object.entries(acts)) {
      it(`${name} wins`, async () => {
        const { anna, landed, changed } = await changeAcross(act)
        expect(landed).toMatchObject({ status: 200, body: { ok: true } })
        expect(changed).toMatchObject({ status: 403, body: { message: 'Wrong credentials' } })
        expect([await opensWith(NEXT), await opensWith(THIEF)]).toEqual([true, false])
        // The reset ended the sessions, and the change that failed ended none.
        expect(await endings(anna.externalId)).toBe(1)
        expect(await endings((await row(anna.id)).externalId)).toBe(0)
      })
    }

    for (const [name, write] of Object.entries({ 'a block': { blocked: true }, 'a removal': { deletedAt: new Date() } })) {
      it(`${name} wins`, async () => {
        const { anna, changed } = await changeAcross(async (_root, id) => {
          await db.raw.db.update(accounts()).set(write).where(eq(column(accounts(), 'id'), id as never))
        })
        expect(changed).toMatchObject({ status: 403, body: { message: 'Wrong credentials' } })
        expect(await bcrypt.compare(PASSWORD, (await row(anna.id)).password)).toBe(true)
      })
    }

    it('nothing stops a change whose old hash was made at another cost', async () => {
      const anna = await account('anna@acme.test')
      const cheap = await bcrypt.hash(PASSWORD, 4)
      await db.raw.db.update(accounts()).set({ password: cheap }).where(eq(column(accounts(), 'id'), anna.id as never))
      expect(await users.changePassword(tenant, 'anna@acme.test', NEXT, PASSWORD)).toBe(true)
      expect(await opensWith(NEXT)).toBe(true)
    })
  })

  it('asks for the old password at the pace of a login, on the browser that reset it by mail', async () => {
    await serve('COOKIE')
    await account('anna@acme.test')
    const owner = await device('anna@acme.test')
    const code = await users.forgotPassword(tenant, 'anna@acme.test', 600)
    await owner.send('POST', '/auth/reset-password', { code, newPassword1: NEXT, newPassword2: NEXT })
    // The session that asked for the reset ended with it, and this answer takes its cookies away.
    expect(await owner.identity()).toBeNull()
    await owner.send('POST', '/login', { email: 'anna@acme.test' })
    const elsewhere = await device('anna@acme.test')

    // Five guesses not answered yet, and five in the queue behind them.
    let answer = () => {}
    const pending = new Promise<void>((resolve) => (answer = resolve))
    const address = { plane: 'tenant' as const, tenantId: ACME.id, email: 'anna@acme.test' }
    const strangers = Array.from({ length: 10 }, () => passwordPace.run(address, () => pending, () => false))
    const form = { email: 'anna@acme.test', oldPassword: NEXT, newPassword1: PASSWORD, newPassword2: PASSWORD }
    expect(await elsewhere.send('POST', '/auth/change-password', form)).toMatchObject({
      status: 429,
      body: { code: 'AUTH_TOO_MANY_ATTEMPTS', retryAt: expect.any(String) }
    })
    expect(await owner.send('POST', '/auth/change-password', form)).toMatchObject({ status: 200, body: { ok: true } })
    answer()
    await Promise.all(strangers)
  })

  it('checks the old password of the owner before the guesses of a stranger who keeps failing', async () => {
    await serve('BEARER')
    await account('anna@acme.test')
    const owner = await device('anna@acme.test')
    const address = { plane: 'tenant' as const, tenantId: ACME.id, email: 'anna@acme.test' }
    const guess = () => passwordPace.run(address, async () => null, (found) => !found)
    for (let i = 0; i < 5; i++) await guess()
    const parked = Array.from({ length: 5 }, guess)
    const form = { email: 'anna@acme.test', oldPassword: PASSWORD, newPassword1: NEXT, newPassword2: NEXT }
    expect(await owner.send('POST', '/auth/change-password', form)).toMatchObject({ status: 200, body: { ok: true } })
    expect((await Promise.all(parked)).filter((answer) => answer.paced)).toHaveLength(1)
  })

  it('keeps the identity at a provider linked to the account when its sessions end', async () => {
    await serve('BEARER')
    const anna = await account('anna@acme.test')
    const key = { scope: 'tenant' as const, provider: 'acme-idp', issuer: 'https://idp.acme.test', subject: 'sub-1' }
    await identities.createLink(tenant, { ...key, subjectId: anna.externalId, emailAtLink: null } as never)

    const here = await device('anna@acme.test')
    expect((await here.send('POST', '/auth/invalidate-tokens')).body).toEqual({ ok: true })
    const { externalId } = await row(anna.id)
    expect(externalId).not.toBe(anna.externalId)
    expect((await identities.findLink(tenant, key as never))?.subjectId).toBe(externalId)
  })

  it('writes no cookie back to a browser that signs out while one of its tabs renews', async () => {
    const { manager, next } = interrupted('rotate')
    await serve('COOKIE', { sessions: manager })
    await account('anna@acme.test')
    const here = await device('anna@acme.test')
    const renewal = copyOf(here)

    next.act = async () => expect((await here.send('POST', '/auth/logout')).status).toBe(200)
    const late = await renewal()
    expect(late.statusCode).toBe(401)
    expect(late.cookies.filter((set: any) => set.value)).toEqual([])
    expect(await liveRows()).toBe(0)
  })

  it('leaves the new cookies to a browser that had a request under way when its password changed', async () => {
    await serve('COOKIE')
    const anna = await account('anna@acme.test')
    const here = await device('anna@acme.test')
    const before = { ...here.held.cookies }
    expect((await here.change()).status).toBe(200)

    const late = [
      await server.inject({ method: 'GET', url: '/me', cookies: before }),
      await server.inject({ method: 'POST', url: `/users/${anna.id}/block`, cookies: before, payload: {} }),
      await server.inject({ method: 'POST', url: '/auth/refresh-token', cookies: before, payload: {} })
    ]
    expect(late.map((res) => [res.statusCode, res.cookies])).toEqual([
      [200, []],
      [404, []],
      [401, []]
    ])
    expect(late[0].json()).toEqual({ id: null })
    expect(await here.identity()).toBe(anna.id)
    expect(await here.renew()).toBe(200)
  })

  for (const act of ['block', 'unregister'] as const) {
    it(`closes every session when a new password lands between the check of a request to ${act} and its write`, async () => {
      let landing: (() => Promise<unknown>) | null = null
      const land = async () => {
        const now = landing
        landing = null
        await now?.()
      }
      const across = {
        ...users,
        within: async (ctx: any, change: any) => (await land(), await users.within!(ctx, change)),
        keepingLastHolder: async (...args: any[]) => (await land(), await (users as any).keepingLastHolder(...args))
      }
      await serve('BEARER', { users: across })
      const anna = await account('anna@acme.test')
      const root = await account('root@acme.test', ['admin'])
      const [here, elsewhere, admin] = [await device('anna@acme.test'), await device('anna@acme.test'), await device('root@acme.test')]

      landing = async () => expect((await elsewhere.change()).status).toBe(200)
      const done = act === 'block' ? await admin.send('POST', `/users/${anna.id}/block`, { reason: 'x' }) : await here.send('POST', '/auth/unregister', {})
      expect([done.status, landing]).toEqual([200, null])
      expect((await row(anna.id)).blocked).toBe(true)
      const rows: any[] = await db.raw.db.select().from(table(db.raw, 'session'))
      expect(rows.filter((session) => !session.revokedAt).map((session) => session.subjectId)).toEqual([root.externalId])
      expect(await elsewhere.renew()).toBe(401)
    })
  }

  it('takes a cookie that names nobody for no cookie, on a public route and nowhere else', async () => {
    await serve('COOKIE')
    const anna = await account('anna@acme.test')
    const [here, there, guarded] = [await device('anna@acme.test'), await device('anna@acme.test'), await device('anna@acme.test')]
    await users.resetExternalId(tenant, anna.id)

    // Nobody answers to the old identifier; the cookie goes when its session has ended too.
    expect(await there.send('GET', '/me')).toEqual({ status: 200, body: { id: null } })
    expect(there.held.cookies.auth_token).toEqual(expect.any(String))
    await sessions.revokeAllOfSubject(tenant, anna.externalId, 'logout')
    expect(await there.send('GET', '/me')).toEqual({ status: 200, body: { id: null } })
    expect(there.held.cookies.auth_token).toBeUndefined()
    expect((await guarded.send('POST', `/users/${anna.id}/reset-password`, { password: NEXT })).status).toBe(404)

    // The new cookies are the last word of the answer, not the clearing of the old ones.
    expect((await here.send('POST', '/login', { email: 'anna@acme.test' })).status).toBe(200)
    expect(await here.identity()).toBe(anna.id)
    expect(await here.renew()).toBe(200)
  })

  describe('an access token whose session has ended (docs/AUTHORIZATION_V5.md §9.4)', () => {
    const guardedRoute = (id: string) => ['POST', `/users/${id}/block`, { reason: 'x' }] as const
    /** What the holder of a copy gets with the access token alone, out of the browser it was taken from. */
    const answerTo = async (held: { token?: string; cookies: Record<string, string> }, [method, url, payload]: readonly [any, string, any?]) => {
      const headers = held.token ? { authorization: `Bearer ${held.token}` } : {}
      const res = await server.inject({ method, url, headers, cookies: held.cookies, ...(payload ? { payload } : {}) })
      return { status: res.statusCode, body: JSON.parse(res.body || 'null'), cleared: res.cookies.map((c: any) => c.name).sort() }
    }

    for (const mode of ['BEARER', 'COOKIE'] as const) {
      it(`opens nothing after the logout, and the other devices stay in: ${mode}`, async () => {
        await serve(mode)
        const boss = await account('boss@acme.test', ['admin'])
        const anna = await account('anna@acme.test')
        const [here, there] = [await device('boss@acme.test'), await device('boss@acme.test')]
        const copy = structuredClone(here.held)
        expect((await answerTo(copy, guardedRoute(anna.id))).status).toBe(200)

        expect((await here.send('POST', '/auth/logout')).status).toBe(200)
        const refused = await answerTo(copy, guardedRoute(anna.id))
        expect(refused).toMatchObject({ status: 401, body: { code: 'SESSION_ENDED' } })
        expect(refused.cleared).toEqual(mode === 'COOKIE' ? ['auth_token', 'refresh_token'] : [])
        // A public route goes on as anonymous: a second logout and the next login are answered.
        expect(await answerTo(copy, ['GET', '/me'])).toMatchObject({ status: 200, body: { id: null } })
        expect((await answerTo(copy, ['POST', '/auth/logout'])).status).toBe(200)
        expect(await there.identity()).toBe(boss.id)
      })
    }

    it('opens nothing past the end of the session, and a request never moves its clocks', async () => {
      await serve('BEARER')
      const anna = await account('anna@acme.test')
      const here = await device('anna@acme.test')
      const session = () => table(db.raw, 'session')
      const [before] = await db.raw.db.select().from(session())
      expect(await here.identity()).toBe(anna.id)
      expect(await db.raw.db.select().from(session())).toEqual([before])
      await db.raw.db.update(session()).set({ absoluteExpiresAt: new Date(Date.now() - 1000) })
      expect(await here.identity()).toBeNull()
    })

    it('goes on by itself where no registry is kept', async () => {
      await serve('BEARER', { sessions: { isImplemented: () => false } })
      const anna = await account('anna@acme.test')
      const here = await device('anna@acme.test')
      expect(await here.identity()).toBe(anna.id)
    })
  })

  it('refuses a token in the header that names nobody, on a public route too', async () => {
    await serve('BEARER')
    const anna = await account('anna@acme.test')
    const here = await device('anna@acme.test')
    await users.resetExternalId(tenant, anna.id)
    expect((await here.send('GET', '/me')).status).toBe(404)
  })

  describe('the order of the statements', () => {
    /** The rows of `user` and `session` that a request writes or locks, in order. */
    async function written(act: () => Promise<unknown>): Promise<string[]> {
      const session = tenant.db.session
      const client = session.client
      const seen: string[] = []
      const listening = (target: any): any =>
        new Proxy(target, {
          get(of, name) {
            const value = Reflect.get(of, name)
            if (name === 'transaction') return (work: any) => value.call(of, (tx: any) => work(listening(tx)))
            if (name !== 'query' && name !== 'exec') return typeof value === 'function' ? value.bind(of) : value
            return (text: any, ...rest: any[]) => {
              const found =
                /^\s*update (?:"\w+"\.)?"(user|session)"/i.exec(String(text)) ??
                (/for update\s*$/i.test(String(text)) ? / from (?:"\w+"\.)?"(user|session)"/i.exec(String(text)) : null)
              if (found) seen.push(found[1])
              return value.call(of, text, ...rest)
            }
          }
        })
      session.client = listening(client)
      try {
        await act()
      } finally {
        session.client = client
      }
      return seen
    }

    const acts: Array<[string, (own: any, admin: any, id: string) => Promise<{ status: number }>]> = [
      ['a sign out everywhere', (own) => own.send('POST', '/auth/invalidate-tokens')],
      ['a change of password', (own) => own.change()],
      ['the closing of the account', (own) => own.send('POST', '/auth/unregister')],
      ['a block', (_own, admin, id) => admin.send('POST', `/users/${id}/block`, { reason: 'x' })],
      ['a reset by an administrator', (_own, admin, id) => admin.send('POST', `/users/${id}/reset-password`, { password: NEXT })]
    ]
    for (const [name, act] of acts) {
      it(`takes the row of the account before its sessions: ${name}`, async () => {
        await serve('BEARER')
        const anna = await account('anna@acme.test')
        await account('boss@acme.test', ['admin'])
        const [own, admin] = [await device('anna@acme.test'), await device('boss@acme.test')]
        const order = await written(async () => expect((await act(own, admin, anna.id)).status).toBe(200))
        expect(order).toEqual(expect.arrayContaining(['user', 'session']))
        expect(order.lastIndexOf('user')).toBeLessThan(order.indexOf('session'))
      })
    }
  })

  describe('the tokens that travel by mail', () => {
    const forgot = async (email: string) => {
      const res = await server.inject({ method: 'POST', url: '/auth/forgot-password', payload: { email } })
      return [res.statusCode, res.body]
    }
    const reset = async (code: string | null) =>
      (await server.inject({ method: 'POST', url: '/auth/reset-password', payload: { code, newPassword1: NEXT, newPassword2: NEXT } })).statusCode

    it('are never made for an address that only lowercases to the one of an account, a username beside it or not', async () => {
      await serve('BEARER')
      await account('mark@acme.test')
      // U+212A, the Kelvin sign: JavaScript lowercases it to an ASCII k.
      const email = 'mar\u212A@acme.test'
      for (const payload of [{ email }, { email, username: 'anyone' }]) {
        const res = await server.inject({ method: 'POST', url: '/auth/forgot-password', payload })
        expect(res.statusCode).toBe(400)
      }
      expect(resets.filter(Boolean)).toEqual([])
      await forgot('MARK@acme.test')
      expect(resets.filter(Boolean)).toHaveLength(1)
    })

    /** Every link of an account, as if it had been mailed `seconds` earlier. */
    const age = async (id: string, field: 'resetPasswordTokens' | 'confirmationTokens', seconds: number) => {
      const older = ((await row(id))[field] as string[]).map((entry) => {
        const [deadline, hash] = entry.split('.')
        return `${Number(deadline) - seconds}.${hash}`
      })
      await db.raw.db.update(accounts()).set({ [field]: older }).where(eq(column(accounts(), 'id'), id as never))
    }

    it('reset a password with one link a minute, whoever asks again', async () => {
      await serve('BEARER')
      const anna = await account('anna@acme.test')
      const answers = [await forgot('nobody@acme.test'), await forgot('anna@acme.test'), await forgot('anna@acme.test')]
      expect(answers).toEqual(Array(3).fill(answers[0]))
      expect(resets).toEqual([null, expect.any(String), null])

      await age(anna.id, 'resetPasswordTokens', 61)
      await forgot('anna@acme.test')
      expect(resets[3]).toEqual(expect.any(String))
      expect(await reset(resets[3])).toBe(200)
      // One use ends every link mailed for it.
      expect((await row(anna.id)).resetPasswordTokens).toEqual([])
      expect(await reset(resets[3])).toBe(403)

      // The space holds strangers off: whoever may mint a link for somebody else always gets one.
      const [first, second] = [await users.forgotPassword(tenant, 'anna@acme.test', 600), await users.forgotPassword(tenant, 'anna@acme.test', 600)]
      expect(second).toEqual(expect.any(String))
      expect(second).not.toBe(first)
    })

    it('stay good when a stranger keeps asking for others, five at the most', async () => {
      await serve('BEARER')
      const anna = await account('anna@acme.test')
      // The age of a link is read from its deadline: a life a minute longer makes those before a minute old.
      const ask = async (minute: number, spaced = true) => await users.forgotPassword(tenant, 'anna@acme.test', 3600 + minute * 61, { spaced })
      const own = await ask(0)
      const asked = []
      for (let minute = 1; minute <= 6; minute++) asked.push(Boolean(await ask(minute)))
      expect(asked).toEqual([true, true, true, true, false, false])
      const held = (await row(anna.id)).resetPasswordTokens
      expect(held).toHaveLength(5)

      expect(await reset(own)).toBe(200)

      // An administrator always gets one, in place of the oldest.
      for (let link = 0; link < 5; link++) await ask(link, false)
      const before = (await row(anna.id)).resetPasswordTokens
      expect(await ask(9, false)).toEqual(expect.any(String))
      expect((await row(anna.id)).resetPasswordTokens).toEqual([...before.slice(1), expect.any(String)])
    })

    it('leave room for others once their deadline has passed', async () => {
      const anna = await account('anna@acme.test')
      for (let link = 0; link < 5; link++) await users.forgotPassword(tenant, 'anna@acme.test', 3600)
      await age(anna.id, 'resetPasswordTokens', 61)
      expect(await users.forgotPassword(tenant, 'anna@acme.test', 3600, { spaced: true })).toBeNull()
      await age(anna.id, 'resetPasswordTokens', 3600)
      expect(await users.forgotPassword(tenant, 'anna@acme.test', 3600, { spaced: true })).toEqual(expect.any(String))
      expect((await row(anna.id)).resetPasswordTokens).toHaveLength(1)
    })

    it('are found through an index, whatever the number of accounts', async () => {
      const plan = await db.raw.db.transaction(async (tx: any) => {
        await tx.execute(sql`set local enable_seqscan = off`)
        return await tx.execute(sql`explain select 1 from ${accounts()} where ${column(accounts(), 'resetPasswordTokens')} @> array['1.x']::text[]`)
      })
      expect(JSON.stringify(plan.rows)).toContain('user_reset_tokens_idx')
    })

    it('end with the address they were sent to, and not when the same one is saved again', async () => {
      await serve('BEARER')
      const anna = await account('anna@acme.test')
      await users.forgotPassword(tenant, 'anna@acme.test', 600)
      const waits: any = await users.createUser(tenant, { email: 'waits@acme.test', password: PASSWORD })
      const [annaBefore, waitsBefore] = [await row(anna.id), await row(waits.id)]
      expect([annaBefore.resetPasswordTokens, waitsBefore.confirmationTokens]).toEqual([[expect.any(String)], [expect.any(String)]])

      await users.updateUserById(tenant, anna.id, { email: ' ANNA@acme.test ' } as any)
      await users.updateUserById(tenant, waits.id, { email: 'Waits@Acme.test' } as any)
      expect((await row(anna.id)).resetPasswordTokens).toEqual(annaBefore.resetPasswordTokens)
      expect((await row(waits.id)).confirmationTokens).toEqual(waitsBefore.confirmationTokens)

      await users.updateUserById(tenant, anna.id, { email: 'anna.new@acme.test' } as any)
      await users.updateUserById(tenant, waits.id, { email: 'waits.new@acme.test' } as any)
      expect(await row(anna.id)).toMatchObject({ resetPasswordTokens: [], confirmed: true })
      expect(await row(waits.id)).toMatchObject({ confirmationTokens: [], confirmed: false })
      expect(await users.renewConfirmationToken(tenant, 'waits.new@acme.test')).toBeTruthy()
    })

    it('are not minted for an address the account leaves while they are asked for', async () => {
      const anna = await account('anna@acme.test')
      const waits: any = await users.createUser(tenant, { email: 'waits@acme.test', password: PASSWORD })
      // The address changes between the search of the account and the lock on its row.
      const moving = {
        ...users,
        retrieveUserByEmail: async (ctx: any, email: string) => {
          const found: any = await users.retrieveUserByEmail(ctx, email)
          await users.updateUserById(tenant, found.id, { email: `new.${email}` } as any)
          return found
        }
      }
      expect(await moving.forgotPassword(tenant, 'anna@acme.test', 600)).toBeNull()
      expect(await moving.renewConfirmationToken(tenant, 'waits@acme.test', 7200)).toBeNull()
      expect((await row(anna.id)).resetPasswordTokens).toEqual([])
      expect((await row(waits.id)).confirmationTokens).toEqual([])
    })

    it('reset nothing after a new identifier, which leaves the confirmation of an address alone', async () => {
      await serve('BEARER')
      const anna = await account('anna@acme.test')
      const code = await users.forgotPassword(tenant, 'anna@acme.test', 600)
      const waits: any = await users.createUser(tenant, { email: 'waits@acme.test', password: PASSWORD })
      const { confirmationTokens } = await row(waits.id)
      for (const { id } of [anna, waits]) expect(await users.resetExternalId(tenant, id)).toEqual(expect.any(String))
      expect(await row(anna.id)).toMatchObject({ resetPasswordTokens: [] })
      expect(await reset(code as string)).toBe(403)
      expect(confirmationTokens).toHaveLength(1)
      expect((await row(waits.id)).confirmationTokens).toEqual(confirmationTokens)
    })

    it('never sit in the database as they were mailed', async () => {
      const pending: any = await users.createUser(tenant, { email: 'pending@acme.test', password: PASSWORD })
      const reset = await users.forgotPassword(tenant, 'pending@acme.test', 600)
      const stored = await row(pending.id)
      expect(pending.confirmationToken).toBeTruthy()
      // The deadline in clear beside the hash: it tells how old the token is.
      for (const kept of [stored.resetPasswordTokens, stored.confirmationTokens]) expect(kept).toEqual([expect.stringMatching(/^\d+\.[0-9a-f]{64}$/)])
      expect(JSON.stringify(stored)).not.toContain(pending.confirmationToken)
      expect(JSON.stringify(stored)).not.toContain(reset)
      // What the column holds opens nothing.
      expect(await users.retrieveUserByConfirmationToken(tenant, stored.confirmationTokens[0])).toBeNull()
      expect(await users.retrieveUserByResetPasswordToken(tenant, stored.resetPasswordTokens[0])).toBeNull()
    })

    it('are spent once, whichever of two requests arrives first', async () => {
      await serve('BEARER')
      const pending: any = await users.createUser(tenant, { email: 'pending@acme.test', password: PASSWORD })
      const post = async (url: string, payload: any) => (await server.inject({ method: 'POST', url, payload })).statusCode
      const confirm = () => post('/auth/confirm-email', { code: pending.confirmationToken })
      expect((await Promise.all([confirm(), confirm()])).sort()).toEqual([200, 403])

      const code = await users.forgotPassword(tenant, 'pending@acme.test', 600)
      const reset = (password: string) => post('/auth/reset-password', { code, newPassword1: password, newPassword2: password })
      expect((await Promise.all([reset(NEXT), reset('Other-pw-123456')])).sort()).toEqual([200, 403])
    })

    it('confirm an address for a day and no longer', async () => {
      await serve('BEARER')
      const late: any = await users.createUser(tenant, { email: 'late@acme.test', password: PASSWORD, confirmationTokenTtl: -1 })
      const res = await server.inject({ method: 'POST', url: '/auth/confirm-email', payload: { code: late.confirmationToken } })
      expect([res.statusCode, JSON.parse(res.body).message]).toEqual([403, 'Confirmation token expired'])
      expect((await row(late.id)).confirmed).toBe(false)

      const day = 24 * 60 * 60
      const pending: any = await users.createUser(tenant, { email: 'pending@acme.test', password: PASSWORD })
      const left = Number(String(pending.confirmationToken).split('.')[0]) - Date.now() / 1000
      expect(left > day - 60 && left <= day).toBe(true)
    })

    const resend = async (email: string) => {
      const res = await server.inject({ method: 'POST', url: '/auth/resend-confirmation', payload: { email } })
      return [res.statusCode, res.body]
    }
    const confirm = async (code: string) =>
      (await server.inject({ method: 'POST', url: '/auth/confirm-email', payload: { code } })).statusCode
    /** An account whose token was minted `seconds` ago: the deadline of the token is where its age is read. */
    const waiting = async (email: string, seconds: number): Promise<any> =>
      await users.createUser(tenant, { email, password: PASSWORD, confirmationTokenTtl: 24 * 60 * 60 - seconds })

    it('are asked again with one answer for every address, and only the account that waits gets one', async () => {
      await serve('BEARER')
      await account('confirmed@acme.test')
      const blocked = await waiting('blocked@acme.test', 120)
      await users.blockUserById(tenant, blocked.id, 'by the test')
      const removed = await waiting('removed@acme.test', 120)
      await users.deleteUser(tenant, removed.id)
      await waiting('waiting@acme.test', 120)

      const addresses = ['nobody', 'confirmed', 'blocked', 'removed', 'waiting'].map((name) => `${name}@acme.test`)
      const answers = []
      for (const email of addresses) answers.push(await resend(email))
      expect(answers).toEqual(addresses.map(() => [200, '{"ok":true}']))
      expect(mailed.map(Boolean)).toEqual([false, false, false, false, true])
    })

    it('are asked again beside the one before, and the first one used ends both', async () => {
      await serve('BEARER')
      const first = await waiting('waiting@acme.test', 120)
      await resend('Waiting@Acme.test')
      const [second] = mailed
      expect(second).toBeTruthy()
      const left = Number(String(second).split('.')[0]) - Date.now() / 1000
      expect(left > 24 * 60 * 60 - 60 && left <= 24 * 60 * 60).toBe(true)
      expect(JSON.stringify(await row(first.id))).not.toContain(second)

      expect((await row(first.id)).confirmationTokens).toHaveLength(2)
      expect(await confirm(first.confirmationToken)).toBe(200)
      expect(await row(first.id)).toMatchObject({ confirmed: true, confirmationTokens: [] })
      expect(await confirm(String(second))).toBe(403)
    })

    it('are minted once a minute for one account, one after the other or together', async () => {
      await serve('BEARER')
      const fresh = await waiting('fresh@acme.test', 0)
      await resend('fresh@acme.test')
      expect(mailed).toEqual([null])
      expect(await confirm(fresh.confirmationToken)).toBe(200)

      // Asked of the manager, where the three calls all read the row before the first one writes it.
      await waiting('waiting@acme.test', 120)
      const together = await Promise.all([1, 2, 3].map(() => users.renewConfirmationToken(tenant, 'waiting@acme.test')))
      const minted = together.filter(Boolean)
      expect(minted.length).toBe(1)
      await resend('waiting@acme.test')
      expect(mailed).toEqual([null, null])
      expect(await confirm(String(minted[0]))).toBe(200)
    })

    it('are minted for an account that has none left', async () => {
      await serve('BEARER')
      const bare = await waiting('waiting@acme.test', 0)
      await db.raw.db.update(accounts()).set({ confirmationTokens: [] }).where(eq(column(accounts(), 'id'), bare.id as never))
      await resend('waiting@acme.test')
      expect(await confirm(String(mailed[0]))).toBe(200)
    })

    it('are not asked for with something that is no address', async () => {
      await serve('BEARER')
      expect((await resend('waiting'))[0]).toBe(400)
    })
  })
})
