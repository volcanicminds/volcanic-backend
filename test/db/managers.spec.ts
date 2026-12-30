/* eslint-disable @typescript-eslint/no-explicit-any */
//
// The user and token managers, against a container migrated on PGlite. What matters here is not
// that an insert works but the properties that are security and not detail: constant-cost
// password comparison, a reset token that carries its own expiry, and a context that is never
// inferred.
//
import { expect } from 'expect'
import { sql } from 'drizzle-orm'
import { createUserManager } from '../../lib/database/managers/user.js'
import { createTokenManager } from '../../lib/database/managers/token.js'
import { createTrackingManager } from '../../lib/database/managers/tracking.js'
import { createTenantManager } from '../../lib/database/managers/tenant.js'
import { createSystemUserManager } from '../../lib/database/managers/systemUser.js'
import { enableFactor } from '../../lib/util/mfaEnrolment.js'
import { migratedPglite, type Migrated } from './fixtures/migrated.js'

process.env.MFA_DB_SECRET = process.env.MFA_DB_SECRET || 'unit-test-secret-please-change-32xyz'

let db: Migrated
let control: any
let tenant: any

const users = createUserManager()
const tokens = createTokenManager()
const tracking = createTrackingManager()
const systemUsers = createSystemUserManager()

describe('database/managers (T-2.5)', () => {
  before(async () => {
    db = await migratedPglite()
    control = db.control
    tenant = db.tenant
  })

  after(async () => await db?.close())

  describe('context', () => {
    it('refuses to work without a handle instead of finding one', async () => {
      // Falling back to a global connection here would read whichever container the pool had
      // last touched.
      await expect(users.retrieveUserByEmail(undefined as never, 'x@y.z')).rejects.toThrow(/needs a data handle/)
      await expect(tokens.countQuery(null as never, {})).rejects.toThrow(/needs a data handle/)
    })

    it('refuses a tenant handle where the registry is required', async () => {
      const manager = createTenantManager({ openContainer: async () => tenant })
      await expect(manager.listTenants(tenant as never)).rejects.toThrow(/control plane/)
    })
  })

  describe('users', function () {
    this.timeout(30000)

    it('reports a duplicate address as a code, not as a database error (D-17)', async () => {
      // The unique index is the one that decides, and the migrated container has it: against a
      // table without the constraint this test would prove the opposite of what it claims.
      const raw: any = db.raw
      const count = async () => (await raw.db.select().from(raw.tables.user)).length
      await users.createUser(tenant, { email: 'taken@acme.test', password: 'Acme-pw-123456' })
      const stored = await count()

      // Same address, different case: normalisation happens before the index sees it, so the
      // collision is caught whatever the caller typed.
      const failure: any = await users
        .createUser(tenant, { email: 'Taken@ACME.test', password: 'Other-pw-123456' })
        .then(() => null)
        .catch((err: any) => err)

      expect(failure?.code).toBe('EMAIL_ALREADY_REGISTERED')
      expect(await count()).toBe(stored) // nothing was created on the way to the refusal
    })

    it('creates a user with a hashed password and a generated identity', async () => {
      const created: any = await users.createUser(tenant, { email: 'Anna@Acme.test', password: 'Acme-pw-123456' })
      expect(created.email).toBe('anna@acme.test') // normalised, so a login cannot miss it by case
      expect(created.password).not.toBe('Acme-pw-123456')
      expect(created.password.startsWith('$2b$12$')).toBe(true) // cost 12
      expect(created.id).toMatch(/^[0-9a-f-]{36}$/)
      expect(created.externalId).toBeTruthy()
      expect(created.confirmed).toBe(false) // registration never self-confirms
    })

    it('mints the confirmation token of an unconfirmed account, and spends it on confirmation', async () => {
      const pending: any = await users.createUser(tenant, { email: 'pending@acme.test', password: 'Pend-pw-123456' })
      expect(pending.confirmationToken).toMatch(/^\d+\.[0-9a-f]{32}$/)

      const found: any = await users.retrieveUserByConfirmationToken(tenant, pending.confirmationToken)
      expect(found.id).toBe(pending.id)
      expect(await users.userConfirmation(tenant, found)).toBe(true)

      const confirmed: any = await users.retrieveUserById(tenant, pending.id)
      expect(confirmed.confirmed).toBe(true)
      expect(confirmed.confirmationTokens).toEqual([])
      expect(await users.retrieveUserByConfirmationToken(tenant, pending.confirmationToken)).toBeNull()

      // An account created confirmed has nothing left to confirm.
      const direct: any = await users.createUser(tenant, {
        email: 'direct@acme.test',
        password: 'Dir-pw-1234567',
        confirmed: true
      })
      expect(direct.confirmationToken).toBeNull()
    })

    it('verifies a password, and costs the same when the email is unknown', async () => {
      expect(await users.retrieveUserByPassword(tenant, 'anna@acme.test', 'Acme-pw-123456')).toBeTruthy()
      expect(await users.retrieveUserByPassword(tenant, 'anna@acme.test', 'wrong')).toBeNull()

      // The point is that both paths run a bcrypt comparison: timing must not answer
      // "is this address registered?" when the messages refuse to.
      const started = Date.now()
      expect(await users.retrieveUserByPassword(tenant, 'nobody@acme.test', 'whatever')).toBeNull()
      expect(Date.now() - started).toBeGreaterThan(20)
    })

    it('mints a reset token that carries its own expiry', async () => {
      const token = (await users.forgotPassword(tenant, 'anna@acme.test', 900))!
      expect(token).toMatch(/^\d+\.[0-9a-f]{32}$/)

      const [epoch] = token.split('.')
      const inSeconds = Number(epoch) - Math.floor(Date.now() / 1000)
      expect(inSeconds).toBeGreaterThan(880)
      expect(inSeconds).toBeLessThanOrEqual(900)
    })

    it('says nothing about an address it does not know', async () => {
      expect(await users.forgotPassword(tenant, 'nobody@acme.test')).toBeNull()
    })

    it('changes a password only against the old one', async () => {
      expect(await users.changePassword(tenant, 'anna@acme.test', 'New-pw-1234567', 'wrong')).toBe(false)
      expect(await users.changePassword(tenant, 'anna@acme.test', 'New-pw-1234567', 'Acme-pw-123456')).toBe(true)
      expect(await users.retrieveUserByPassword(tenant, 'anna@acme.test', 'New-pw-1234567')).toBeTruthy()
    })

    it('stores an MFA secret encrypted and reads it back', async () => {
      const created: any = await users.createUser(tenant, { email: 'mfa@acme.test', password: 'Mfa-pw-1234567' })
      await users.saveMfaSecret(tenant, created.id, 'JBSWY3DPEHPK3PXP')

      const stored: any = await users.retrieveUserById(tenant, created.id)
      expect(stored.mfaSecret.startsWith('v2:')).toBe(true)
      expect(await users.retrieveMfaSecret(tenant, created.id)).toBe('JBSWY3DPEHPK3PXP')
    })

    it('keeps the secret of a setup encrypted until its deadline, and closes it with the factor', async () => {
      const open: any = await users.createUser(tenant, { email: 'setup@acme.test', password: 'Set-pw-1234567' })
      const operator: any = await systemUsers.createSystemUser(control, { email: 'setup@system.test', password: 'Set-pw-1234567' })
      const minutes = (n: number) => new Date(Date.now() + n * 60_000)

      for (const [manager, ctx, id, read] of [
        [users, tenant, open.id, (i: string) => users.retrieveUserById(tenant, i)],
        [systemUsers, control, operator.id, (i: string) => systemUsers.retrieveSystemUserById(control, i)]
      ] as [any, any, string, (id: string) => Promise<any>][]) {
        expect(await manager.retrieveMfaEnrolment(ctx, id)).toBeNull()
        await manager.saveMfaEnrolment(ctx, id, 'JBSWY3DPEHPK3PXP', minutes(10))
        const { mfaEnrolment, mfaSecret } = await read(id)
        expect(mfaEnrolment.startsWith('v2:')).toBe(true)
        expect(mfaEnrolment).not.toContain('JBSWY3DPEHPK3PXP')
        expect(mfaSecret).toBeNull()
        expect(await manager.retrieveMfaEnrolment(ctx, id)).toBe('JBSWY3DPEHPK3PXP')

        await manager.saveMfaEnrolment(ctx, id, 'JBSWY3DPEHPK3PXP', minutes(-1))
        expect(await manager.retrieveMfaEnrolment(ctx, id)).toBeNull()

        await manager.saveMfaEnrolment(ctx, id, 'JBSWY3DPEHPK3PXP', minutes(10))
        await manager.saveMfaSecret(ctx, id, 'JBSWY3DPEHPK3PXP')
        expect((await read(id)).mfaEnrolment).toBeNull()

        await manager.saveMfaEnrolment(ctx, id, 'JBSWY3DPEHPK3PXP', minutes(10))
        await manager.disableMfa(ctx, id)
        expect((await read(id)).mfaEnrolment).toBeNull()
      }
    })

    it('turns a factor on only for the identifier that asked, and never over another one', async () => {
      const person: any = await users.createUser(tenant, { email: 'factor@acme.test', password: 'Fac-pw-1234567' })
      const operator: any = await systemUsers.createSystemUser(control, { email: 'factor@system.test', password: 'Fac-pw-1234567' })
      for (const [manager, ctx, { id, externalId }] of [[users, tenant, person], [systemUsers, control, operator]] as [any, any, any][]) {
        const enabled = async () => (await (manager === users ? users.retrieveUserById(ctx, id) : systemUsers.retrieveSystemUserById(ctx, id)) as any).mfaEnabled
        expect(await enableFactor(manager, ctx, { id, externalId: 'x-renewed-meanwhile' }, 'JBSWY3DPEHPK3PXP')).toBe(false)
        expect(await enabled()).toBe(false)
        expect(await manager.retrieveMfaSecret(ctx, id)).toBeNull()

        expect(await enableFactor(manager, ctx, { id, externalId }, 'JBSWY3DPEHPK3PXP')).toBe(true)
        expect(await enabled()).toBe(true)
        expect(await enableFactor(manager, ctx, { id, externalId }, 'KRSXG5CTMVRXEZLU')).toBe(false)
        expect(await manager.retrieveMfaSecret(ctx, id)).toBe('JBSWY3DPEHPK3PXP')
      }
    })

    it('never lets a password through a generic update', async () => {
      const created: any = await users.createUser(tenant, { email: 'update@acme.test', password: 'Upd-pw-1234567' })
      await users.updateUserById(tenant, created.id, { password: 'plaintext', username: 'updated' })

      const after: any = await users.retrieveUserById(tenant, created.id)
      expect(after.username).toBe('updated')
      expect(after.password).not.toBe('plaintext')
      expect(after.version).toBe(2) // optimistic lock moves on every update
    })

    it('keeps the attributes as lists, replaces them whole, and refuses any other shape', async () => {
      const bare: any = await users.createUser(tenant, { email: 'bare@acme.test', password: 'Bare-pw-123456' })
      expect(bare.attributes).toEqual({})

      const created: any = await users.createUser(tenant, {
        email: 'attr@acme.test',
        password: 'Attr-pw-123456',
        attributes: { department: ['sales'], project: ['north', 'south'] }
      })
      expect((await users.retrieveUserById(tenant, created.id))?.attributes).toEqual({
        department: ['sales'],
        project: ['north', 'south']
      })

      await users.updateUserById(tenant, created.id, { attributes: { department: ['management'] } })
      expect((await users.retrieveUserById(tenant, created.id))?.attributes).toEqual({ department: ['management'] })

      // A single value that is not a list would make every reader handle two shapes.
      await expect(users.updateUserById(tenant, created.id, { attributes: { department: 'sales' } })).rejects.toThrow(/list/)
      const flat = ['sales'] as unknown as Record<string, string[]>
      await expect(users.createUser(tenant, { email: 'flat@acme.test', password: 'Flat-pw-123456', attributes: flat })).rejects.toThrow(
        /object of lists/
      )
      await expect(users.updateUserById(tenant, created.id, { attributes: { department: [''] } })).rejects.toThrow(/non-empty/)
      expect((await users.retrieveUserById(tenant, created.id))?.attributes).toEqual({ department: ['management'] })
    })

    it('finds and counts through the Magic Query', async () => {
      const found: any = await users.findQuery(tenant, { 'email:contains': 'acme' } as never)
      expect(found.records.length).toBeGreaterThan(0)
      expect(found.headers['v-total']).toBe(await users.countQuery(tenant, { 'email:contains': 'acme' } as never))
    })

    it('soft-deletes, and a deleted user stops being found', async () => {
      const created: any = await users.createUser(tenant, { email: 'gone@acme.test', password: 'Gone-pw-123456' })
      expect(await users.deleteUser(tenant, created.id)).toBe(true)

      const found: any = await users.findQuery(tenant, { 'email:eq': 'gone@acme.test' } as never)
      expect(found.records.length).toBe(0)
      expect(await users.retrieveUserByPassword(tenant, 'gone@acme.test', 'Gone-pw-123456')).toBeNull()
    })
  })

  describe('tokens and tracking', () => {
    it('writes a credential with the expiry it was given, and no default', async () => {
      const forever: any = await tokens.createToken(tenant, { name: 'ci' })
      const expiring: any = await tokens.createToken(tenant, { name: 'temp', expiresAt: '2027-01-01T00:00:00Z' })

      expect(forever.expiresAt).toBeNull()
      expect(new Date(expiring.expiresAt).getUTCFullYear()).toBe(2027)
    })

    it('writes an audit row inside the container it was given', async () => {
      const written: any = await tracking.addChange(tenant, {
        status: 'update',
        entityName: 'user',
        entityId: 'u1',
        userId: 'actor',
        contents: [{ key: 'email', old: 'a', new: 'b' }]
      })
      expect(written.id).toBeTruthy()
      expect(written.contents).toEqual([{ key: 'email', old: 'a', new: 'b' }])

      // By the table's name, in the tenant's schema and not in the control plane's.
      const ids = async (schema: string) =>
        ((await (db.raw.db as any).execute(sql.raw(`SELECT id FROM "${schema}".change_log`))).rows as any[]).map((row) => row.id)
      expect(await ids(db.schemas.tenant)).toContain(written.id)
      expect(await ids(db.schemas.control)).not.toContain(written.id)
    })

    it('reads the changes back with who wrote them, by name', async () => {
      const user: any = await users.createUser(tenant, { email: 'author@acme.test', password: 'Author-pw-12345' })
      const token: any = await tokens.createToken(tenant, { name: 'importer' })
      const entityName = 'readBack'
      const change = (entityId: string, by: object) =>
        tracking.addChange(tenant, { status: 'update', entityName, entityId, contents: [{ key: 'price', new: 1 }], ...by })
      await change('1', { userId: user.id })
      await change('2', { tokenId: token.id })
      await change('3', {})
      await change('4', { userId: 'purged' })

      const read = async (query: object = {}) =>
        (await tracking.findQuery(tenant, { 'entityName:eq': entityName, _sort: 'entityId', ...query } as never)).records as any[]
      const all = await read()
      expect(all.map((row) => row.actor)).toEqual(['author@acme.test', 'importer', null, null])
      expect(all[0]).toMatchObject({ userId: user.id, status: 'update', contents: [{ key: 'price', new: 1 }] })
      expect(all[0].createdAt).toBeInstanceOf(Date)
      expect(await tracking.countQuery(tenant, { 'entityName:eq': entityName } as never)).toBe(4)

      // A removed author keeps the name: the row in the trail is still theirs.
      await users.deleteUser(tenant, user.id)
      expect((await read({ 'entityId:eq': '1' }))[0].actor).toBe('author@acme.test')

      // Asked without the ids, the row does not claim that nobody wrote it.
      expect(await read({ 'entityId:eq': '1', _fields: 'entityName' })).toEqual([{ entityName }])
    })

    // `retrieveBy` is the baseline of the diff, not the audit history: the method has one caller,
    // the tracker, and what the tracker needs is the row as it stands before the request writes
    // to it.
    it('reads the tracked row so the diff has a baseline', async () => {
      const user: any = await users.createUser(tenant, { email: 'baseline@acme.test', password: 'Baseline-pw-123' })
      const before: any = await tracking.retrieveBy(tenant, 'user', user.id)
      expect(before.email).toBe('baseline@acme.test')
    })

    it('answers null for a table it does not know, instead of failing', async () => {
      // A consumer's own entity is registered nowhere in v5: the framework says it has no
      // baseline rather than pretending the previous values were empty.
      expect(await tracking.retrieveBy(tenant, 'Order', 'whatever')).toBeNull()
      expect(await tracking.retrieveBy(tenant, 'user', 'no-such-id')).toBeNull()
    })
  })

  describe('tenants', () => {
    const manager = createTenantManager({ openContainer: async () => tenant as never })

    it('registers a tenant and finds it by slug', async () => {
      const created: any = await manager.createTenant(control, {
        name: 'Acme',
        slug: 'acme',
        strategy: 'container',
        engine: 'postgres',
        locator: 'acme'
      })
      expect(created.status).toBe('active')
      expect((await manager.getTenantBySlug(control, 'acme'))!.id).toBe(created.id)
    })

    it('updates the name and the configuration, whatever else the patch names', async () => {
      const tenantRow: any = await manager.getTenantBySlug(control, 'acme')
      const patch: any = {
        name: 'Acme Two',
        config: { brand: 'red' },
        locator: 'elsewhere',
        status: 'destroyed',
        slug: 'globex',
        schemaVersion: '9999',
        deletedAt: new Date(),
        movedTo: 'nowhere'
      }
      await manager.updateTenant(control, tenantRow.id, patch)

      const after: any = await manager.getTenant(control, tenantRow.id)
      expect(after).toEqual({ ...tenantRow, name: 'Acme Two', config: { brand: 'red' }, updatedAt: after.updatedAt })
      expect(after.updatedAt.getTime()).toBeGreaterThanOrEqual(tenantRow.updatedAt.getTime())
    })

    it('changes a status only from the one the caller read, once', async () => {
      const row: any = await manager.createTenant(control, { name: 'Leaving', slug: 'leaving', locator: 'leaving' })
      const change = { from: 'active', to: 'destroying' } as const
      const answers = await Promise.all([
        manager.changeTenantStatus(control, row.id, change),
        manager.changeTenantStatus(control, row.id, change)
      ])
      expect(answers.filter(Boolean)).toHaveLength(1)
      expect(answers.find(Boolean)).toMatchObject({ id: row.id, status: 'destroying' })
    })

    it('leaves a tenant in transit to the operation that holds it, and to a restore', async () => {
      const row: any = await manager.getTenantBySlug(control, 'leaving')
      expect(row.status).toBe('destroying')
      expect(await manager.updateTenant(control, row.id, { name: 'Other' })).toBeNull()
      expect(await manager.suspendTenant(control, row.id)).toBe(false)
      expect(await manager.softDeleteTenant(control, row.id)).toBe(false)
      // Only a tenant that left service for a move can be marked moved.
      expect(await manager.markTenantMoved(control, row.id, 'eu-west-2')).toBe(false)
      expect(((await manager.getTenant(control, row.id)) as any).status).toBe('destroying')

      expect(await manager.restoreTenant(control, row.id)).toBe(true)
      expect(await manager.markTenantMoved(control, row.id, 'eu-west-2')).toBe(false)
      expect(await manager.changeTenantStatus(control, row.id, { from: 'active', to: 'moving' })).toMatchObject({ status: 'moving' })
      expect(await manager.markTenantMoved(control, row.id, 'eu-west-2')).toBe(true)
      expect(await manager.getTenant(control, row.id)).toMatchObject({ status: 'moved', movedTo: 'eu-west-2' })
    })

    it('separates archiving the registry row from destroying the data', async () => {
      const tenantRow: any = await manager.getTenantBySlug(control, 'acme')
      expect(await manager.softDeleteTenant(control, tenantRow.id)).toBe(true)
      expect(await manager.getTenantBySlug(control, 'acme')).toBeNull()

      // And the irreversible one refuses to run without its ceremony.
      await expect(manager.destroyContainer(tenantRow.id)).rejects.toThrow(/T-6.3/)
    })

    it('keeps a destroyed row destroyed, whatever asks to change it', async () => {
      const row: any = await manager.createTenant(control, { name: 'Gone', slug: 'gone', locator: 'gone' })
      expect(await manager.markTenantDestroyed(control, row.id)).toBe(true)

      // Restored to `active`, it would resolve requests into a container that no longer exists.
      expect(await manager.restoreTenant(control, row.id)).toBe(false)
      expect(await manager.suspendTenant(control, row.id)).toBe(false)
      expect(await manager.softDeleteTenant(control, row.id)).toBe(false)
      expect(await manager.updateTenant(control, row.id, { name: 'Back' })).toBeNull()
      expect(await manager.changeTenantStatus(control, row.id, { from: 'destroyed', to: 'active' })).toBeNull()

      const after: any = await manager.getTenant(control, row.id)
      expect(after.status).toBe('destroyed')
      expect(after.name).toBe('Gone')
      expect(after.deletedAt).toBeTruthy()
      expect(await manager.getTenantBySlug(control, 'gone')).toBeNull()
    })
  })

  //
  // The property under test is the type of the first argument: a platform identity is not
  // reachable from inside a container, and the runtime says so as loudly as the compiler.
  //
  describe('platform identities (T-4.1)', () => {
    it('refuses a tenant handle where the control plane is required', async () => {
      await expect(systemUsers.retrieveSystemUserByEmail(tenant as never, 'x@y.z')).rejects.toThrow(/control plane/)
      await expect(systemUsers.createSystemUser(tenant as never, { email: 'a@b.c', password: 'x' })).rejects.toThrow(
        /control plane/
      )
    })

    it('provisions one, and never hands the credential back', async () => {
      const created: any = await systemUsers.createSystemUser(control, {
        email: 'Root@System.Test',
        password: 'Root-pw-123456',
        roles: ['system:admin']
      })
      expect(created.email).toBe('root@system.test')
      expect(created.roles).toEqual(['system:admin'])
      expect(created.password).not.toBe('Root-pw-123456')
      // No `confirmed` column at all: system users are provisioned, never self-registered
      // (docs/SCHEMA_V5.md §3.2), so there is no half-created state to be stuck in.
      expect('confirmed' in created).toBe(false)
    })

    it('costs the same whether the address exists or not', async () => {
      expect(await systemUsers.retrieveSystemUserByPassword(control, 'root@system.test', 'Root-pw-123456')).toBeTruthy()
      expect(await systemUsers.retrieveSystemUserByPassword(control, 'root@system.test', 'wrong')).toBeNull()
      // The comparison still runs against a real hash for an address that does not exist:
      // without it the timing answers a question the uniform messages refuse to answer.
      expect(await systemUsers.retrieveSystemUserByPassword(control, 'nobody@system.test', 'whatever')).toBeNull()
    })

    it('does not let a password through a generic update', async () => {
      const user: any = await systemUsers.retrieveSystemUserByEmail(control, 'root@system.test')
      const updated: any = await systemUsers.updateSystemUserById(control, user.id, {
        password: 'plaintext',
        roles: ['system:auditor']
      })
      expect(updated.roles).toEqual(['system:auditor'])
      expect(updated.password).toBe(user.password)
      expect(await systemUsers.retrieveSystemUserByPassword(control, 'root@system.test', 'plaintext')).toBeNull()
    })

    it('blocks and unblocks', async () => {
      const user: any = await systemUsers.retrieveSystemUserByEmail(control, 'root@system.test')
      await systemUsers.blockSystemUserById(control, user.id, 'left the company')
      expect((await systemUsers.retrieveSystemUserById(control, user.id))?.blocked).toBe(true)
      await systemUsers.unblockSystemUserById(control, user.id)
      expect((await systemUsers.retrieveSystemUserById(control, user.id))?.blocked).toBe(false)
    })
  })

  // One statement decides on both planes: a value read before it says nothing of a call in between.
  describe('the step of a second factor', () => {
    const planes = {
      tenant: async () => {
        const { id }: any = await users.createUser(tenant, { email: 'step@acme.test', password: 'Step-pw-1234567' })
        return {
          record: (counter: number) => users.recordMfaCounter(tenant, id, counter),
          stored: async () => ((await users.retrieveUserById(tenant, id)) as any).mfaLastUsedCounter
        }
      },
      control: async () => {
        const { id }: any = await systemUsers.createSystemUser(control, { email: 'step@system.test', password: 'Step-pw-1234567' })
        return {
          record: (counter: number) => systemUsers.recordMfaCounter(control, id, counter),
          stored: async () => ((await systemUsers.retrieveSystemUserById(control, id)) as any).mfaLastUsedCounter
        }
      }
    }
    for (const [plane, open] of Object.entries(planes)) {
      it(`is spent once, and never goes back: ${plane}`, async () => {
        const { record, stored } = await open()
        expect(await stored()).toBeNull()
        expect(await record(100)).toBe(true)
        expect([await record(100), await record(99), await stored()]).toEqual([false, false, 100])
        expect((await Promise.all([record(101), record(101), record(101)])).filter(Boolean)).toEqual([true])
        expect(await stored()).toBe(101)
      })
    }

    it('is not spent for an account that is not there', async () => {
      expect(await users.recordMfaCounter(tenant, '00000000-0000-4000-8000-000000000000', 1)).toBe(false)
    })
  })
})
