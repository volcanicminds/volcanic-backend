/* eslint-disable @typescript-eslint/no-explicit-any */
//
// What ends the sessions of an account ends its logins in progress too. The framework's own routes
// run behind the real authentication hook, with the real managers and flow store on PGlite: a login
// waits for its second factor, the account changes, and the right code for that login opens nothing.
//
import { expect } from 'expect'
import { eq, or } from 'drizzle-orm'
import fastify from 'fastify'
import jwtValidator from '@fastify/jwt'
import cookie from '@fastify/cookie'
import authHook from '../../lib/hooks/onRequest.js'
import * as auth from '../../lib/api/auth/controller/auth.js'
import * as tenantFlow from '../../lib/api/auth/controller/flow.js'
import * as systemFlow from '../../lib/api/system/controller/systemFlow.js'
import * as operatorsApi from '../../lib/api/system/controller/systemUser.js'
import * as usersApi from '../../lib/api/users/controller/user.js'
import { buildAuthenticatorRegistry } from '../../lib/auth/registry.js'
import { createAuthFlowManager } from '../../lib/database/managers/authFlow.js'
import { createGovernanceLogManager } from '../../lib/database/managers/governanceLog.js'
import { createSessionManager } from '../../lib/database/managers/session.js'
import { createSystemUserManager } from '../../lib/database/managers/systemUser.js'
import { createUserManager } from '../../lib/database/managers/user.js'
import { column, table } from '../../lib/database/managers/runtime.js'
import { loadAuthMode } from '../../lib/util/credential.js'
import { migratedPglite, type Migrated } from './fixtures/migrated.js'

process.env.MFA_DB_SECRET = process.env.MFA_DB_SECRET || 'unit-test-secret-please-change-32xyz'
const bag = global as any
bag.log = {}

const ACME = { id: 'id-acme', slug: 'acme', status: 'active' }
const PASSWORD = 'Acme-pw-123456'
const NEXT = 'Next-pw-123456'
const FACTOR = 'FACTOR'
const PLANE = { identify: ['password'], flows: [{ roles: ['*'], stages: [{ anyOf: ['totp'], optional: true }] }] }
const LIMITS = { flowTtl: 600, otpTtl: 300, otpMaxAttempts: 5, otpMaxSends: 3 }

describe('auth · a login in progress ends with the sessions of the account', function () {
  this.timeout(60000)
  const users = createUserManager()
  const operators = createSystemUserManager()
  const store = createAuthFlowManager()
  let db: Migrated
  let server: any
  let saved: any
  let seq = 0

  before(async () => {
    saved = { roles: bag.roles, config: bag.config, authFlows: bag.authFlows, mode: process.env.AUTH_MODE }
    process.env.AUTH_MODE = 'BEARER'
    loadAuthMode()
    bag.roles = { public: { code: 'public' }, admin: { code: 'admin' } }
    bag.config = { options: { allow_admin_change_password_users: true, tenants: { strategy: 'schema', engine: 'postgres' } } }
    bag.authFlows = { tenant: PLANE, control: PLANE, limits: LIMITS }
    db = await migratedPglite()

    server = fastify()
    await server.register(cookie, { secret: 'flow-ends-cookie-secret-32-characters' })
    await server.register(jwtValidator, { secret: 'flow-ends-jwt-secret-32-characters-x', sign: { expiresIn: '1h' } })
    const off = { isImplemented: () => false }
    for (const [name, manager] of Object.entries({
      userManager: users,
      systemUserManager: operators,
      sessionManager: createSessionManager(),
      authFlowManager: store,
      governanceLogManager: createGovernanceLogManager(),
      mfaManager: { isImplemented: () => true, verify: (code: string, secret: string) => (code === `${secret}-ok` ? 0 : null), generateSetup: async () => ({}) },
      authRegistry: buildAuthenticatorRegistry(),
      tokenManager: off,
      challengeDeliveryManager: off,
      externalIdentityManager: off,
      identityProviderManager: off,
      settingManager: off
    })) {
      server.decorate(name, manager)
    }
    server.addHook('onRequest', async (req: any) => {
      req.control = db.control
      if (req.routeOptions?.config?.tenantContext !== false) {
        req.tenant = db.tenant
        req.tenantInfo = ACME
      }
    })
    server.addHook('onRequest', authHook)

    const post = (url: string, handler: any, role = 'public', tenantContext = true) =>
      server.post(url, { config: { tenantContext, requiredRoles: [{ code: role }] } }, handler)
    post('/auth/flow/start', tenantFlow.start)
    post('/auth/flow/step-up', tenantFlow.stepUp)
    post('/auth/flow/step', tenantFlow.step)
    post('/auth/reset-password', auth.resetPassword)
    post('/auth/change-password', auth.changePassword)
    post('/auth/invalidate-tokens', auth.invalidateTokens)
    post('/auth/unregister', auth.unregister)
    post('/users/:id/password/reset', usersApi.resetPasswordByAdmin, 'admin')
    post('/users/:id/block', usersApi.block, 'admin')
    post('/users/:id/unblock', usersApi.unblock, 'admin')
    post('/system/auth/flow/start', systemFlow.start, 'public', false)
    post('/system/auth/flow/step', systemFlow.step, 'public', false)
    post('/system/users/:id/block', operatorsApi.block, 'public', false)
    post('/system/users/:id/unblock', operatorsApi.unblock, 'public', false)
    await server.ready()
  })
  afterEach(() => {
    delete bag.config.options.reset_external_id_on_login
  })
  after(async () => {
    bag.roles = saved.roles
    bag.config = saved.config
    bag.authFlows = saved.authFlows
    if (saved.mode === undefined) delete process.env.AUTH_MODE
    else process.env.AUTH_MODE = saved.mode
    loadAuthMode()
    await server?.close()
    await db?.close()
  })

  const post = async (url: string, payload: any = {}, token?: string) => {
    const res = await server.inject({ method: 'POST', url, payload, headers: token ? { authorization: `Bearer ${token}` } : {} })
    return { status: res.statusCode, body: JSON.parse(res.body || 'null') }
  }
  /** Somebody with the first factor and the second. */
  async function person(roles: string[] = [], factor = true) {
    const email = `p${++seq}@acme.test`
    const user: any = await users.createUser(db.tenant, { email, password: PASSWORD, confirmed: true, roles })
    if (factor) {
      await users.saveMfaSecret(db.tenant, user.id, FACTOR)
      await users.enableMfa(db.tenant, user.id)
    }
    return { id: user.id as string, email }
  }
  const start = async (email: string, prefix = '') => await post(`${prefix}/auth/flow/start`, { method: 'password', email, password: PASSWORD })
  /** The right code for a flow. Time does not pass here, and the replay guard takes a step of the clock once. */
  const finish = async (flow: string, prefix = '') => {
    for (const [handle, name] of [[db.raw, 'user'], [db.control, 'systemUser']] as any[]) {
      await handle.db.update(table(handle, name)).set({ mfaLastUsedCounter: null })
    }
    return await post(`${prefix}/auth/flow/step`, { method: 'totp', flow, code: `${FACTOR}-ok` })
  }
  const signIn = async (email: string, prefix = '') => {
    const { status, body } = await finish((await start(email, prefix)).body.flow, prefix)
    expect(status).toBe(200)
    return body.token as string
  }
  const UNKNOWN = { status: 401, body: expect.objectContaining({ code: 'FLOW_REQUIRED' }) }

  const acts: Array<[string, (who: { id: string; email: string }, tokens: { own: string; admin: string }) => Promise<{ status: number }>]> = [
    [
      'a password reset by mail',
      async ({ email }) => {
        const code = await users.forgotPassword(db.tenant, email, 600)
        return await post('/auth/reset-password', { code, newPassword1: NEXT, newPassword2: NEXT })
      }
    ],
    ['a password reset by an administrator', ({ id }, { admin }) => post(`/users/${id}/password/reset`, { password: NEXT }, admin)],
    [
      'a change of password',
      ({ email }, { own }) => post('/auth/change-password', { email, oldPassword: PASSWORD, newPassword1: NEXT, newPassword2: NEXT }, own)
    ],
    ['a sign out everywhere', (_who, { own }) => post('/auth/invalidate-tokens', {}, own)],
    [
      'the closing of the account, taken back by an administrator',
      async ({ id }, { own, admin }) => {
        expect((await post('/auth/unregister', {}, own)).status).toBe(200)
        return await post(`/users/${id}/unblock`, {}, admin)
      }
    ],
    [
      'a block, taken back',
      async ({ id }, { admin }) => {
        expect((await post(`/users/${id}/block`, { reason: 'x' }, admin)).status).toBe(200)
        return await post(`/users/${id}/unblock`, {}, admin)
      }
    ]
  ]

  for (const [name, act] of acts) {
    it(`ends it after ${name}`, async () => {
      const anna = await person()
      const admin = await signIn((await person(['admin'])).email)
      const own = await signIn(anna.email)
      const waiting = await start(anna.email)
      expect(waiting.status).toBe(202)

      expect((await act(anna, { own, admin })).status).toBe(200)
      expect(await finish(waiting.body.flow)).toEqual(UNKNOWN)
    })
  }

  it('ends the login of a platform operator with a block, even one taken back', async () => {
    const operator = async () => {
      const email = `op${++seq}@system.test`
      const row: any = await operators.createSystemUser(db.control, { email, password: PASSWORD, roles: ['system:superuser'] })
      await operators.saveMfaSecret(db.control, row.id, FACTOR)
      await operators.enableMfa(db.control, row.id)
      return { id: row.id as string, email }
    }
    const [ops, other] = [await operator(), await operator()]
    const root = await signIn((await operator()).email, '/system')
    const [waiting, untouched] = [await start(ops.email, '/system'), await start(other.email, '/system')]
    expect([waiting.status, untouched.status]).toEqual([202, 202])

    expect((await post(`/system/users/${ops.id}/block`, { reason: 'x' }, root)).status).toBe(200)
    expect((await post(`/system/users/${ops.id}/unblock`, {}, root)).status).toBe(200)
    expect(await finish(waiting.body.flow, '/system')).toEqual(UNKNOWN)
    // Nobody else's login pays for it.
    expect((await finish(untouched.body.flow, '/system')).status).toBe(200)
  })

  it('retires a flow whichever way it names its subject, and none of the other plane', async () => {
    const anna = await person()
    const { externalId }: any = await users.retrieveUserById(db.tenant, anna.id)
    const flows = table(db.raw, 'authFlow')
    const open = async (flowId: string, over: Record<string, unknown>) =>
      await store.openFlow(db.tenant, { flowId, secret: `s-${flowId}`, scope: 'tenant', expiresAt: new Date(Date.now() + 60_000), ...over } as never)
    await open('proven', { subjectId: externalId })
    await open('asked-by-address', { candidateSubjectId: externalId })
    await open('step-up', { purpose: 'step-up', sessionSid: 'sid-1', expectedSubjectId: externalId })
    await open('of-the-platform', { subjectId: externalId, scope: 'control' })
    await open('of-another', { subjectId: 'x-other' })

    await users.resetExternalId(db.tenant, anna.id)
    const outcome = async (flowId: string) => (await store.findBySecret(db.tenant, flowId, `s-${flowId}`)).outcome
    expect(await Promise.all(['proven', 'asked-by-address', 'step-up'].map(outcome))).toEqual(['unknown', 'unknown', 'unknown'])
    expect(await Promise.all(['of-the-platform', 'of-another'].map(outcome))).toEqual(['current', 'current'])
    // No row is left on the identifier that is gone, but the one of the other plane.
    const left = await db.raw.db
      .select()
      .from(flows)
      .where(or(eq(column(flows, 'subjectId'), externalId as never), eq(column(flows, 'candidateSubjectId'), externalId as never)))
    expect(left.map((row: any) => row.flowId)).toEqual(['of-the-platform'])
  })

  it('goes on counting the sends and the wrong codes of the person after the renewal', async () => {
    const anna = await person()
    const before: any = await users.retrieveUserById(db.tenant, anna.id)
    const flows = table(db.raw, 'authFlow')
    const secret = 's-counted'
    const flow = { flowId: 'counted', secret, scope: 'tenant', flowName: '0', expiresAt: new Date(Date.now() + 60_000) }
    await store.openFlow(db.tenant, { ...flow, subjectId: before.externalId } as never)
    const perSubject = [{ max: 1, windowSeconds: 900 }]
    const send = { secret, code: '123456', method: 'email-otp', expiresAt: new Date(Date.now() + 60_000), limits: { perFlow: 3, perSubject } }
    expect((await store.recordChallenge(db.tenant, 'counted', send as never)).outcome).toBe('sent')
    expect((await store.recordAttempt(db.tenant, 'counted', { secret, maxAttempts: 5, perSubject } as never)).outcome).toBe('counted')

    await users.resetExternalId(db.tenant, anna.id)
    const after: any = await users.retrieveUserById(db.tenant, anna.id)
    const [row]: any[] = await db.raw.db.select().from(flows).where(eq(column(flows, 'flowId'), 'counted' as never))
    expect(row).toMatchObject({ subjectId: null, candidateSubjectId: after.externalId, challengeSends: 1, challengeAttempts: 1 })

    await store.openFlow(db.tenant, { ...flow, flowId: 'next', subjectId: after.externalId } as never)
    expect(await store.recordChallenge(db.tenant, 'next', send as never)).toMatchObject({ outcome: 'limit', scope: 'subject' })
    expect(await store.recordAttempt(db.tenant, 'next', { secret, maxAttempts: 5, perSubject } as never)).toMatchObject({
      outcome: 'exhausted',
      retryAt: expect.any(Date)
    })
  })

  /** How the sessions opened under an identifier stand: null for a live one, or why it ended. */
  const endsOf = async (handle: any, externalId: string) => {
    const rows: any[] = await handle.db.select().from(table(handle, 'session'))
    return rows.filter((session) => session.subjectId === externalId).map((session) => (session.revokedAt ? session.revokedReason : null))
  }

  it('ends every session of a blocked account for good, on both planes', async () => {
    const admin = await signIn((await person(['admin'])).email)
    const anna = await person()
    const before: any = await users.retrieveUserById(db.tenant, anna.id)
    const own = await signIn(anna.email)
    expect((await post(`/users/${anna.id}/block`, { reason: 'x' }, admin)).status).toBe(200)
    expect((await post(`/users/${anna.id}/unblock`, {}, admin)).status).toBe(200)
    expect((await post('/auth/invalidate-tokens', {}, own)).status).toBe(404)
    expect(await endsOf(db.tenant, before.externalId)).toEqual(['blocked'])

    const operator = async () => {
      const email = `op${++seq}@system.test`
      const row: any = await operators.createSystemUser(db.control, { email, password: PASSWORD, roles: ['system:superuser'] })
      await operators.saveMfaSecret(db.control, row.id, FACTOR)
      await operators.enableMfa(db.control, row.id)
      return { ...row, email, token: await signIn(email, '/system') }
    }
    const [root, ops] = [await operator(), await operator()]
    expect((await post(`/system/users/${ops.id}/block`, { reason: 'x' }, root.token)).status).toBe(200)
    expect((await post(`/system/users/${ops.id}/unblock`, {}, root.token)).status).toBe(200)
    expect((await post(`/system/users/${root.id}/unblock`, {}, ops.token)).status).toBe(404)
    expect(await endsOf(db.control, ops.externalId)).toEqual(['blocked'])
    expect(await endsOf(db.control, root.externalId)).toEqual([null])
  })

  /** Something that happens once, right after the store has answered one call. */
  const after1 = (method: 'completeFlow' | 'advance', act: (handle: any) => Promise<unknown>) => {
    const original: any = store[method]
    ;(store as any)[method] = async (...args: any[]) => {
      ;(store as any)[method] = original
      const answer = await original(...args)
      await act(args[0])
      return answer
    }
  }

  it('gives nothing to a login whose identifier was renewed under it, where a login renews it too', async () => {
    bag.config.options.reset_external_id_on_login = true
    const anna = await person()
    const { flow } = (await start(anna.email)).body
    let renewed: string | null = null
    after1('completeFlow', async (handle) => (renewed = await users.resetExternalId(handle, anna.id)))
    expect(await finish(flow)).toEqual(UNKNOWN)
    const row: any = await users.retrieveUserById(db.tenant, anna.id)
    expect(row.externalId).toBe(renewed)
    expect(await endsOf(db.tenant, row.externalId)).toEqual([])
  })

  it('reads the account again after the factor, and lets nobody in who was blocked meanwhile', async () => {
    const anna = await person()
    const before: any = await users.retrieveUserById(db.tenant, anna.id)
    const { flow } = (await start(anna.email)).body
    after1('advance', (handle) => users.blockUserById(handle, anna.id, 'x'))
    const refused = await finish(flow)
    expect([401, 403]).toContain(refused.status)
    expect(refused.body.token).toBeUndefined()
    expect(await endsOf(db.tenant, before.externalId)).toEqual([])
  })

  it('lets a login that renews the identifier finish, with one step and with two', async () => {
    bag.config.options.reset_external_id_on_login = true
    const oneStep = await person([], false)
    const one = await start(oneStep.email)
    expect(one).toMatchObject({ status: 200, body: { token: expect.any(String) } })
    expect((await post('/auth/invalidate-tokens', {}, one.body.token)).status).toBe(200)

    const twoSteps = await person()
    const renewed: any = await users.retrieveUserById(db.tenant, twoSteps.id)
    const token = await signIn(twoSteps.email)
    expect((await users.retrieveUserById(db.tenant, twoSteps.id) as any).externalId).not.toBe(renewed.externalId)
    expect((await post('/auth/invalidate-tokens', {}, token)).status).toBe(200)
  })
})
