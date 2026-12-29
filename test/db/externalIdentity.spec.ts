/* eslint-disable @typescript-eslint/no-explicit-any */
//
// Who an identity from a provider is here, on the real stores of a migrated
// container. Each of the three ways in is opt-in, and each of the cases below is a way an account
// would be taken over if it were not: an unverified address, a domain nobody listed, JIT that was
// off, JIT that grants admin, and one `sub` presented by two issuers.
//
import { expect } from 'expect'
import type { AuthContext, ExternalAuthResult } from '../../types/global.js'
import { resolveExternal } from '../../lib/auth/external.js'
import type { ResolvedProvider } from '../../lib/auth/providers.js'
import { createExternalIdentityManager } from '../../lib/database/managers/externalIdentity.js'
import { createUserManager } from '../../lib/database/managers/user.js'
import { DATABASE_URL, migratedPglite, migratedPostgres, type Migrated } from './fixtures/migrated.js'

process.env.MFA_DB_SECRET = process.env.MFA_DB_SECRET || 'unit-test-secret-please-change-32xyz'
;(global as any).log = {}
;(global as any).roles = (global as any).roles ?? { public: { code: 'public' }, admin: { code: 'admin' } }

const ISSUER = 'https://login.acme-idp.test/v2.0'

function behaviours(name: string, open: () => Promise<Migrated>) {
  describe(`auth · external identities on ${name} (T-12.27)`, function () {
    this.timeout(30000)
    let db: Migrated
    const users = createUserManager()
    const links = createExternalIdentityManager()
    let seq = 0

    before(async () => (db = await open()))
    after(async () => await db?.close())

    const ctx = (plane: 'tenant' | 'control' = 'tenant'): AuthContext =>
      ({
        plane,
        handle: plane === 'tenant' ? db.tenant : db.control,
        tenant: null,
        subject: null,
        policy: 'OPTIONAL',
        managers: { userManager: users, externalIdentityManager: links, systemUserManager: {} },
        flow: null,
        limits: { flowTtl: 600, otpTtl: 300, otpMaxAttempts: 5, otpMaxSends: 3 },
        challenges: null,
        // Registration open: the cases here are about external identities; account creation has its
        // own in accountCreation.spec.ts.
        accountCreation: async () => 'open'
      }) as any

    const provider = (settings: Record<string, unknown> = {}): ResolvedProvider => ({
      key: 'acme',
      type: 'oidc',
      source: 'tenant',
      settings: { issuer: ISSUER, clientId: 'c', redirectUri: 'https://api.test/auth/flow/return/oidc', ...settings },
      clientSecret: 'x'
    })

    const unique = () => `${++seq}-${Date.now()}`
    const claims = (over: Partial<ExternalAuthResult> = {}): ExternalAuthResult => ({
      provider: 'acme',
      issuer: ISSUER,
      subject: `sub-${unique()}`,
      email: null,
      emailVerified: false,
      ...over
    })

    async function person(domain = 'acme.test', over: Record<string, unknown> = {}) {
      const email = `user${unique()}@${domain}`
      return (await users.createUser(db.tenant, { email, password: 'Acme-pw-123456', confirmed: true, roles: ['member'], ...over })) as any
    }

    it('refuses an identity with no link when nothing else is turned on', async () => {
      const anna = await person()
      const result = await resolveExternal(ctx(), provider(), claims({ email: anna.email, emailVerified: true }))
      expect(result).toMatchObject({ outcome: 'refused', reason: 'IDP_IDENTITY_NOT_LINKED', event: 'idp.rejected' })
    })

    it('links by email only for an address the provider verified, in a listed domain, and then by the link', async () => {
      const anna = await person('acme.test')
      const byEmail = provider({ linkByEmail: true, emailDomains: ['ACME.test'] })

      const unverified = await resolveExternal(ctx(), byEmail, claims({ email: anna.email, emailVerified: false }))
      expect(unverified.outcome).toBe('refused')

      const outsider = await person('elsewhere.test')
      const otherDomain = await resolveExternal(ctx(), byEmail, claims({ email: outsider.email, emailVerified: true }))
      expect(otherDomain.outcome).toBe('refused')

      const identity = claims({ email: anna.email.toUpperCase(), emailVerified: true })
      const linked = await resolveExternal(ctx(), byEmail, identity)
      expect(linked).toMatchObject({ outcome: 'resolved', event: 'idp.linked', subject: { externalId: anna.externalId } })

      // The second login finds the link, even with the address gone from the token.
      const again = await resolveExternal(ctx(), provider(), { ...identity, email: null, emailVerified: false })
      expect(again).toMatchObject({ outcome: 'resolved', event: null, subject: { externalId: anna.externalId } })
    })

    // What `reset_external_id_on_login` does at the end of every login, a provider's included.
    it('finds the same account at the next login, after the one before renewed its identifier', async () => {
      const anna = await person()
      const identity = claims({ email: anna.email, emailVerified: true })
      const seen = [anna.externalId]
      for (let login = 0; login < 3; login++) {
        // The address counts once: from the second login on, only the link can lead to the account.
        const from: any = login === 0 ? identity : { ...identity, email: null, emailVerified: false }
        const found: any = await resolveExternal(ctx(), provider({ linkByEmail: true, emailDomains: ['acme.test'] }), from)
        expect([login, found.outcome, found.subject?.externalId]).toEqual([login, 'resolved', seen.at(-1)])
        seen.push((await users.resetExternalId(db.tenant, anna.id, { from: seen.at(-1) }))!)
      }
      expect(new Set(seen).size).toBe(4)
    })

    it('does not take one sub for another issuer', async () => {
      const anna = await person()
      const sub = `shared-${unique()}`
      await links.createLink(db.tenant, { scope: 'tenant', provider: 'acme', issuer: ISSUER, subject: sub, subjectId: anna.externalId })
      expect((await resolveExternal(ctx(), provider(), claims({ subject: sub }))).outcome).toBe('resolved')
      const forged = await resolveExternal(ctx(), provider(), claims({ subject: sub, issuer: 'https://evil-idp.test' }))
      expect(forged.outcome).toBe('refused')
    })

    it('keeps a blocked subject out even through its link', async () => {
      const anna = await person()
      const identity = claims()
      await links.createLink(db.tenant, { scope: 'tenant', provider: 'acme', issuer: ISSUER, subject: identity.subject, subjectId: anna.externalId })
      await users.blockUserById(db.tenant, anna.id, 'test')
      expect((await resolveExternal(ctx(), provider(), identity)).outcome).toBe('refused')
    })

    it('provisions just in time only where it is on, and only for a verified address', async () => {
      const email = `new${unique()}@acme.test`
      const off = await resolveExternal(ctx(), provider({ jit: { enabled: false, roles: ['member'] } }), claims({ email, emailVerified: true }))
      expect(off.outcome).toBe('refused')
      expect(await users.retrieveUserByEmail(db.tenant, email)).toBeNull()

      const on = await resolveExternal(ctx(), provider({ jit: { enabled: true, roles: ['member'] } }), claims({ email, emailVerified: true }))
      expect(on).toMatchObject({ outcome: 'resolved', event: 'idp.provisioned', subject: { email, roles: ['member'], confirmed: true } })
      const row: any = await users.retrieveUserByEmail(db.tenant, email)
      // A password nobody was ever shown: no guess made from the address logs in.
      expect(await users.retrieveUserByPassword(db.tenant, email, email)).toBeNull()
      expect(row.isFounder).toBe(false)

      const unverifiedEmail = `pending${unique()}@acme.test`
      const unverified = await resolveExternal(ctx(), provider({ jit: { enabled: true, roles: [] } }), claims({ email: unverifiedEmail, emailVerified: false }))
      expect(unverified).toMatchObject({ outcome: 'refused', cause: 'just-in-time provisioning needs an address the provider verified' })
      // Nothing holds the address: its owner can still register or be provisioned later.
      expect(await users.retrieveUserByEmail(db.tenant, unverifiedEmail)).toBeNull()
    })

    it("runs the project's onUserCreated on a provisioned account, in its transaction, as provider", async () => {
      const email = `hooked${unique()}@acme.test`
      const calls: any[] = []
      const onUserCreated = async (tx: any, user: any, context: any) => {
        calls.push({ email: user.email, ...context })
        // Inside the transaction the row is already visible through `tx`.
        expect((await users.retrieveUserById(tx, user.id))?.email).toBe(email)
      }
      const on = await resolveExternal({ ...ctx(), onUserCreated }, provider({ jit: { enabled: true, roles: ['member'] } }), claims({ email, emailVerified: true }))
      expect(on.outcome).toBe('resolved')
      expect(calls).toEqual([{ email, origin: 'provider', fields: {} }])

      const refusedEmail = `undone${unique()}@acme.test`
      const failing = async () => {
        throw new Error('profile refused')
      }
      await expect(
        resolveExternal({ ...ctx(), onUserCreated: failing }, provider({ jit: { enabled: true, roles: ['member'] } }), claims({ email: refusedEmail, emailVerified: true }))
      ).rejects.toThrow('profile refused')
      expect(await users.retrieveUserByEmail(db.tenant, refusedEmail)).toBeNull()
    })

    it('never provisions an admin, never over an existing account, never on the control plane', async () => {
      const email = `boss${unique()}@acme.test`
      const admin = await resolveExternal(ctx(), provider({ jit: { enabled: true, roles: ['admin'] } }), claims({ email, emailVerified: true }))
      expect(admin).toMatchObject({ outcome: 'refused', cause: 'just-in-time roles include the admin role' })
      expect(await users.retrieveUserByEmail(db.tenant, email)).toBeNull()

      const anna = await person()
      const taken = await resolveExternal(ctx(), provider({ jit: { enabled: true, roles: [] } }), claims({ email: anna.email, emailVerified: true }))
      expect(taken).toMatchObject({ outcome: 'refused', cause: 'an account with this address exists and is not linked' })

      const control = await resolveExternal(ctx('control'), provider({ jit: { enabled: true, roles: [] } }), claims({ email: `op${unique()}@acme.test`, emailVerified: true }))
      expect(control.outcome).toBe('refused')
    })
  })
}

behaviours('PGlite', () => migratedPglite())

if (DATABASE_URL) {
  behaviours('Postgres', () => migratedPostgres({ control: 'test_p12_ext_ctl', tenant: 'test_p12_ext_acme' }))
}
