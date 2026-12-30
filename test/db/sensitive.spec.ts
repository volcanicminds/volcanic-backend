/* eslint-disable @typescript-eslint/no-explicit-any */
//
// One declaration of what is secret, read by the query layer, the change log and the scrub. What
// is worth testing is the way a secret slips through: a column nobody declared, a declaration a
// route or an alias loses, a declared column the scrub has no answer for.
//
import { getTableColumns, getTableName } from 'drizzle-orm'
import { alias, pgTable, text } from 'drizzle-orm/pg-core'
import { expect } from 'expect'
import { appTables, registryTables } from '../../lib/database/schema/pg.js'
import { sensitive, declaredFields } from '../../lib/database/schema/sensitive.js'
import { DEFAULT_SENSITIVE_FIELDS, sensitiveFieldsOf } from '../../lib/database/sensitive.js'
import { scrubPlan } from '../../lib/database/containers/scrub.js'
import { parseQuery } from '../../lib/database/query/index.js'
import { createTrackingManager } from '../../lib/database/managers/tracking.js'
import { createUserManager } from '../../lib/database/managers/user.js'
import { track } from '../../lib/util/tracker.js'
import { migratedPglite, type Migrated } from './fixtures/migrated.js'

const customer = () =>
  sensitive(pgTable('customer', { id: text('id').primaryKey(), name: text('name'), taxCode: text('tax_code') }), 'taxCode')

describe('database/sensitive · one list of what is secret', () => {
  it('declares every column of the framework whose name says it holds a secret', () => {
    // The hash of a migration is the checksum of a file everybody can read.
    const { migration: _checksum, ...app } = appTables('public')
    for (const [key, table] of Object.entries({ ...app, ...registryTables('public') })) {
      const named = Object.keys(getTableColumns(table)).filter((name) => /(password|secret|enrolment|hash|token|enc)$/i.test(name))
      expect({ key, undeclared: named.filter((name) => !declaredFields(table).includes(name)) }).toEqual({ key, undeclared: [] })
    }
  })

  it('refuses the name of a column that is not there', () => {
    expect(() => sensitive(appTables('elsewhere').token, 'pairingCode' as any)).toThrow(/pairingCode.*not a column of 'token'/)
  })

  it('protects a column a project declares, through an alias too, and lets a route only add to it', () => {
    const table = customer()
    const other = alias(table, 'other')
    for (const [target, sensitiveFields] of [[table, undefined], [table, []], [table, ['name']], [other, []]] as any[]) {
      expect(() => parseQuery(target, { 'taxCode:eq': 'x' }, { sensitiveFields })).toThrow(/sensitive|taxCode/)
      expect(sensitiveFieldsOf(target, sensitiveFields).has('taxCode')).toBe(true)
    }
    expect(sensitiveFieldsOf(table, ['name'])).toEqual(new Set([...DEFAULT_SENSITIVE_FIELDS, 'taxCode', 'name']))
  })

  it('protects the credentials of a user by name in a table that declares nothing', () => {
    const plain = pgTable('plain', { id: text('id').primaryKey(), password: text('password') })
    expect(sensitiveFieldsOf(plain).has('password')).toBe(true)
  })

  describe('what a package carries instead', () => {
    it('knows what to do with every sensitive column of a container', () => {
      const plan = scrubPlan()
      for (const table of Object.values(appTables('public'))) {
        const columns = getTableColumns(table) as any
        for (const field of declaredFields(table)) {
          const name = getTableName(table)
          const treated = plan.get(name)
          expect({ name, field, treated: treated === null || (treated !== undefined && columns[field].name in treated) }).toEqual({
            name,
            field,
            treated: true
          })
        }
      }
    })

    it('stops on a sensitive column nobody said how to treat', () => {
      const tables = appTables('elsewhere')
      sensitive(tables.user, 'blockedReason')
      expect(() => scrubPlan(tables)).toThrow(/user\.blockedReason/)
      const others = appTables('elsewhere')
      sensitive(others.externalIdentity, 'id')
      expect(() => scrubPlan(others)).toThrow(/external_identity\.id/)
    })
  })

  describe('what the change log is told to leave out', () => {
    let db: Migrated
    before(async () => {
      db = await migratedPglite()
    })
    after(async () => await db?.close())

    it("answers a known table's own fields, and every declared field for an entity it cannot find or without one", async () => {
      customer()
      const fields = (entity?: string) => createTrackingManager().sensitiveFields(db.control as any, entity)
      expect(await fields('token')).toContain('pairingCodeHash')
      expect(await fields('Token')).not.toContain('taxCode')
      for (const entity of ['customer', undefined]) {
        expect(await fields(entity)).toEqual(expect.arrayContaining(['taxCode', 'password', 'pairingCodeHash', 'secretEnc']))
      }
    })

    it('keeps the secrets of a created account out of the entry, the token it is mailed included', async () => {
      const globals = global as any
      const kept = [globals.tracking, globals.log]
      globals.tracking = { 'POST::/users': { enable: true, method: 'POST', path: '/users', entity: 'user', primaryKey: 'id' } }
      globals.log = {}
      try {
        const created: any = await createUserManager().createUser(db.control as any, { email: 'new@acme.test', password: 'Password-123!' } as any)
        expect(created.confirmationToken).toEqual(expect.any(String))

        const added: any[] = []
        const trackingManager = { ...createTrackingManager(), addChange: async (_ctx: unknown, change: any) => added.push(change) }
        const req: any = {
          method: 'POST',
          url: '/users',
          routeOptions: { config: {} },
          parameters: () => ({}),
          server: { trackingManager },
          control: db.control
        }
        await track(req, { statusCode: 200 } as any, created)

        expect(added).toHaveLength(1)
        expect(added[0].contents).toContainEqual({ key: 'email', new: 'new@acme.test' })
        const written = JSON.stringify(added[0])
        for (const secret of [created.confirmationToken, created.confirmationTokens[0], created.password]) expect(written).not.toContain(secret)
      } finally {
        ;[globals.tracking, globals.log] = kept
      }
    })
  })
})
