//
// Turning a second factor on, against a migrated container and the real managers of both planes: the
// secret and the state are written together or not at all, and only for whoever the code was checked for.
//
import { expect } from 'expect'
import { enableFactor } from '../../lib/util/mfaEnrolment.js'
import { createUserManager } from '../../lib/database/managers/user.js'
import { createSystemUserManager } from '../../lib/database/managers/systemUser.js'
import type { DataHandle, SystemUserRecord, UserRecord } from '../../types/global.js'
import { DATABASE_URL, migratedPglite, migratedPostgres, type Migrated } from './fixtures/migrated.js'

process.env.MFA_DB_SECRET = process.env.MFA_DB_SECRET || 'unit-test-secret-please-change-32xyz'

const SECRET = 'JBSWY3DPEHPK3PXP'

type Account = Pick<UserRecord | SystemUserRecord, 'id' | 'externalId' | 'mfaEnabled'>

interface Plane<H extends DataHandle> {
  name: string
  users: Parameters<typeof enableFactor<H>>[0] & {
    retrieveMfaSecret(ctx: H, id: string): Promise<string | null>
    resetExternalId(ctx: H, id: string): Promise<string | null>
  }
  handle: () => H
  find: (id: string) => Promise<Account | null>
  create: (email: string) => Promise<Account>
}

function turningOn<H extends DataHandle>({ name, users, handle, find, create }: Plane<H>) {
  const factorOf = async (id: string) => ({
    on: (await find(id))?.mfaEnabled,
    secret: await users.retrieveMfaSecret(handle(), id)
  })

  it(`leaves no secret behind when the state cannot be written (${name})`, async () => {
    const account = await create('halfway@example.com')
    const failing = {
      ...users,
      enableMfa: async () => {
        throw new Error('connection lost')
      }
    }

    await expect(enableFactor(failing, handle(), account, SECRET)).rejects.toThrow('connection lost')
    expect(await factorOf(account.id)).toEqual({ on: false, secret: null })
  })

  it(`writes nothing for an identifier renewed after the code was checked (${name})`, async () => {
    const account = await create('renewed@example.com')
    await users.resetExternalId(handle(), account.id)

    expect(await enableFactor(users, handle(), account, SECRET)).toBe(false)
    expect(await factorOf(account.id)).toEqual({ on: false, secret: null })
  })

  it(`writes the secret and the state for the account the code was checked for (${name})`, async () => {
    const account = await create('enrolling@example.com')

    expect(await enableFactor(users, handle(), account, SECRET)).toBe(true)
    expect(await factorOf(account.id)).toEqual({ on: true, secret: SECRET })
  })
}

function behaviours(name: string, open: () => Promise<Migrated>) {
  describe(`mfa · turning a factor on, on ${name}`, function () {
    this.timeout(30000)
    let db: Migrated
    const tenants = createUserManager()
    const operators = createSystemUserManager()

    before(async () => {
      db = await open()
    })
    after(async () => await db?.close())

    turningOn({
      name: 'tenant',
      users: tenants,
      handle: () => db.tenant,
      find: async (id) => await tenants.retrieveUserById(db.tenant, id),
      create: async (email) => await tenants.createUser(db.tenant, { email, password: 'Passw0rd!x', roles: ['public'] })
    })
    turningOn({
      name: 'control',
      users: operators,
      handle: () => db.control,
      find: async (id) => await operators.retrieveSystemUserById(db.control, id),
      create: async (email) => await operators.createSystemUser(db.control, { email, password: 'Passw0rd!x', roles: ['system:admin'] })
    })
  })
}

behaviours('PGlite', () => migratedPglite())

if (DATABASE_URL) {
  behaviours('Postgres', () => migratedPostgres({ control: 'test_mfaenable_ctl', tenant: 'test_mfaenable_acme' }))
}
