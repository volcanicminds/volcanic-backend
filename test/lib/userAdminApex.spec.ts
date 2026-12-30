/* eslint-disable @typescript-eslint/no-explicit-any */
//
// The admin apex, which is the whole authorization model of `/users`.
//
// Five rules protect it (docs/AUTHORIZATION_MODEL.md §6 and docs/AUTHORIZATION_V5.md §6), and each
// one exists because of a specific way an instance stops being administrable, or its owner's:
//
//   A. minting an admin needs an admin caller AND `allow_multiple_admin`
//   B. only an admin may act on an admin subject
//   C. the instance never drops to zero admins
//   D. the sovereign founder cannot be demoted, renamed, deleted or blocked
//   E. an impersonation leaves nothing that opens an account once it ends
//
// Exercising them matters more here than almost anywhere else: a broken authorization rule does
// not fail, it permits; the happy path is identical, and the only observable difference is that
// something forbidden went through.
//
import { expect } from 'expect'
import * as userController from '../../lib/api/users/controller/user.js'
import * as identitiesController from '../../lib/api/users/controller/identities.js'
import userRoutes from '../../lib/api/users/routes.js'
import { EMAIL_ALREADY_REGISTERED, LAST_ROLE_HOLDER } from '../../lib/config/constants.js'

const { create, update, remove, block, unblock, resetMfaByAdmin, resetPasswordByAdmin } = userController

;(global as any).log = {}

const FOUNDER: any = { id: 'u-founder', externalId: 'x-founder', email: 'root@acme.test', roles: ['admin'], isFounder: true }
const ADMIN: any = { id: 'u-admin', externalId: 'x-admin', email: 'admin@acme.test', roles: ['admin'], isFounder: false }
const EDITOR: any = { id: 'u-editor', externalId: 'x-editor', email: 'editor@acme.test', roles: ['editor'], isFounder: false }

function fakeReply() {
  const sent: any = { code: 200, body: null }
  const reply: any = {
    status(code: number) {
      sent.code = code
      return reply
    },
    send(body: any) {
      sent.body = body
      return reply
    },
    sent
  }
  return reply
}

/**
 * A request from `callerRoles`, acting on `target`.
 *
 * The manager is a double that records rather than persists: what these tests assert is
 * whether the call REACHED the manager, because "forbidden" and "permitted but no-op" look
 * the same from the response and are not the same thing at all.
 */
function request(opts: any = {}) {
  const calls: any[] = []
  const callerRoles: string[] = opts.callerRoles ?? ['admin']

  const req: any = {
    bodyData: () => opts.data ?? {},
    body: opts.data ?? {},
    params: { id: opts.targetId ?? 'u-editor', linkId: 'link-1' },
    parameters: () => ({ id: opts.targetId ?? opts.target?.id ?? 'u-editor' }),
    control: { kind: 'control' },
    routeOptions: { config: { tenantContext: false } },
    user: opts.caller ?? { id: 'u-caller', email: 'caller@acme.test', roles: callerRoles, isFounder: !!opts.callerIsFounder },
    hasRole: (r: any) => callerRoles.includes(r?.code),
    roles: () => callerRoles,
    log: { error: () => {} },
    server: {
      externalIdentityManager: { isImplemented: () => true },
      userManager: {
        isImplemented: () => true,
        retrieveUserById: async (_c: any, id: string) =>
          [FOUNDER, ADMIN, EDITOR].find((u) => u.id === id) ?? null,
        // As the data layer's: `adminCount` admins can sign in before the change, the count comes
        // after it, and a refusal undoes it.
        keepingLastHolder: async (ctx: any, id: string, role: string, change: any) => {
          const counted = [FOUNDER, ADMIN, EDITOR].some((u) => u.id === id && u.roles.includes(role))
          const result = await change(ctx)
          const [act, , data] = calls.at(-1) ?? []
          const lost = act === 'updateUserById' ? !!data.roles && !data.roles.includes(role) : act !== 'unblockUserById'
          if (counted && lost && (opts.adminCount ?? 5) <= 1) {
            calls.length = 0
            throw Object.assign(new Error('last holder'), { code: LAST_ROLE_HOLDER })
          }
          return result
        },
        createUser: async (_c: any, data: any) => {
          if (data.email === opts.taken) throw Object.assign(new Error('taken'), { code: EMAIL_ALREADY_REGISTERED })
          calls.push(['createUser', data])
          return { id: 'u-new', ...data }
        },
        userConfirmation: async (_c: any, user: any) => ({ ...user, confirmed: true }),
        updateUserById: async (_c: any, id: string, data: any) => {
          if (data.email && data.email === opts.taken) throw Object.assign(new Error('taken'), { code: EMAIL_ALREADY_REGISTERED })
          calls.push(['updateUserById', id, data])
          return { id, ...data }
        },
        deleteUser: async (_c: any, id: string) => {
          calls.push(['deleteUser', id])
          return { ok: true }
        },
        blockUserById: async (_c: any, id: string) => {
          calls.push(['blockUserById', id])
          return true
        },
        unblockUserById: async (_c: any, id: string) => {
          calls.push(['unblockUserById', id])
          return true
        },
        resetExternalId: async (_c: any, id: string) => {
          calls.push(['resetExternalId', id])
          return 'ext-new'
        },
        disableMfa: async (_c: any, id: string) => {
          calls.push(['disableMfa', id])
        },
        resetPassword: async (_c: any, user: any) => {
          calls.push(['resetPassword', user.id])
          return true
        }
      }
    }
  }

  return { req, calls, reply: fakeReply() }
}

const setConfig = (options: any = {}) => {
  ;(global as any).config = { options }
}

describe('users · the admin apex (T-9.5)', () => {
  let savedRoles: any

  // Saved and put back: mocha runs every spec in one process, so a catalogue this suite
  // installs is installed for everybody. Leaving it behind is how another suite starts
  // failing for a reason that is not in its own file.
  before(() => {
    savedRoles = (global as any).roles
    ;(global as any).roles = { public: { code: 'public' }, admin: { code: 'admin' }, editor: { code: 'editor' } }
  })

  after(() => {
    ;(global as any).roles = savedRoles
    ;(global as any).config = undefined
  })

  describe('rule A · minting an admin', () => {
    it('refuses a non-admin caller, whatever the capability that let them in', async () => {
      // The `users` capability manages users. It does not create peers of the apex, or it
      // would be a way to grant yourself everything by way of a second account.
      setConfig({ allow_multiple_admin: true })
      const { req, calls, reply } = request({ callerRoles: ['editor'], data: { email: 'x@acme.test', roles: ['admin'] } })

      await create(req, reply)
      expect(reply.sent.code).toBe(403)
      expect(calls.length).toBe(0)
    })

    it('refuses even an admin caller when the deployment declares a single apex', async () => {
      setConfig({ allow_multiple_admin: false })
      const { req, calls, reply } = request({ callerRoles: ['admin'], data: { email: 'x@acme.test', roles: ['admin'] } })

      await create(req, reply)
      expect(reply.sent.code).toBe(403)
      expect(calls.length).toBe(0)
    })

    it('allows it when both conditions hold, which is what makes the rule a rule', async () => {
      setConfig({ allow_multiple_admin: true })
      const { req, calls, reply } = request({ callerRoles: ['admin'], data: { email: 'x@acme.test', roles: ['admin'] } })

      await create(req, reply)
      expect(reply.sent.code).toBe(200)
      expect(calls[0][0]).toBe('createUser')
    })

    it('applies on update as well, or the same grant is one PUT away', async () => {
      setConfig({ allow_multiple_admin: false })
      const { req, calls, reply } = request({
        callerRoles: ['admin'],
        targetId: EDITOR.id,
        data: { roles: ['admin'] }
      })

      await update(req, reply)
      expect(reply.sent.code).toBe(403)
      expect(calls.length).toBe(0)
    })

    it('takes back the role an admin already holds, as a form that sends every field does', async () => {
      setConfig({ allow_multiple_admin: false })
      const data = { username: 'renamed', roles: ['admin'] }
      const { req, calls, reply } = request({ callerRoles: ['admin'], targetId: ADMIN.id, data })

      await update(req, reply)
      expect(reply.sent.code).toBe(200)
      expect(calls).toEqual([['updateUserById', ADMIN.id, data]])
    })
  })

  describe('rule B · only an admin acts on an admin', () => {
    it('refuses a capability holder modifying, deleting, blocking or unblocking an admin', async () => {
      setConfig({})
      for (const [name, fn] of [
        ['update', update],
        ['remove', remove],
        ['block', block],
        ['unblock', unblock]
      ] as const) {
        const { req, calls, reply } = request({ callerRoles: ['editor'], targetId: ADMIN.id, data: { email: 'new@acme.test' } })
        await fn(req as any, reply as any)
        expect([name, reply.sent.code]).toEqual([name, 403])
        expect([name, calls.length]).toEqual([name, 0])
      }
    })

    // Read from the route table, so a route that writes an account and forgets the rule fails here
    // without anybody adding it to a list.
    const writing = (userRoutes as any).routes.filter((r: any) => r.method !== 'GET' && r.path.startsWith('/:id'))
    const handlerOf = (route: any) => {
      const [file, name] = route.handler.split('.')
      return ({ user: userController, identities: identitiesController } as any)[file][name]
    }

    it('holds on every route that writes an account', async () => {
      setConfig({ allow_multiple_admin: true, allow_admin_change_password_users: true })
      expect(writing.length).toBeGreaterThanOrEqual(9)
      for (const route of writing) {
        const data = { password: 'Str0ng-passw0rd!', provider: 'corp', issuer: 'https://idp.test', subject: 's-1' }
        const { req, calls, reply } = request({ callerRoles: ['editor'], targetId: ADMIN.id, data })
        await handlerOf(route)(req, reply)
        expect([route.handler, reply.sent.code, calls]).toEqual([route.handler, 403, []])
      }
    })

    it('keeps the credentials of the founder to the founder, on every route that writes one', async () => {
      setConfig({ allow_multiple_admin: true, allow_admin_change_password_users: true })
      const credentials = writing.filter((r: any) => /\/(mfa|password|identities)/.test(r.path))
      expect(credentials.length).toBeGreaterThanOrEqual(4)
      for (const route of credentials) {
        const data = { password: 'Str0ng-passw0rd!', provider: 'corp', issuer: 'https://idp.test', subject: 's-1' }
        const { req, calls, reply } = request({ callerRoles: ['admin'], targetId: FOUNDER.id, data })
        await handlerOf(route)(req, reply)
        expect([route.handler, reply.sent.code, calls]).toEqual([route.handler, 403, []])
      }
    })
  })

  describe('what a user is created and updated with', () => {
    it('asks for an address, and refuses a password that fails the rule', async () => {
      setConfig({})
      for (const data of [
        {},
        { password: 'Str0ng-passw0rd!' },
        { email: 'not an address', password: 'Str0ng-passw0rd!' },
        { email: 'x@acme.test', password: 'weak' },
        { email: 'x@acme.test', password: '' },
        { email: 'x@acme.test', password: null },
        { email: 'x@acme.test', password: `Aa1!${'x'.repeat(69)}` }
      ]) {
        const { req, calls, reply } = request({ data })
        await create(req, reply)
        expect([data, reply.sent.code, calls]).toEqual([data, 400, []])
      }
    })

    it('leaves a missing password to the manager, never the text of a missing one', async () => {
      setConfig({})
      const { req, calls, reply } = request({ data: { email: 'x@acme.test' } })
      await create(req, reply)
      expect(reply.sent.code).toBe(200)
      expect(calls[0][1].password).toBeUndefined()
    })

    it('answers 409 EMAIL_ALREADY_REGISTERED for a taken address, on a create and on an update', async () => {
      setConfig({})
      const taken = 'taken@acme.test'
      for (const fn of [create, update]) {
        const { req, reply } = request({ data: { email: taken }, targetId: EDITOR.id, taken })
        await fn(req, reply)
        expect([reply.sent.code, reply.sent.body.code]).toEqual([409, 'EMAIL_ALREADY_REGISTERED'])
      }
    })

    it('never writes the block through the update, on any account', async () => {
      setConfig({})
      const data = { username: 'ed', blocked: true, blockedReason: 'x', blockedAt: new Date().toISOString() }
      for (const targetId of [FOUNDER.id, EDITOR.id]) {
        const { req, calls, reply } = request({ data, targetId })
        await update(req, reply)
        expect(calls).toEqual([['updateUserById', targetId, { username: 'ed' }]])
      }
    })

    // The fields are named by the controller: a project may replace the body schema with an open one.
    it('writes the fields of the route and no other column, whatever the body carries', async () => {
      setConfig({})
      const closed = {
        id: 'u-other',
        externalId: 'mine',
        isFounder: true,
        approved: true,
        confirmedAt: '2020-01-01T00:00:00Z',
        resetPasswordToken: 'chosen',
        resetPasswordTokenAt: '2099-01-01T00:00:00Z',
        confirmationToken: 'chosen',
        blocked: false,
        blockedReason: 'x',
        mfaEnabled: false,
        mfaSecret: 'chosen',
        usernameOptional: true,
        passwordChangedAt: '2099-01-01T00:00:00Z'
      }
      const created = request({ data: { ...closed, email: 'x@acme.test', username: 'x', version: 3 } })
      await create(created.req, created.reply)
      expect(created.calls).toEqual([['createUser', { email: 'x@acme.test', username: 'x', confirmationTokenTtl: expect.any(Number) }]])

      const updated = request({ data: { ...closed, username: 'x', password: 'Str0ng-passw0rd!' } })
      await update(updated.req, updated.reply)
      expect(updated.calls).toEqual([['updateUserById', EDITOR.id, { username: 'x' }]])

      const mine = request({ data: { ...closed, username: 'x', email: 'y@acme.test', roles: ['admin'], version: 3 } })
      await userController.updateCurrentUser(mine.req, mine.reply)
      expect(mine.calls).toEqual([['updateUserById', 'u-caller', { username: 'x' }]])
    })

    it('takes another spelling of the founder address as the same address', async () => {
      setConfig({})
      const { req, reply } = request({ data: { email: ` ${FOUNDER.email.toUpperCase()} ` }, targetId: FOUNDER.id })
      await update(req, reply)
      expect(reply.sent.code).toBe(200)
    })
  })

  it('answers 404 for an account that does not exist, and writes nothing', async () => {
    setConfig({ allow_admin_change_password_users: true })
    for (const act of ['findOne', 'update', 'remove', 'block', 'unblock', 'approve', 'resetMfaByAdmin', 'resetPasswordByAdmin'] as const) {
      const { req, reply, calls } = request({ targetId: 'u-nobody', data: { username: 'x', reason: 'x', password: 'Str0ng-passw0rd!' } })
      req.server.accessLogManager = { isImplemented: () => true, record: async (...args: any[]) => calls.push(args) }
      await userController[act](req, reply)
      expect([act, reply.sent.code, reply.sent.body?.code]).toEqual([act, 404, 'NOT_FOUND'])
      expect(calls).toEqual([])
    }
  })

  describe('rule C · never zero admins', () => {
    it('refuses to demote, delete or block the last one', async () => {
      setConfig({ allow_multiple_admin: true })

      const demote = request({ callerRoles: ['admin'], targetId: ADMIN.id, data: { roles: ['editor'] }, adminCount: 1 })
      await update(demote.req, demote.reply)
      expect(demote.reply.sent).toMatchObject({ code: 409, body: { code: 'LAST_ADMIN' } })
      expect(demote.calls.length).toBe(0)

      const deleted = request({ callerRoles: ['admin'], targetId: ADMIN.id, adminCount: 1 })
      await remove(deleted.req, deleted.reply)
      expect(deleted.reply.sent).toMatchObject({ code: 409, body: { code: 'LAST_ADMIN' } })
      expect(deleted.calls.length).toBe(0)

      // Blocking counts too: an instance whose only admin is blocked is locked out exactly as
      // thoroughly as one whose only admin was deleted.
      const blocked = request({ callerRoles: ['admin'], targetId: ADMIN.id, adminCount: 1 })
      await block(blocked.req, blocked.reply)
      expect(blocked.reply.sent).toMatchObject({ code: 409, body: { code: 'LAST_ADMIN' } })
      expect(blocked.calls.length).toBe(0)
    })

    it('allows the same operations while another admin remains', async () => {
      setConfig({ allow_multiple_admin: true })
      const { req, calls, reply } = request({ callerRoles: ['admin'], targetId: ADMIN.id, adminCount: 2 })

      await remove(req, reply)
      expect(reply.sent.code).toBe(200)
      expect(calls[0]).toEqual(['deleteUser', ADMIN.id])
    })

    it('rotates the identifier of the user it blocks, and says the block and the unblock happened', async () => {
      const blocked = request({ callerRoles: ['admin'], targetId: EDITOR.id })
      expect(await block(blocked.req, blocked.reply)).toEqual({ ok: true })
      expect(blocked.calls).toEqual([
        ['blockUserById', EDITOR.id],
        ['resetExternalId', EDITOR.id]
      ])

      const unblocked = request({ callerRoles: ['admin'], targetId: EDITOR.id })
      expect(await unblock(unblocked.req, unblocked.reply)).toEqual({ ok: true })
      expect(unblocked.calls).toEqual([['unblockUserById', EDITOR.id]])
    })
  })

  describe('rule D · the sovereign founder', () => {
    it('cannot be demoted, renamed, deleted or blocked, even by an admin', async () => {
      setConfig({ allow_multiple_admin: true })

      const demote = request({ callerRoles: ['admin'], targetId: FOUNDER.id, data: { roles: ['editor'] }, adminCount: 9 })
      await update(demote.req, demote.reply)
      expect(demote.reply.sent.body.message).toMatch(/sovereign/)

      const rename = request({ callerRoles: ['admin'], targetId: FOUNDER.id, data: { email: 'someone-else@acme.test' } })
      await update(rename.req, rename.reply)
      expect(rename.reply.sent.body.message).toMatch(/sovereign/)

      const deleted = request({ callerRoles: ['admin'], targetId: FOUNDER.id, adminCount: 9 })
      await remove(deleted.req, deleted.reply)
      expect(deleted.reply.sent.body.message).toMatch(/sovereign/)

      const blocked = request({ callerRoles: ['admin'], targetId: FOUNDER.id, adminCount: 9 })
      await block(blocked.req, blocked.reply)
      expect(blocked.reply.sent.body.message).toMatch(/sovereign/)
    })

    it('can still be updated in ways that do not touch what makes it sovereign', async () => {
      // The rule is about the apex, not about the row: a founder who cannot have a phone
      // number is a rule that will be worked around.
      setConfig({ allow_multiple_admin: true })
      const { req, calls, reply } = request({
        callerRoles: ['admin'],
        targetId: FOUNDER.id,
        data: { roles: ['admin'], firstName: 'Root' },
        adminCount: 9
      })

      await update(req, reply)
      expect(reply.sent.code).toBe(200)
      expect(calls[0][0]).toBe('updateUserById')
    })

    it('has its MFA and password reset refused to everyone but itself', async () => {
      // An admin who could reset the founder's second factor could take the founder's
      // account, which is the one account the model says nobody takes.
      setConfig({ allow_admin_change_password_users: true })

      const mfa = request({ callerRoles: ['admin'], targetId: FOUNDER.id })
      await resetMfaByAdmin(mfa.req, mfa.reply)
      expect(mfa.reply.sent.code).toBe(403)
      expect(mfa.calls.length).toBe(0)

      const password = request({ callerRoles: ['admin'], targetId: FOUNDER.id, data: { password: 'Str0ng-passw0rd!' } })
      await resetPasswordByAdmin(password.req, password.reply)
      expect(password.reply.sent.code).toBe(403)
      expect(password.calls.length).toBe(0)

      // And the founder itself can, or an enrolled founder who loses their phone has no way back.
      const self = request({
        callerRoles: ['admin'],
        callerIsFounder: true,
        caller: { ...FOUNDER },
        targetId: FOUNDER.id
      })
      await resetMfaByAdmin(self.req, self.reply)
      expect(self.calls[0]).toEqual(['disableMfa', FOUNDER.id])
    })
  })

  // docs/AUTHORIZATION_V5.md §6. Whoever impersonates must be left with nothing once it ends.
  describe('rule E · an impersonation leaves no way back in', () => {
    const impersonation = { id: 'imp-1' }

    it('is never the founder itself, on every route that writes its credentials', async () => {
      setConfig({ allow_multiple_admin: true, allow_admin_change_password_users: true })
      const credentials = (userRoutes as any).routes.filter((r: any) => r.method !== 'GET' && /\/(mfa|password|identities)/.test(r.path))
      expect(credentials.length).toBeGreaterThanOrEqual(4)
      for (const route of credentials) {
        const [file, name] = route.handler.split('.')
        const handler = ({ user: userController, identities: identitiesController } as any)[file][name]
        const data = { password: 'Str0ng-passw0rd!', provider: 'corp', issuer: 'https://idp.test', subject: 's-1' }
        const { req, calls, reply } = request({ caller: { ...FOUNDER }, targetId: FOUNDER.id, data })
        await handler(Object.assign(req, { impersonation }), reply)
        expect([route.handler, reply.sent.code, calls]).toEqual([route.handler, 403, []])
      }
    })

    it('gives nobody a credential: the routes that do ask for a fresh login, which it never has', () => {
      const giving = (userRoutes as any).routes.filter((r: any) => r.method === 'POST' && /\/(mfa|password|identities)/.test(r.path))
      expect(giving.map((r: any) => [r.path, r.freshAuth])).toEqual([
        ['/:id/mfa/reset', true],
        ['/:id/password/reset', true],
        ['/:id/identities', true]
      ])
    })

    it('moves no address and grants no admin role (NOT_WHILE_IMPERSONATING)', async () => {
      setConfig({ allow_multiple_admin: true })
      for (const [act, targetId, data] of [
        [update, EDITOR.id, { email: 'mine@acme.test' }],
        [update, ADMIN.id, { email: 'mine@acme.test' }],
        [update, EDITOR.id, { roles: ['editor', 'admin'] }],
        [create, undefined, { email: 'new@acme.test', roles: ['admin'] }]
      ] as const) {
        const { req, calls, reply } = request({ targetId, data })
        await act(Object.assign(req, { impersonation }), reply)
        expect([data, reply.sent.code, reply.sent.body.code, calls]).toEqual([data, 403, 'NOT_WHILE_IMPERSONATING', []])
      }

      // The rest is the user's own work, which is what an impersonation is for.
      const { req, calls, reply } = request({ targetId: EDITOR.id, data: { username: 'ed', email: ` ${EDITOR.email.toUpperCase()}` } })
      await update(Object.assign(req, { impersonation }), reply)
      expect([reply.sent.code, calls.length]).toEqual([200, 1])
    })
  })

  describe('the administrative resets are opt-in and admin-only', () => {
    it('answers 404 for a password reset the deployment has not enabled', async () => {
      // 404 and not 403: a feature that is off does not exist, and saying "forbidden" would
      // confirm the route to someone probing for it.
      setConfig({})
      const { req, calls, reply } = request({ callerRoles: ['admin'], targetId: EDITOR.id, data: { password: 'x' } })

      await resetPasswordByAdmin(req, reply)
      expect(reply.sent.code).toBe(404)
      expect(calls.length).toBe(0)
    })

    it('holds the password an administrator sets to the same rule as every other', async () => {
      setConfig({ allow_admin_change_password_users: true })
      for (const password of ['weak', 'alllowercase1!', `Aa1!${'x'.repeat(69)}`]) {
        const { req, calls, reply } = request({ callerRoles: ['admin'], targetId: EDITOR.id, data: { password } })
        await resetPasswordByAdmin(req, reply)
        expect([password, reply.sent.code, calls]).toEqual([password, 400, []])
      }
      const { req, calls, reply } = request({ callerRoles: ['admin'], targetId: EDITOR.id, data: { password: 'Str0ng-passw0rd!' } })
      await resetPasswordByAdmin(req, reply)
      expect([reply.sent.code, calls]).toEqual([
        200,
        [
          ['resetExternalId', EDITOR.id],
          ['resetPassword', EDITOR.id]
        ]
      ])
    })

    it('refuses a non-admin caller even when the feature is on', async () => {
      setConfig({ allow_admin_change_password_users: true })
      const { req, calls, reply } = request({
        callerRoles: ['editor'],
        targetId: EDITOR.id,
        data: { password: 'Str0ng-passw0rd!' }
      })

      await resetPasswordByAdmin(req, reply)
      expect(reply.sent.code).toBe(403)
      expect(calls.length).toBe(0)
    })
  })
})
