/* eslint-disable @typescript-eslint/no-explicit-any */
//
// An OIDC login through the flow engine, on the real flow store of a migrated
// container and against a provider that answers in process (test/lib/fixtures/fakeIdp.ts). The
// store is real because the properties in doubt are its own: the `state` found by its hash in the
// right container, spent with the first return, the verifier and the nonce kept encrypted, the
// result cashed only by the flow that started. PGlite always, Postgres with DATABASE_URL.
//
import { expect } from 'expect'
import type { AuthPlaneFlows, ResolvedIdentityProvider } from '../../types/global.js'
import * as engine from '../../lib/auth/engine.js'
import type { FlowOutcome, FlowPlane } from '../../lib/auth/engine.js'
import { buildAuthenticatorRegistry } from '../../lib/auth/registry.js'
import { mayLogIn, toSubject } from '../../lib/auth/subjects.js'
import { returnPathOf, useOidcFetch } from '../../lib/auth/authenticators/oidc.js'
import { createAuthFlowManager } from '../../lib/database/managers/authFlow.js'
import { createExternalIdentityManager } from '../../lib/database/managers/externalIdentity.js'
import { createUserManager } from '../../lib/database/managers/user.js'
import { fakeIdp } from '../lib/fixtures/fakeIdp.js'
import { DATABASE_URL, migratedPglite, migratedPostgres, type Migrated } from './fixtures/migrated.js'

process.env.MFA_DB_SECRET = process.env.MFA_DB_SECRET || 'unit-test-secret-please-change-32xyz'
;(global as any).log = {}
;(global as any).roles = (global as any).roles ?? { public: { code: 'public' }, admin: { code: 'admin' } }

const LIMITS = { flowTtl: 600, otpTtl: 300, otpMaxAttempts: 5, otpMaxSends: 3 }
const REDIRECT = 'https://api.acme.test/auth/flow/return/oidc'
const ONLY_OIDC: AuthPlaneFlows = { identify: ['oidc'], flows: [{ roles: ['*'], stages: [] }] }

function behaviours(name: string, open: () => Promise<Migrated>) {
  describe(`auth · OIDC through the engine, ${name} (T-12.29, T-12.30)`, function () {
    this.timeout(30000)
    let db: Migrated
    const users = createUserManager()
    const store = createAuthFlowManager()
    const links = createExternalIdentityManager()
    const idp = fakeIdp()
    let seq = 0
    const unique = () => `${++seq}-${Date.now()}`

    before(async () => {
      db = await open()
      useOidcFetch(idp.fetch as any)
    })
    after(async () => {
      useOidcFetch(null)
      await db?.close()
    })

    const provider = (settings: Record<string, unknown> = {}): ResolvedIdentityProvider => ({
      key: 'acme',
      type: 'oidc',
      source: 'deployment',
      settings: { issuer: idp.issuer, clientId: 'console', redirectUri: REDIRECT, jit: { enabled: true, roles: [] }, ...settings },
      clientSecret: 'console-secret'
    })

    function plane(options: { flows?: AuthPlaneFlows; settings?: Record<string, unknown> } = {}) {
      const accesses: any[] = []
      const p: FlowPlane<any> = {
        plane: 'tenant',
        handle: db.tenant,
        tenant: null,
        routing: 'ctl',
        policy: 'OPTIONAL' as never,
        flows: options.flows ?? ONLY_OIDC,
        limits: LIMITS,
        registry: buildAuthenticatorRegistry(),
        managers: { userManager: users, authFlowManager: store, externalIdentityManager: links } as any,
        ip: null,
        userAgent: null,
        loadSubject: async (externalId) => {
          const user: any = await users.retrieveUserByExternalId(db.tenant, externalId)
          return (await mayLogIn(users, user)) ? { record: user, subject: toSubject('tenant', user) } : null
        },
        elevate: async () => null,
        issue: async (user: any, _s, methods) => ({ body: { sub: user.externalId, methods }, subjectId: user.externalId }),
        record: async (entry) => void accesses.push(entry),
        accountCreation: async () => 'open',
        provider: async (key) => (key === 'acme' ? provider(options.settings) : null)
      }
      return { p, accesses }
    }

    const raw = (o: FlowOutcome) => (o.kind === 'partial' ? o.credential.raw : undefined)
    const codeOf = (o: FlowOutcome) => (o.kind === 'returned' ? o.returnCode : undefined)
    const refusal = (o: FlowOutcome) => (o.kind === 'refused' ? o.refusal.code : o.kind)
    const addressOf = (o: FlowOutcome) => {
      if (o.kind !== 'partial') throw new Error(`expected a partial answer, got ${JSON.stringify(o)}`)
      const action: any = o.stage.options[0].action
      expect(action.type).toBe('redirect')
      return action.url as string
    }

    it('goes out with PKCE S256 and a nonce, comes back, and logs in only with the next step', async () => {
      const { p, accesses } = plane()
      const started = await engine.start(p, 'oidc', { provider: 'acme', returnTo: '/after/login?tab=2' })
      const address = addressOf(started)
      const params = new URL(address).searchParams
      expect(params.get('code_challenge_method')).toBe('S256')
      expect(params.get('code_challenge')).toBeTruthy()
      expect(params.get('nonce')).toBeTruthy()
      // The state names the container and nothing else: never the flow credential.
      expect(params.get('state')).toMatch(/^st1\.ctl\./)
      expect(address).not.toContain(raw(started)!.split('.')[3])

      const email = `anna${unique()}@acme.test`
      const { code, state } = idp.authorize(address, { sub: `sub-${unique()}`, email, email_verified: true })
      const back = await engine.returnFrom(p, 'oidc', { code, state })
      expect(back).toEqual({ kind: 'returned', ok: true, returnTo: '/after/login?tab=2', returnCode: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) })

      const done = await engine.step(p, raw(started), 'oidc', { returnCode: codeOf(back) })
      expect(done.kind).toBe('complete')
      expect((done as any).body.methods).toEqual(['oidc'])
      expect(accesses.map((a) => a.event)).toEqual(['flow.started', 'idp.provisioned', 'stage.passed', 'login.succeeded'])
    })

    it('refuses a state nobody issued, and one of another container', async () => {
      const { p } = plane()
      expect(refusal(await engine.returnFrom(p, 'oidc', { code: 'x', state: 'st1.ctl.AAAAAAAAAAAAAAAAAAAAAA' }))).toBe('FLOW_REQUIRED')
      expect(refusal(await engine.returnFrom(p, 'oidc', { code: 'x', state: 'st1.other.AAAAAAAAAAAAAAAAAAAAAA' }))).toBe('TENANT_MISMATCH')
      expect(refusal(await engine.returnFrom(p, 'oidc', { code: 'x' }))).toBe('FLOW_REQUIRED')
    })

    it('refuses an ID token with another nonce: the next step says so, and ends the flow', async () => {
      const { p, accesses } = plane()
      const started = await engine.start(p, 'oidc', { provider: 'acme' })
      const { code, state } = idp.authorize(addressOf(started), { sub: `sub-${unique()}` }, { nonce: 'not-the-one-sent' })
      expect(await engine.returnFrom(p, 'oidc', { code, state })).toEqual({ kind: 'returned', ok: false })
      expect(accesses.at(-1)).toMatchObject({ event: 'stage.failed', code: 'IDP_RETURN_INVALID', methods: ['oidc'] })
      // The state is spent with the failure, as with a success: the same return again finds nothing.
      expect(refusal(await engine.returnFrom(p, 'oidc', { code, state }))).toBe('FLOW_REQUIRED')
      const next = await engine.step(p, raw(started), 'oidc', {})
      expect(refusal(next)).toBe('IDP_RETURN_INVALID')
      expect((next as any).endsFlow).toBe(true)
      expect(accesses.at(-1)).toMatchObject({ event: 'login.failed', code: 'IDP_RETURN_INVALID', methods: ['oidc'] })
      expect(refusal(await engine.step(p, raw(started), 'oidc', {}))).toBe('FLOW_REQUIRED')
    })

    it('logs the reason a provider gives as a short code, and none of what does not read as one', async () => {
      const lines: string[] = []
      const quiet = (global as any).log
      ;(global as any).log = new Proxy({}, { get: (_t, name) => (String(name).length === 1 ? true : (line: unknown) => lines.push(String(line))) })
      try {
        for (const error of ['login_required', 'login_required\nAccess forged', 'x'.repeat(65), { forged: true }]) {
          const { p } = plane()
          const { state } = idp.authorize(addressOf(await engine.start(p, 'oidc', { provider: 'acme' })), { sub: `sub-${unique()}` })
          await engine.returnFrom(p, 'oidc', { error, state } as any)
        }
      } finally {
        ;(global as any).log = quiet
      }
      expect(lines.filter((line) => line.includes('login_required'))).toHaveLength(1)
      expect(lines.filter((line) => line.includes('unreadable_error'))).toHaveLength(3)
      expect(lines.join(' ')).not.toMatch(/forged|xxxxx|\n/)
    })

    it('ends the flow when the person declines at the provider, without asking it for a token', async () => {
      const { p, accesses } = plane()
      const started = await engine.start(p, 'oidc', { provider: 'acme' })
      const { state } = idp.authorize(addressOf(started), { sub: `sub-${unique()}` })
      const exchanged = idp.exchanges.length
      expect(await engine.returnFrom(p, 'oidc', { error: 'access_denied', state })).toEqual({ kind: 'returned', ok: false })
      expect(accesses.at(-1)).toMatchObject({ event: 'stage.failed', code: 'IDP_DENIED' })
      expect(idp.exchanges.length).toBe(exchanged)
      // The console tells "you declined at the provider" from "the login expired".
      const next = await engine.step(p, raw(started), 'oidc', {})
      expect(refusal(next)).toBe('IDP_DENIED')
      expect((next as any).refusal.status).toBe(401)
      expect(refusal(await engine.step(p, raw(started), 'oidc', {}))).toBe('FLOW_REQUIRED')
    })

    it('answers IDP_UNAVAILABLE when the provider cannot be discovered, and leaves nothing behind', async () => {
      const { p } = plane({ settings: { issuer: 'https://unreachable.acme.test' } })
      expect(refusal(await engine.start(p, 'oidc', { provider: 'acme' }))).toBe('IDP_UNAVAILABLE')
    })

    it('spends the state with the first return: the same code and state again find nothing', async () => {
      const { p } = plane()
      const started = await engine.start(p, 'oidc', { provider: 'acme' })
      const { code, state } = idp.authorize(addressOf(started), { sub: `sub-${unique()}`, email: `b${unique()}@acme.test`, email_verified: true })
      expect(await engine.returnFrom(p, 'oidc', { code, state })).toMatchObject({ kind: 'returned', ok: true })
      const exchanged = idp.exchanges.length
      expect(refusal(await engine.returnFrom(p, 'oidc', { code, state }))).toBe('FLOW_REQUIRED')
      // Refused before the provider is asked again.
      expect(idp.exchanges.length).toBe(exchanged)
    })

    it('asks the provider once for a return that arrives twice at the same instant, and the login goes on', async () => {
      const { p } = plane()
      const started = await engine.start(p, 'oidc', { provider: 'acme' })
      const { code, state } = idp.authorize(addressOf(started), { sub: `sub-${unique()}`, email: `t${unique()}@acme.test`, email_verified: true })
      const exchanged = idp.exchanges.length
      const both = await Promise.all([1, 2].map(() => engine.returnFrom(p, 'oidc', { code, state })))
      expect(idp.exchanges.length).toBe(exchanged + 1)
      expect(both.map((back) => (back.kind === 'returned' ? back.ok : refusal(back)))).toEqual(expect.arrayContaining([true, 'FLOW_REQUIRED']))
      const returnCode = codeOf(both.find((back) => back.kind === 'returned')!)
      expect((await engine.step(p, raw(started), 'oidc', { returnCode })).kind).toBe('complete')
    })

    it('never closes a step on the answer of another round trip than the one its code came with', async () => {
      const { p, accesses } = plane()
      const started = await engine.start(p, 'oidc', { provider: 'acme' })
      const comeBack = async (address: string, email: string) => {
        const { code, state } = idp.authorize(address, { sub: `sub-${unique()}`, email, email_verified: true })
        return codeOf(await engine.returnFrom(p, 'oidc', { code, state }))
      }
      const returnCode = await comeBack(addressOf(started), `own${unique()}@acme.test`)
      const victim = `other${unique()}@acme.test`

      // The step is held where it spends its code, while somebody else answers a second round trip.
      const advance = store.advance
      let raced = false
      store.advance = async (...args) => {
        if (!raced) {
          raced = true
          await comeBack(addressOf(await engine.challenge(p, raw(started), 'oidc', { provider: 'acme' })), victim)
        }
        return await advance(...args)
      }
      try {
        expect(refusal(await engine.step(p, raw(started), 'oidc', { returnCode }))).toBe('FLOW_CODE_INVALID')
      } finally {
        store.advance = advance
      }
      expect(raced).toBe(true)
      expect(await users.retrieveUserByEmail(db.tenant, victim)).toBeFalsy()
      expect(accesses.map((a) => a.event)).not.toContain('login.succeeded')
    })

    it('leaves a return to the flow that started it: another credential cannot cash it', async () => {
      const { p } = plane()
      const victim = await engine.start(p, 'oidc', { provider: 'acme' })
      const attacker = await engine.start(p, 'oidc', { provider: 'acme' })
      const { code, state } = idp.authorize(addressOf(attacker), { sub: `sub-${unique()}`, email: `m${unique()}@acme.test`, email_verified: true })
      const returnCode = codeOf(await engine.returnFrom(p, 'oidc', { code, state }))

      // The victim's flow has no result: the step is asked too early, and may be asked again.
      const early = await engine.step(p, raw(victim), 'oidc', { returnCode })
      expect(refusal(early)).toBe('IDP_RETURN_PENDING')
      expect((early as any).endsFlow).toBe(false)
      expect((await engine.step(p, raw(attacker), 'oidc', { returnCode })).kind).toBe('complete')
    })

    it('gives the identity to nobody who only started the flow: without the code of the return it is a wrong code', async () => {
      const { p, accesses } = plane()
      const attacker = await engine.start(p, 'oidc', { provider: 'acme' })
      const email = `v${unique()}@acme.test`
      // The victim follows the address the attacker sent, and signs in at the provider.
      const { code, state } = idp.authorize(addressOf(attacker), { sub: `sub-${unique()}`, email, email_verified: true })
      const returnCode = codeOf(await engine.returnFrom(p, 'oidc', { code, state }))

      const blind = await engine.step(p, raw(attacker), 'oidc', {})
      expect(blind).toMatchObject({ kind: 'refused', refusal: { code: 'FLOW_CODE_INVALID' }, endsFlow: false })
      expect(JSON.stringify([blind, accesses])).not.toContain(email)
      expect(accesses.map((a) => a.event)).not.toContain('login.succeeded')
      expect(await users.retrieveUserByEmail(db.tenant, email)).toBeFalsy()

      // What the row keeps is a hash, inside the encrypted column.
      const flowId = raw(attacker)!.split('.')[2]
      const found = await store.findBySecret(db.tenant, flowId, raw(attacker)!.split('.')[3])
      expect(JSON.stringify(found)).not.toContain(returnCode)
    })

    it('spends the code of a return once, even for two steps at the same instant', async () => {
      const { p } = plane({ flows: { identify: ['oidc'], flows: [{ roles: ['*'], stages: [{ anyOf: ['totp', 'idp-mfa'] }] }] } })
      const started = await engine.start(p, 'oidc', { provider: 'acme' })
      const { code, state } = idp.authorize(addressOf(started), { sub: `sub-${unique()}`, email: `p${unique()}@acme.test`, email_verified: true })
      const returnCode = codeOf(await engine.returnFrom(p, 'oidc', { code, state }))
      const both = await Promise.all([1, 2].map(() => engine.step(p, raw(started), 'oidc', { returnCode })))
      expect(both.map(refusal).sort()).toEqual(['FLOW_CODE_INVALID', 'partial'])
    })

    it('lets the person ask the provider again in the same flow, and drops the code of the first return', async () => {
      const { p } = plane()
      const started = await engine.start(p, 'oidc', { provider: 'acme' })
      const who = { sub: `sub-${unique()}`, email: `r${unique()}@acme.test`, email_verified: true }
      const signIn = (out: FlowOutcome) => {
        const { code, state } = idp.authorize(addressOf(out), who)
        return { code, state }
      }
      const first = signIn(started)
      const lost = codeOf(await engine.returnFrom(p, 'oidc', first))
      // The page reloaded: the `state` is spent, and no second code is made for whoever holds it.
      expect(codeOf(await engine.returnFrom(p, 'oidc', first))).toBeUndefined()

      const again = await engine.challenge(p, raw(started), 'oidc', { provider: 'acme' })
      expect(refusal(await engine.step(p, raw(started), 'oidc', { returnCode: lost }))).toBe('IDP_RETURN_PENDING')
      const second = codeOf(await engine.returnFrom(p, 'oidc', signIn(again)))
      expect(second).not.toBe(lost)
      expect(refusal(await engine.step(p, raw(started), 'oidc', { returnCode: lost }))).toBe('FLOW_CODE_INVALID')
      expect((await engine.step(p, raw(started), 'oidc', { returnCode: second })).kind).toBe('complete')
    })

    it('refuses a returnTo that is not a path, before anything leaves', async () => {
      const { p } = plane()
      for (const returnTo of ['https://evil.test/x', '//evil.test/x', '/\\evil.test', 'javascript:alert(1)']) {
        expect(refusal(await engine.start(p, 'oidc', { provider: 'acme', returnTo }))).toBe('AUTH_INPUT_INVALID')
      }
      expect(returnPathOf('/a/b?c=d#e')).toBe('/a/b?c=d#e')
      expect(returnPathOf(undefined)).toBeNull()
      expect(refusal(await engine.start(p, 'oidc', { provider: 'nobody' }))).toBe('IDP_UNKNOWN_PROVIDER')
    })

    describe('the second factor of the provider (F41)', () => {
      const flows: AuthPlaneFlows = { identify: ['oidc'], flows: [{ roles: ['*'], stages: [{ anyOf: ['totp', 'idp-mfa'] }] }] }

      async function loginWith(settings: Record<string, unknown>, claims: Record<string, unknown>) {
        const { p } = plane({ flows, settings })
        const started = await engine.start(p, 'oidc', { provider: 'acme' })
        const address = addressOf(started)
        const { code, state } = idp.authorize(address, { sub: `sub-${unique()}`, email: `f${unique()}@acme.test`, email_verified: true, ...claims })
        const returnCode = codeOf(await engine.returnFrom(p, 'oidc', { code, state }))
        return { address, done: await engine.step(p, raw(started), 'oidc', { returnCode }) }
      }

      it('counts only where the provider is trusted and the claim carries it', async () => {
        const trusted = await loginWith({ mfa: { trust: 'amr', values: ['mfa', 'hwk'] } }, { amr: ['pwd', 'mfa'] })
        expect(trusted.done.kind).toBe('complete')
        expect((trusted.done as any).body.methods).toEqual(['oidc', 'idp-mfa'])

        // The same claim from a provider nobody declared trusted leaves the stage to do.
        const untrusted = await loginWith({}, { amr: ['pwd', 'mfa'] })
        expect(untrusted.done.kind).toBe('partial')

        const weaker = await loginWith({ mfa: { trust: 'amr', values: ['hwk'] } }, { amr: ['pwd'] })
        expect(weaker.done.kind).toBe('partial')
      })

      it('asks for the level with acr_values when it trusts acr', async () => {
        const acr = await loginWith({ mfa: { trust: 'acr', values: ['urn:acme:loa:2'] } }, { acr: 'urn:acme:loa:2' })
        expect(new URL(acr.address).searchParams.get('acr_values')).toBe('urn:acme:loa:2')
        expect(acr.done.kind).toBe('complete')
      })
    })
  })
}

behaviours('PGlite', () => migratedPglite())

if (DATABASE_URL) {
  behaviours('Postgres', () => migratedPostgres({ control: 'test_p12_oidc_ctl', tenant: 'test_p12_oidc_acme' }))
}
