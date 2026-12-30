/* eslint-disable @typescript-eslint/no-explicit-any */
//
// The change log over HTTP on real Postgres: what a tracked route changes is read at
// `/change-log` with who and when, in the tenant it happened in and by whoever holds
// `change-log`, nobody else.
//
import { expect } from 'expect'
import { setup, teardown, inject, systemToken, createTenant, login, sql, bearer, ACME, GLOBEX } from './harness.js'

const body = (res: any) => JSON.parse(res.body)
const MEMBER = { email: 'member@acme.test', password: 'Member-pw-12345' }

describe('The change log over HTTP (admin T-2.8)', function () {
  this.timeout(60000)

  const untracked = (global as any).tracking
  let acme: string
  let globex: string

  const call = (token: string, slug: string, method: string, url: string, payload?: unknown) =>
    inject({ method, url, headers: bearer(token, slug), ...(payload === undefined ? {} : { payload }) })

  before(async () => {
    await setup()
    const system = await systemToken()
    await createTenant(system, ACME)
    await createTenant(system, GLOBEX)
    acme = await login(ACME.slug, ACME.adminEmail, ACME.adminPassword)
    globex = await login(GLOBEX.slug, GLOBEX.adminEmail, GLOBEX.adminPassword)
    const entry = { enable: true, method: 'PUT', path: '/users/:id', entity: 'user', primaryKey: 'id', fields: { includes: ['username'] } }
    ;(global as any).tracking = { 'PUT::/users/:id': entry }
  })

  after(async () => {
    ;(global as any).tracking = untracked
    await teardown()
  })

  it('answers who changed what and when, in the tenant it happened in', async () => {
    const created = await call(acme, ACME.slug, 'POST', '/users', { ...MEMBER, roles: ['public'] })
    expect(created.statusCode).toBeLessThan(300)
    const member = body(created)

    const from = Date.now() - 1000
    const updated = await call(acme, ACME.slug, 'PUT', `/users/${member.id}`, { username: 'renamed', version: member.version })
    expect(updated.statusCode).toBe(200)

    const read = await call(acme, ACME.slug, 'GET', `/change-log?entityName=user&entityId=${member.id}&_sort=-createdAt`)
    expect(read.statusCode).toBe(200)
    expect(read.headers['v-total']).toBe('1')
    const [row] = body(read)
    expect(row).toMatchObject({ actor: ACME.adminEmail, status: 'update', entityName: 'user', entityId: member.id })
    expect(row.contents).toEqual([expect.objectContaining({ key: 'username', new: 'renamed' })])
    expect(Date.parse(row.createdAt)).toBeGreaterThanOrEqual(from)
    expect(Date.parse(row.createdAt)).toBeLessThanOrEqual(Date.now() + 1000)

    expect(body(await call(acme, ACME.slug, 'GET', '/change-log/count'))).toBe(1)
    expect(body(await call(globex, GLOBEX.slug, 'GET', '/change-log'))).toEqual([])
  })

  it('answers 404 on a path no route has, whoever asks', async () => {
    for (const headers of [bearer(acme, ACME.slug), { 'x-tenant-id': ACME.slug }, {}]) {
      const res = await inject({ method: 'GET', url: '/nowhere', headers })
      expect(res.statusCode).toBe(404)
    }
  })

  it('is read with the capability and never written by a client', async () => {
    const email = 'reader@acme.test'
    const created = await call(acme, ACME.slug, 'POST', '/users', { email, password: MEMBER.password, roles: ['public'] })
    expect(created.statusCode).toBeLessThan(300)
    await sql().query(`update "${ACME.locator}"."user" set confirmed = true where email = $1`, [email])
    const member = await login(ACME.slug, email, MEMBER.password)
    expect((await call(member, ACME.slug, 'GET', '/change-log')).statusCode).toBe(403)
    expect((await inject({ method: 'GET', url: '/change-log', headers: { 'x-tenant-id': ACME.slug } })).statusCode).toBe(401)
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = await call(acme, ACME.slug, method, '/change-log', method === 'DELETE' ? undefined : {})
      expect({ method, status: res.statusCode }).toEqual({ method, status: 404 })
    }
  })
})
