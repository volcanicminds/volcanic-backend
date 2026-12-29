/* eslint-disable @typescript-eslint/no-explicit-any */
//
// Renewals that meet each other: several tabs with one credential, answers lost on the way, and the
// thief those must be told apart from. The routes of both planes run on the real session registry,
// on PGlite, because the outcome is decided by its conditional update.
//
import { expect } from 'expect'
import { eq } from 'drizzle-orm'
import fastify from 'fastify'
import jwtValidator from '@fastify/jwt'
import cookie from '@fastify/cookie'
import authHook from '../../lib/hooks/onRequest.js'
import { refreshToken } from '../../lib/api/auth/controller/auth.js'
import { renew as systemRenew } from '../../lib/api/system/controller/systemAuth.js'
import { createSessionManager } from '../../lib/database/managers/session.js'
import { createSystemUserManager } from '../../lib/database/managers/systemUser.js'
import { createUserManager } from '../../lib/database/managers/user.js'
import { column, table } from '../../lib/database/managers/runtime.js'
import { issueSession, loadAuthMode, SESSION_COOKIES } from '../../lib/util/credential.js'
import { CONTROL_ROUTING, parseRefreshCredential } from '../../lib/util/session.js'
import { migratedPglite, type Migrated } from './fixtures/migrated.js'

const bag = global as any
bag.log = {}

const ACME = { id: 'id-acme', slug: 'acme', status: 'active' }
const PASSWORD = 'Acme-pw-123456'
type Answer = { status: number; code: string | null; next: string | null; token: string | null; cookies: any[] }

describe('auth · renewals of one session that meet', function () {
  this.timeout(60000)
  const users = createUserManager()
  const operators = createSystemUserManager()
  const sessions = createSessionManager()
  let db: Migrated
  let saved: any
  let server: any
  let subject: Record<'tenant' | 'control', string>

  before(async () => {
    saved = { roles: bag.roles, config: bag.config, env: { AUTH_MODE: process.env.AUTH_MODE, JWT_SECRET: process.env.JWT_SECRET } }
    process.env.JWT_SECRET = 'renewal-jwt-secret-of-32-characters'
    bag.roles = { public: { code: 'public' }, admin: { code: 'admin' } }
    bag.config = { options: { tenants: { strategy: 'schema', engine: 'postgres' } } }
    db = await migratedPglite()
    const anna: any = await users.createUser(db.tenant, { email: 'anna@acme.test', password: PASSWORD, confirmed: true })
    const root: any = await operators.createSystemUser(db.control, { email: 'root@system.test', password: PASSWORD, roles: [] })
    subject = { tenant: anna.externalId, control: root.externalId }
  })
  after(async () => {
    bag.roles = saved.roles
    bag.config = saved.config
    for (const [name, value] of Object.entries(saved.env)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value as string
    }
    loadAuthMode()
    await db?.close()
  })
  afterEach(async () => {
    delete process.env.SESSION_GRACE_SECONDS
    await server?.close()
  })

  async function serve(mode: 'BEARER' | 'COOKIE') {
    process.env.AUTH_MODE = mode
    loadAuthMode()
    server = fastify()
    await server.register(cookie, { secret: 'renewal-cookie-secret-32-characters-x' })
    await server.register(jwtValidator, { secret: process.env.JWT_SECRET, sign: { expiresIn: '1h' } })
    server.decorate('userManager', users)
    server.decorate('systemUserManager', operators)
    server.decorate('sessionManager', sessions)
    server.decorate('tokenManager', { isImplemented: () => false })
    server.addHook('onRequest', async (req: any) => {
      req.control = db.control
      if (req.routeOptions?.config?.tenantContext !== false) {
        req.tenant = db.tenant
        req.tenantInfo = ACME
      }
    })
    server.addHook('onRequest', authHook)
    const open = (tenantContext: boolean) => ({ config: { tenantContext, requiredRoles: [{ code: 'public' }] } })
    server.post('/tenant/login', open(true), (_req: any, reply: any) =>
      issueSession(reply, 'tenant', { sub: subject.tenant, tid: ACME.id }, { ctx: db.tenant, manager: sessions, subjectId: subject.tenant, scope: 'tenant', routing: ACME.id })
    )
    server.post('/control/login', open(false), (_req: any, reply: any) =>
      issueSession(reply, 'control', { sub: subject.control, scp: 'control' }, { ctx: db.control, manager: sessions, subjectId: subject.control, scope: 'control', routing: CONTROL_ROUTING })
    )
    server.post('/tenant/renew', open(true), refreshToken)
    server.post('/control/renew', open(false), systemRenew)
    await server.ready()
  }

  for (const plane of ['tenant', 'control'] as const) {
    for (const mode of ['BEARER', 'COOKIE'] as const) {
      describe(`on the ${plane} plane, with AUTH_MODE=${mode}`, () => {
        const names = SESSION_COOKIES[plane]
        const rows = () => (plane === 'tenant' ? db.raw : (db.control as any))
        const secretIn = (res: any): string | null => {
          if (mode === 'BEARER') return JSON.parse(res.body)?.refreshToken ?? null
          const set = res.cookies.find((c: any) => c.name === names.refresh)
          return set?.value ? server.unsignCookie(set.value).value : null
        }
        const login = async () => secretIn(await server.inject({ method: 'POST', url: `/${plane}/login` })) as string
        const renew = async (held: string): Promise<Answer> => {
          const given = mode === 'BEARER' ? { payload: { refreshToken: held } } : { cookies: { [names.refresh]: server.signCookie(held) } }
          const res = await server.inject({ method: 'POST', url: `/${plane}/renew`, ...given })
          const body = JSON.parse(res.body)
          const token = mode === 'BEARER' ? body.token : (res.cookies.find((c: any) => c.name === names.access)?.value ?? null)
          return { status: res.statusCode, code: body?.code ?? null, next: res.statusCode === 200 ? secretIn(res) : null, token, cookies: res.cookies }
        }
        /** The window of the last rotation is over: the clock does not move here, so the row does. */
        const pastTheWindow = async (held: string) => {
          const session = table(rows(), 'session')
          await rows()
            .db.update(session)
            .set({ rotatedAt: new Date(Date.now() - 11_000) })
            .where(eq(column(session, 'sid'), parseRefreshCredential(held)!.sid as never))
        }
        const REUSED = { status: 401, code: 'SESSION_REUSE_DETECTED' }

        beforeEach(async () => await serve(mode))

        for (const tabs of [3, 4, 6]) {
          it(`hands ${tabs} tabs that renew at once the same credential, and the session goes on`, async () => {
            const first = await login()
            const answers = await Promise.all(Array.from({ length: tabs }, () => renew(first)))
            expect(answers.map((a) => a.status)).toEqual(Array(tabs).fill(200))
            expect(answers.every((a) => a.token)).toBe(true)
            const held = [...new Set(answers.map((a) => a.next))]
            expect(held).toEqual([expect.any(String)])
            expect(held[0]).not.toBe(first)

            await pastTheWindow(first)
            const later = await renew(held[0] as string)
            expect(later.status).toBe(200)
            expect([first, held[0]]).not.toContain(later.next)
          })
        }

        it('does the same for tabs a few milliseconds apart, some already on the new credential', async () => {
          const first = await login()
          const apart = await Promise.all(
            [0, 15, 30].map(async (ms) => {
              await new Promise((resolve) => setTimeout(resolve, ms))
              return await renew(first)
            })
          )
          const next = apart[0].next as string
          expect(apart.map((a) => [a.status, a.next])).toEqual(Array(3).fill([200, next]))
          const mixed = await Promise.all([first, next, first, next].map(renew))
          expect(mixed.map((a) => [a.status, a.next])).toEqual(Array(4).fill([200, next]))
        })

        it('serves a client whose last two answers were lost, and that session still renews after the window', async () => {
          const first = await login()
          await renew(first)
          await renew(first)
          const third = await renew(first)
          expect(third).toMatchObject({ status: 200, next: expect.any(String) })
          await pastTheWindow(first)
          expect((await renew(third.next as string)).status).toBe(200)
        })

        it('hands out nothing to a tab still inside the window when the session ends under its renewal', async () => {
          const first = await login()
          expect((await renew(first)).status).toBe(200)
          const [name, manager, find] = plane === 'tenant' ? ['userManager', users, 'retrieveUserByExternalId'] : ['systemUserManager', operators, 'retrieveSystemUserByExternalId']
          server[name as string] = {
            ...(manager as any),
            [find as string]: async (...args: any[]) => {
              const found = await (manager as any)[find as string](...args)
              await sessions.revokeSession(rows(), parseRefreshCredential(first)!.sid, 'logout')
              return found
            }
          }
          const late = await renew(first)
          expect(late).toMatchObject({ status: 401, next: null, cookies: [] })
          expect(late.token ?? null).toBeNull()
        })

        it('closes the session when a spent credential comes back after the window', async () => {
          const first = await login()
          const { next } = await renew(first)
          await pastTheWindow(first)
          expect(await renew(first)).toMatchObject(REUSED)
          expect(await renew(next as string)).toMatchObject({ status: 401, code: 'REFRESH_REQUIRED' })
        })

        it('closes nothing for a secret never minted for the session it names', async () => {
          const mine = await login()
          const [version, routing, sid, random, tag] = mine.split('.')
          const invented = Buffer.alloc(32, 7).toString('base64url')
          // Two renewals back, a secret has left no hash: only its tag says which session it was of.
          const elsewhere = await login()
          const { next } = await renew(elsewhere)
          await pastTheWindow(elsewhere)
          await renew(next as string)
          for (const secret of [[invented, tag], [random, invented], elsewhere.split('.').slice(3)]) {
            const forged = [version, routing, sid, ...secret].join('.')
            expect(await renew(forged)).toMatchObject({ status: 401, code: 'REFRESH_REQUIRED' })
          }
          expect((await renew(mine)).status).toBe(200)
        })

        const rowOf = async (held: string): Promise<any> => {
          const session = table(rows(), 'session')
          return (await rows().db.select().from(session).where(eq(column(session, 'sid'), parseRefreshCredential(held)!.sid as never)))[0]
        }

        it('renews no session of the other plane, wherever its row is', async () => {
          const held = await login()
          const session = table(rows(), 'session')
          const other = plane === 'tenant' ? 'control' : 'tenant'
          await rows().db.update(session).set({ scope: other }).where(eq(column(session, 'sid'), parseRefreshCredential(held)!.sid as never))
          expect(await renew(held)).toMatchObject({ status: 403, code: 'SCOPE_MISMATCH', next: null })
          expect((await rowOf(held)).generation).toBe(1)
        })

        it('answers a spent credential of a closed session like any other, and closes nothing more', async () => {
          const first = await login()
          await renew(first)
          await sessions.revokeSession(rows(), parseRefreshCredential(first)!.sid, 'by the test')
          expect(await renew(first)).toMatchObject({ status: 401, code: 'REFRESH_REQUIRED', next: null })
          await pastTheWindow(first)
          expect(await renew(first)).toMatchObject({ status: 401, code: 'REFRESH_REQUIRED', next: null })
          expect((await rowOf(first)).revokedReason).toBe('by the test')
        })

        it('leaves no live row to a subject that is gone', async () => {
          const known = subject[plane]
          try {
            subject[plane] = '01900000-0000-7000-8000-000000000000'
            const held = await login()
            const refused = await renew(held)
            expect([401, 403]).toContain(refused.status)
            expect(refused.token).toBeFalsy()
            expect((await rowOf(held)).revokedAt).toBeTruthy()
          } finally {
            subject[plane] = known
          }
        })

        it('shows a thief inside the window at the first renewal after it', async () => {
          const first = await login()
          const owner = (await renew(first)).next as string
          const thief = (await renew(first)).next as string
          // The same secret, never one of the thief's own.
          expect(thief).toBe(owner)
          await pastTheWindow(first)
          expect((await renew(thief)).status).toBe(200)
          await pastTheWindow(first)
          expect(await renew(owner)).toMatchObject(REUSED)
        })

        it('rotates at every renewal and forgives nothing with a window of zero', async () => {
          process.env.SESSION_GRACE_SECONDS = '0'
          const first = await login()
          const second = (await renew(first)).next as string
          const third = (await renew(second)).next as string
          expect(new Set([first, second, third]).size).toBe(3)
          expect(await renew(second)).toMatchObject(REUSED)
        })

        it('answers with the access token alone when the credential to keep was minted under another key', async () => {
          const first = await login()
          const { next } = await renew(first)
          process.env.JWT_SECRET = 'renewal-jwt-secret-of-another-process'
          try {
            expect(await renew(first)).toMatchObject({ status: 200, token: expect.any(String), next: null })
          } finally {
            process.env.JWT_SECRET = 'renewal-jwt-secret-of-32-characters'
          }
          // The other request's credential is untouched.
          expect((await renew(first)).next).toBe(next)
        })
      })
    }
  }
})
