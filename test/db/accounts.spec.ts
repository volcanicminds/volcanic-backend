/* eslint-disable @typescript-eslint/no-explicit-any */
//
// The rules of an account that only the real tables can prove: one address, one account, whatever
// its spelling; a container that never loses the last holder of its apex role; and the answers of
// the routes that change a credential, read against what the row says afterwards.
//
// On PGlite two transactions never overlap, since there is one connection. The race between two
// removals is a race on Postgres alone.
//
import { expect } from 'expect'
import { eq } from 'drizzle-orm'
import { changePassword, confirmEmail, register, resetPassword } from '../../lib/api/auth/controller/auth.js'
import { create, update, updateCurrentUser } from '../../lib/api/users/controller/user.js'
import { LAST_ROLE_HOLDER } from '../../lib/config/constants.js'
import { createSystemUserManager } from '../../lib/database/managers/systemUser.js'
import { createTokenManager } from '../../lib/database/managers/token.js'
import { createUserManager } from '../../lib/database/managers/user.js'
import { column, table } from '../../lib/database/managers/runtime.js'
import { DATABASE_URL, migratedPglite, migratedPostgres, type Migrated } from './fixtures/migrated.js'

const bag = global as any
bag.log = {}

const PASSWORD = 'Acme-pw-123456'
const NEXT = 'Next-pw-123456'
const codeOf = async (work: Promise<unknown>): Promise<string> =>
  await work.then(
    () => 'NO_ERROR',
    (err: any) => String(err?.code ?? err?.message)
  )

function behaviours(name: string, open: () => Promise<Migrated>) {
  describe(`database/managers · accounts on ${name}`, function () {
    this.timeout(60000)
    const users = createUserManager()
    const operators = createSystemUserManager()
    const tokens = createTokenManager()
    let db: Migrated
    let tenant: any
    let control: any
    let saved: any
    const accounts = () => table(db.raw, 'user')
    const identities = () => table(control, 'systemUser')

    before(async () => {
      saved = { roles: bag.roles, config: bag.config }
      bag.roles = { public: { code: 'public' }, admin: { code: 'admin' } }
      bag.config = { options: { allow_multiple_admin: true, tenants: { strategy: 'schema', engine: 'postgres' } } }
      db = await open()
      tenant = db.tenant
      control = db.control
    })
    after(async () => {
      bag.roles = saved.roles
      bag.config = saved.config
      await db?.close()
    })
    beforeEach(async () => {
      await db.raw.db.delete(accounts())
      await control.db.delete(identities())
    })

    /** Runs a handler with the real manager, as an administrator of the tenant. */
    async function call(handler: any, data: any, over: any = {}) {
      const sent: any = { code: 200 }
      const reply: any = {
        status: (code: number) => ((sent.code = code), reply),
        send: (body: any) => ((sent.body = body), reply),
        clearCookie: () => reply,
        setCookie: () => reply,
        raw: { closed: false, once: () => undefined }
      }
      const req: any = (reply.request = {
        bodyData: () => data,
        parameters: () => ({ id: over.id }),
        user: over.user,
        hasRole: () => true,
        tenant,
        control,
        routeOptions: { config: { tenantContext: true } },
        server: { userManager: users, onUserCreated: null }
      })
      const returned = await handler(req, reply)
      return { code: sent.code, body: sent.body ?? returned }
    }

    const admin = async (email: string, over: any = {}) => {
      const user: any = await users.createUser(tenant, { email, password: PASSWORD, roles: ['admin'] })
      await db.raw.db
        .update(accounts())
        .set({ confirmed: true, ...over } as never)
        .where(eq(column(accounts(), 'id'), user.id))
      return user.id as string
    }
    const reload = async (id: string): Promise<any> => await users.retrieveUserById(tenant, id)

    describe('one address, one account', () => {
      it('stores an edited address as it stores a new one, so the login finds it', async () => {
        const user: any = await users.createUser(tenant, { email: 'anna@acme.test', password: PASSWORD })
        const updated: any = await users.updateUserById(tenant, user.id, { email: ' Anna.Rossi@ACME.test ' })
        expect(updated.email).toBe('anna.rossi@acme.test')
        expect(await users.retrieveUserByPassword(tenant, 'ANNA.ROSSI@acme.test', PASSWORD)).toBeTruthy()
        expect(await codeOf(users.createUser(tenant, { email: 'Anna.Rossi@acme.test', password: PASSWORD }))).toBe('EMAIL_ALREADY_REGISTERED')
      })

      it('reports a collision by its code on both planes and both writes, and leaves the row as it is', async () => {
        await users.createUser(tenant, { email: 'anna@acme.test', password: PASSWORD })
        const bruno: any = await users.createUser(tenant, { email: 'bruno@acme.test', password: PASSWORD })
        expect(await codeOf(users.updateUserById(tenant, bruno.id, { email: 'ANNA@acme.test' }))).toBe('EMAIL_ALREADY_REGISTERED')
        expect((await reload(bruno.id)).email).toBe('bruno@acme.test')

        await operators.createSystemUser(control, { email: 'root@system.test', password: PASSWORD, roles: [] })
        const ops: any = await operators.createSystemUser(control, { email: 'ops@system.test', password: PASSWORD, roles: [] })
        expect(await codeOf(operators.createSystemUser(control, { email: 'Root@System.test', password: PASSWORD, roles: [] }))).toBe('EMAIL_ALREADY_REGISTERED')
        expect(await codeOf(operators.updateSystemUserById(control, ops.id, { email: 'ROOT@system.test' }))).toBe('EMAIL_ALREADY_REGISTERED')
        expect(((await operators.updateSystemUserById(control, ops.id, { email: 'Ops2@SYSTEM.test' })) as any).email).toBe('ops2@system.test')
      })

      it('is kept by the index itself, whatever wrote the row', async () => {
        await users.createUser(tenant, { email: 'anna@acme.test', password: PASSWORD })
        const violation = async (write: Promise<unknown>): Promise<string> =>
          await write.then(
            () => 'WRITTEN',
            (err: any) => String(err?.cause?.constraint ?? err?.constraint ?? err)
          )
        const user = { email: 'ANNA@acme.test', externalId: 'x-raw', password: 'x' }
        expect(await violation(db.raw.db.insert(accounts()).values(user as never))).toBe('user_email_uq')

        await operators.createSystemUser(control, { email: 'root@system.test', password: PASSWORD, roles: [] })
        const operator = { email: 'ROOT@system.test', externalId: 'x-raw', password: 'x' }
        expect(await violation(control.db.insert(identities()).values(operator))).toBe('system_user_email_uq')
      })

      it('answers 409 through the routes of the administrator', async () => {
        await users.createUser(tenant, { email: 'anna@acme.test', password: PASSWORD })
        const bruno: any = await users.createUser(tenant, { email: 'bruno@acme.test', password: PASSWORD })
        const created = await call(create, { email: 'ANNA@acme.test' })
        const updated = await call(update, { email: 'ANNA@acme.test' }, { id: bruno.id })
        expect([created, updated].map(({ code, body }) => [code, body.code])).toEqual([
          [409, 'EMAIL_ALREADY_REGISTERED'],
          [409, 'EMAIL_ALREADY_REGISTERED']
        ])
      })
    })

    describe('one username, one account', () => {
      it('answers 409 through the routes that write one, and leaves the row as it is', async () => {
        await users.createUser(tenant, { email: 'anna@acme.test', password: PASSWORD, username: 'anna' })
        const bruno: any = await users.createUser(tenant, { email: 'bruno@acme.test', password: PASSWORD, username: 'bruno' })
        const answers = [
          await call(create, { email: 'carla@acme.test', username: 'anna' }),
          await call(update, { username: 'anna' }, { id: bruno.id }),
          await call(updateCurrentUser, { username: 'anna' }, { user: bruno })
        ]
        expect(answers.map(({ code, body }) => [code, body.code])).toEqual(answers.map(() => [409, 'USERNAME_ALREADY_REGISTERED']))
        expect((await reload(bruno.id)).username).toBe('bruno')
        expect(await users.retrieveUserByEmail(tenant, 'carla@acme.test')).toBeNull()
        // Its own username saved again is nobody else's.
        expect((await call(update, { username: 'bruno' }, { id: bruno.id })).code).toBe(200)
      })

      it('reads an empty one as none, so two accounts may go without', async () => {
        const [one, two]: any[] = [
          await users.createUser(tenant, { email: 'anna@acme.test', password: PASSWORD, username: '' }),
          await users.createUser(tenant, { email: 'bruno@acme.test', password: PASSWORD, username: 'bruno' })
        ]
        await users.updateUserById(tenant, two.id, { username: '' })
        expect([(await reload(one.id)).username, (await reload(two.id)).username]).toEqual([null, null])
      })

      it('tells a visitor nothing: the account is made without it, and the answer is the one of any registration', async () => {
        bag.config.options.accountCreation = { allowed: ['open'], default: 'open' }
        try {
          await users.createUser(tenant, { email: 'anna@acme.test', password: PASSWORD, username: 'anna' })
          const asking = (email: string, username: string) => call(register, { username, email, password1: PASSWORD, password2: PASSWORD })
          const [taken, free, both] = [
            await asking('new@acme.test', 'anna'),
            await asking('other@acme.test', 'other'),
            await asking('anna@acme.test', 'anna')
          ]
          // What the response schema of the route lets out.
          const shown = ({ code, body }: any) => [code, body.username, body.email, body.roles, typeof body.id, typeof body.externalId]
          expect(shown(taken)).toEqual([200, 'anna', 'new@acme.test', ['public'], 'string', 'string'])
          expect(shown(free)).toEqual([200, 'other', 'other@acme.test', ['public'], 'string', 'string'])
          expect(shown(both)).toEqual([200, 'anna', 'anna@acme.test', ['public'], 'string', 'string'])
          expect([(await reload(taken.body.id)).username, (await reload(free.body.id)).username]).toEqual([null, 'other'])
        } finally {
          delete bag.config.options.accountCreation
        }
      })
    })

    describe('two changes of one row', () => {
      it('refuse the one made on a version somebody changed meanwhile, on a request that names it', async () => {
        const anna: any = await users.createUser(tenant, { email: 'anna@acme.test', password: PASSWORD, username: 'anna' })
        const first = await call(update, { username: 'anna1', version: anna.version }, { id: anna.id })
        expect([first.code, first.body.version]).toEqual([200, anna.version + 1])
        for (const values of [{ username: 'anna2' }, { email: 'anna2@acme.test' }, { roles: ['public'] }]) {
          const late = await call(update, { ...values, version: anna.version }, { id: anna.id })
          expect([values, late.code, late.body.code]).toEqual([values, 409, 'VERSION_CONFLICT'])
        }
        expect(await reload(anna.id)).toMatchObject({ username: 'anna1', email: 'anna@acme.test', version: anna.version + 1 })

        // Without one, the last word wins.
        expect((await call(update, { username: 'anna3' }, { id: anna.id })).body.version).toBe(anna.version + 2)
      })

      it('are told apart from a row that is not there, on accounts, operators and tokens', async () => {
        const nobody = '01890000-0000-7000-8000-000000000000'
        const ops: any = await operators.createSystemUser(control, { email: 'ops@system.test', password: PASSWORD, roles: [] })
        const ci: any = await tokens.createToken(tenant, { name: 'ci' })
        const platform: any = await tokens.createToken(control, { name: 'platform' })
        const anna: any = await users.createUser(tenant, { email: 'anna@acme.test', password: PASSWORD })
        const updates: Array<[string, any, (id: string, values: any) => Promise<any>]> = [
          ['users', anna, (id, values) => users.updateUserById(tenant, id, { username: 'x', ...values })],
          ['operators', ops, (id, values) => operators.updateSystemUserById(control, id, { roles: ['system:auditor'], ...values })],
          ['tokens', ci, (id, values) => tokens.updateTokenById(tenant, id, { description: 'x', ...values })],
          ['tokens of the platform', platform, (id, values) => tokens.updateTokenById(control, id, { description: 'x', ...values })]
        ]
        for (const [what, row, change] of updates) {
          expect([what, (await change(row.id, { version: row.version }))?.version]).toEqual([what, row.version + 1])
          expect([what, await codeOf(change(row.id, { version: row.version }))]).toEqual([what, 'VERSION_CONFLICT'])
          expect([what, (await change(nobody, { version: 1 })) ?? null]).toEqual([what, null])
          // Compared as it came, a text would be a condition nobody asked for.
          await expect(change(row.id, { version: String(row.version + 1) })).rejects.toThrow('The version of a row is an integer')
        }
      })
    })

    it('dates a confirmation when it happens, and undates it with it', async () => {
      const anna: any = await users.createUser(tenant, { email: 'anna@acme.test', password: PASSWORD })
      const forged = '2001-01-01T00:00:00Z'
      const change = async (values: any) => (await users.updateUserById(tenant, anna.id, values), await reload(anna.id))

      const asked = Date.now()
      const confirmed = await change({ confirmed: true, confirmedAt: forged })
      expect(new Date(confirmed.confirmedAt).getTime()).toBeGreaterThanOrEqual(asked)
      expect(confirmed.confirmationTokens).toEqual([])
      // Saving a form that sends it back dates nothing again.
      expect((await change({ confirmed: true })).confirmedAt).toEqual(confirmed.confirmedAt)
      expect((await change({ confirmedAt: forged })).confirmedAt).toEqual(confirmed.confirmedAt)
      expect(await change({ confirmed: false })).toMatchObject({ confirmed: false, confirmedAt: null })
    })

    describe('an account created without a password', () => {
      it('gets a secret nobody knows, and never the text of a missing one', async () => {
        const { code, body } = await call(create, { email: 'anna@acme.test' })
        expect(code).toBe(200)
        expect((await reload(body.id)).password).toMatch(/^\$2/)
        for (const guess of ['undefined', 'null', '']) {
          expect(await users.retrieveUserByPassword(tenant, 'anna@acme.test', guess)).toBeNull()
        }
      })
    })

    describe('the last holder of a role', () => {
      const remove = (id: string) => users.keepingLastHolder(tenant, id, 'admin', async (tx) => await users.deleteUser(tx, id))

      it('counts only the admins who can sign in', async () => {
        const last = await admin('last@acme.test')
        await admin('blocked@acme.test', { blocked: true })
        await admin('unconfirmed@acme.test', { confirmed: false })
        await admin('waiting@acme.test', { approved: false })

        expect(await codeOf(remove(last))).toBe(LAST_ROLE_HOLDER)
        expect(await codeOf(users.keepingLastHolder(tenant, last, 'admin', async (tx) => await users.blockUserById(tx, last, 'x')))).toBe(LAST_ROLE_HOLDER)
        const demoted = await call(update, { roles: ['public'] }, { id: last })
        expect([demoted.code, demoted.body.code, demoted.body.message]).toEqual([409, 'LAST_ADMIN', 'Cannot demote the last admin'])
        const unconfirmed = await call(update, { confirmed: false }, { id: last })
        expect([unconfirmed.code, unconfirmed.body.code, unconfirmed.body.message]).toEqual([409, 'LAST_ADMIN', 'Cannot unconfirm the last admin'])

        // Every refusal undid its change.
        expect(await reload(last)).toMatchObject({ roles: ['admin'], blocked: false, confirmed: true })
      })

      it('lets a change through that takes nobody away', async () => {
        const last = await admin('last@acme.test')
        const blocked = await admin('blocked@acme.test', { blocked: true })
        expect((await call(update, { username: 'root' }, { id: last })).code).toBe(200)
        expect(await codeOf(remove(blocked))).toBe('NO_ERROR')

        const second = await admin('second@acme.test')
        expect(await codeOf(remove(second))).toBe('NO_ERROR')
        expect(await codeOf(remove(last))).toBe(LAST_ROLE_HOLDER)
      })

      it('lets one of two removals at the same time win, and refuses the other', async () => {
        const [one, two] = [await admin('one@acme.test'), await admin('two@acme.test')]
        const outcomes = await Promise.all([codeOf(remove(one)), codeOf(remove(two))])
        expect(outcomes.sort()).toEqual([LAST_ROLE_HOLDER, 'NO_ERROR'].sort())
        const left = [await reload(one), await reload(two)].filter((row) => row && !row.deletedAt)
        expect(left.length).toBe(1)
      })

      it('holds on the control plane too', async () => {
        const apex = { password: PASSWORD, roles: ['system:admin'] }
        const root: any = await operators.createSystemUser(control, { email: 'root@system.test', ...apex })
        const peer: any = await operators.createSystemUser(control, { email: 'peer@system.test', ...apex })
        const block = (id: string) =>
          operators.keepingLastHolder(control, id, 'system:admin', async (tx) => await operators.blockSystemUserById(tx, id, 'x'))

        expect((await Promise.all([codeOf(block(root.id)), codeOf(block(peer.id))])).sort()).toEqual([LAST_ROLE_HOLDER, 'NO_ERROR'].sort())
      })
    })

    describe('the answers of the routes that change a credential', () => {
      it('say the password changed when it did', async () => {
        const id = await admin('anna@acme.test')
        const user = await reload(id)
        const changed = await call(
          changePassword,
          { email: ' ANNA@acme.test', oldPassword: PASSWORD, newPassword1: NEXT, newPassword2: NEXT },
          { user }
        )
        // This request carries no session token, so there is none to replace.
        expect(changed).toEqual({ code: 200, body: { ok: true, token: null, refreshToken: null } })
        expect(await users.retrieveUserByPassword(tenant, 'anna@acme.test', NEXT)).toBeTruthy()

        const code = await users.forgotPassword(tenant, 'anna@acme.test', 600)
        const reset = await call(resetPassword, { code, newPassword1: PASSWORD, newPassword2: PASSWORD })
        expect(reset).toEqual({ code: 200, body: { ok: true } })
        expect(await users.retrieveUserByPassword(tenant, 'anna@acme.test', PASSWORD)).toBeTruthy()
      })

      it('say the address is confirmed when it is', async () => {
        const user: any = await users.createUser(tenant, { email: 'anna@acme.test', password: PASSWORD })
        expect(await call(confirmEmail, { code: user.confirmationToken })).toEqual({ code: 200, body: { ok: true } })
        expect((await reload(user.id)).confirmed).toBe(true)
      })
    })
  })
}

behaviours('PGlite', () => migratedPglite())

if (DATABASE_URL) {
  behaviours('Postgres', () => migratedPostgres({ control: 'test_accounts_ctl', tenant: 'test_accounts_acme' }))
}
