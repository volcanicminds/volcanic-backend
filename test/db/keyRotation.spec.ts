//
// Changing the key of the stored secrets: `MFA_DB_SECRET_PREVIOUS` only reads, and what it reads is
// sealed again with the current key at its next use, on both planes and for a provider's secret.
//
import { expect } from 'expect'
import { eq } from 'drizzle-orm'
import { decrypt, encrypt } from '../../lib/database/crypto.js'
import { createUserManager } from '../../lib/database/managers/user.js'
import { createSystemUserManager } from '../../lib/database/managers/systemUser.js'
import { createIdentityProviderManager } from '../../lib/database/managers/identityProvider.js'
import { column, table } from '../../lib/database/managers/runtime.js'
import { migratedPglite, type Migrated } from './fixtures/migrated.js'

const OLD = 'key-rotation-old-Qx9vLm2ZpR4tNwJ8cYb3'
const NEW = 'key-rotation-new-H6sAeG5uk7TqWz1XyVn0'
const SEED = 'JBSWY3DPEHPK3PXP'

describe('database · rotating the key of the stored secrets', function () {
  this.timeout(60_000)
  // Read in `before`: another spec of the run sets its own key while it loads.
  let saved: Record<string, string | undefined> = {}
  const keys = (current: string, previous?: string) => {
    process.env.MFA_DB_SECRET = current
    if (previous === undefined) delete process.env.MFA_DB_SECRET_PREVIOUS
    else process.env.MFA_DB_SECRET_PREVIOUS = previous
  }
  const restore = () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
  let db: Migrated

  before(async () => {
    ;(global as any).log = {}
    saved = { MFA_DB_SECRET: process.env.MFA_DB_SECRET, MFA_DB_SECRET_PREVIOUS: process.env.MFA_DB_SECRET_PREVIOUS }
    db = await migratedPglite()
  })
  beforeEach(() => keys(OLD))
  afterEach(restore)

  it('reads with a previous key, any of the list, and always writes with the current one', async () => {
    const sealed = await encrypt(SEED)
    keys(NEW)
    await expect(decrypt(sealed)).rejects.toThrow()
    keys(NEW, ` some-other-key-nobody-used-here-1234 , ${OLD} `)
    expect(await decrypt(sealed)).toBe(SEED)

    const written = await encrypt(SEED)
    keys(OLD)
    await expect(decrypt(written)).rejects.toThrow()
  })

  const stored = async (handle: any, name: string, field: string, id: string) => {
    const rows = await handle.db.select().from(table(handle, name as never)).where(eq(column(table(handle, name as never), 'id'), id as never))
    return rows[0][field] as string
  }

  it('seals the MFA secret of a user again at its next use, and leaves one already current alone', async () => {
    const users = createUserManager()
    const user: any = await users.createUser(db.tenant, { email: 'rotation@x.test', password: 'Passw0rd!x', roles: ['public'] } as any)
    await users.saveMfaSecret(db.tenant, user.id, SEED)
    const before = await stored(db.tenant, 'user', 'mfaSecret', user.id)

    keys(NEW, OLD)
    expect(await users.retrieveMfaSecret(db.tenant, user.id)).toBe(SEED)
    const after = await stored(db.tenant, 'user', 'mfaSecret', user.id)
    expect(after).not.toBe(before)
    expect(await users.retrieveMfaSecret(db.tenant, user.id)).toBe(SEED)
    expect(await stored(db.tenant, 'user', 'mfaSecret', user.id)).toBe(after)

    // The previous key can go.
    keys(NEW)
    expect(await users.retrieveMfaSecret(db.tenant, user.id)).toBe(SEED)
  })

  it('counts as expired a setup sealed with a key this server does not know, on both planes', async () => {
    const [users, operators] = [createUserManager(), createSystemUserManager()]
    const user: any = await users.createUser(db.tenant, { email: 'pending@x.test', password: 'Passw0rd!x', roles: ['public'] } as any)
    const operator: any = await operators.createSystemUser(db.control, { email: 'pending-op@x.test', password: 'Passw0rd!x', roles: [] } as any)
    const soon = new Date(Date.now() + 60_000)
    await users.saveMfaEnrolment(db.tenant, user.id, SEED, soon)
    await operators.saveMfaEnrolment(db.control, operator.id, SEED, soon)
    expect(await users.retrieveMfaEnrolment(db.tenant, user.id)).toBe(SEED)

    keys(NEW)
    expect(await users.retrieveMfaEnrolment(db.tenant, user.id)).toBeNull()
    expect(await operators.retrieveMfaEnrolment(db.control, operator.id)).toBeNull()
  })

  // The value is read, sealed again, and written back: the other write lands between the two.
  it('seals again only the value it read: what was written meanwhile stays', async () => {
    const [users, operators, providers] = [createUserManager(), createSystemUserManager(), createIdentityProviderManager()]
    const user: any = await users.createUser(db.tenant, { email: 'reseal@x.test', password: 'Passw0rd!x', roles: ['public'] } as any)
    const operator: any = await operators.createSystemUser(db.control, { email: 'reseal-op@x.test', password: 'Passw0rd!x', roles: [] } as any)
    const tenantId = '0192f0a0-0000-7000-8000-000000000002'
    const config = { issuer: 'https://login.example.com', clientId: 'c', redirectUri: 'https://api.example.com/auth/flow/return/oidc' }
    const provider: any = await providers.create(db.control, { tenantId, key: 'sso', type: 'oidc', config, clientSecret: 'client-secret' } as any)
    await users.saveMfaSecret(db.tenant, user.id, SEED)
    await operators.saveMfaSecret(db.control, operator.id, SEED)

    const cases = [
      { handle: db.tenant, name: 'user', field: 'mfaSecret', id: user.id, read: () => users.retrieveMfaSecret(db.tenant, user.id) },
      { handle: db.control, name: 'systemUser', field: 'mfaSecret', id: operator.id, read: () => operators.retrieveMfaSecret(db.control, operator.id) },
      { handle: db.control, name: 'identityProvider', field: 'secretEnc', id: provider.id, read: () => providers.get(db.control, tenantId, 'sso') }
    ] as any[]
    for (const { handle, name, field, id, read } of cases) {
      keys(NEW, OLD)
      const rows = table(handle, name as never)
      // PGlite runs one statement after the other: this one is queued right after the read.
      const [answer] = await Promise.all([
        read(),
        handle.db.update(rows).set({ [field]: 'written-meanwhile' }).where(eq(column(rows, 'id'), id as never))
      ])
      expect(answer).toBeTruthy()
      expect([name, await stored(handle, name, field, id)]).toEqual([name, 'written-meanwhile'])
    }
  })

  it('does the same for an operator and for the client secret of a provider', async () => {
    const operators = createSystemUserManager()
    const operator: any = await operators.createSystemUser(db.control, { email: 'rotation-op@x.test', password: 'Passw0rd!x', roles: [] } as any)
    await operators.saveMfaSecret(db.control, operator.id, SEED)
    const providers = createIdentityProviderManager()
    const tenantId = '0192f0a0-0000-7000-8000-000000000001'
    const config = { issuer: 'https://login.example.com', clientId: 'c', redirectUri: 'https://api.example.com/auth/flow/return/oidc' }
    await providers.create(db.control, { tenantId, key: 'sso', type: 'oidc', config, clientSecret: 'client-secret' } as any)

    keys(NEW, OLD)
    expect(await operators.retrieveMfaSecret(db.control, operator.id)).toBe(SEED)
    expect((await providers.get(db.control, tenantId, 'sso'))?.clientSecret).toBe('client-secret')

    keys(NEW)
    expect(await operators.retrieveMfaSecret(db.control, operator.id)).toBe(SEED)
    expect((await providers.get(db.control, tenantId, 'sso'))?.clientSecret).toBe('client-secret')
  })
})
