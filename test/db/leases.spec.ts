/* eslint-disable @typescript-eslint/no-explicit-any */
//
// Working alone on a container: the requests already on it are waited for, the new ones are
// refused, and whoever is waiting never waits past its limit. On the leases alone, then through the
// provider that lends the handles, then through a server whose requests borrow them.
//
import { expect } from 'expect'
import fastify from 'fastify'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { PostgresProvider, openPglite, type PgliteDb } from '../../lib/database/adapters/postgres/index.js'
import { RequestLeases } from '../../lib/database/leases.js'
import { controllerHandler } from '../../lib/loader/router.js'
import { apply } from '../../lib/loader/tenant.js'

const LONG = 5000
const settled = () => new Promise((resolve) => setImmediate(resolve))
const scopeOf = (requestId: string) => ({ requestId })

describe('database/leases · a container with nobody on it', () => {
  it('waits for the requests that hold the container, and for no other', async () => {
    const leases = new RequestLeases()
    const [r1, r2, r3] = ['r1', 'r2', 'r3'].map(scopeOf)
    leases.take(r1, 'tenant_acme')
    leases.take(r2, 'tenant_acme')
    leases.take(r3, 'tenant_globex')

    const steps: string[] = []
    const alone = leases.whenIdle('tenant_acme', LONG, async () => (steps.push('alone'), 'done'))
    await settled()
    leases.release(r1)
    await settled()
    expect(steps).toEqual([])
    leases.release(r2)
    expect(await alone).toBe('done')
    expect(steps).toEqual(['alone'])
  })

  it('refuses a new request from the call to the end of the work, and lets one already there finish', async () => {
    const leases = new RequestLeases()
    const r1 = scopeOf('r1')
    leases.take(r1, 'tenant_acme')
    const late = () => leases.take(scopeOf('late'), 'tenant_acme')

    let started!: () => void
    let finish!: () => void
    const running = new Promise<void>((resolve) => (started = resolve))
    const alone = leases.whenIdle('tenant_acme', LONG, async () => {
      // The work itself holds the container it closed to the others.
      const own = scopeOf('the work')
      leases.take(own, 'tenant_acme')
      leases.release(own)
      started()
      await new Promise<void>((resolve) => (finish = resolve))
    })
    // Answered as a tenant that is not in service is.
    expect(late).toThrow(expect.objectContaining({ statusCode: 404, code: 'TENANT_NOT_FOUND' }) as any)
    // A second handle of a request that is being waited for is part of what is waited for.
    leases.take(r1, 'tenant_acme')
    leases.take(scopeOf('elsewhere'), 'tenant_globex')
    leases.release(r1)
    await running
    expect(late).toThrow('Tenant not found')
    finish()
    await alone

    late()
    expect(leases.inUse('tenant_acme')).toBe(true)
  })

  it('keeps apart two borrowers that carry one id', () => {
    const leases = new RequestLeases()
    const [first, second] = [scopeOf('one-id'), scopeOf('one-id')]
    leases.take(first, 'tenant_acme')
    leases.take(second, 'tenant_acme')
    expect(leases.size).toBe(2)

    leases.release(first)
    leases.release(first)
    expect(leases.inUse('tenant_acme')).toBe(true)
    leases.release(second)
    expect(leases.inUse('tenant_acme')).toBe(false)
  })

  it('answers null past its limit with the work not started, and opens the container again', async () => {
    const leases = new RequestLeases()
    leases.take(scopeOf('stuck'), 'tenant_acme')
    let ran = false
    expect(await leases.whenIdle('tenant_acme', 20, async () => (ran = true))).toBeNull()
    expect(ran).toBe(false)
    leases.take(scopeOf('next'), 'tenant_acme')
  })

  it('opens the container again after a work that failed', async () => {
    const leases = new RequestLeases()
    await expect(leases.whenIdle('tenant_acme', 0, async () => Promise.reject(new Error('no disk')))).rejects.toThrow('no disk')
    leases.take(scopeOf('next'), 'tenant_acme')
    expect(leases.inUse('tenant_acme')).toBe(true)
  })
})

describe('database/leases · through the provider', function () {
  this.timeout(30000)
  let db: PgliteDb

  before(async () => (db = await openPglite()))
  after(async () => await db?.$client.close())

  it('waits for the request that borrowed a tenant handle, until its scope is released', async () => {
    const provider = new PostgresProvider({ pglite: db })
    const tenant: any = { id: 'id-acme', slug: 'acme', status: 'active', locator: 'tenant_acme' }
    const scope = { requestId: 'r1' }
    await provider.tenant(tenant, scope)

    const steps: string[] = []
    const alone = provider.whenIdle('tenant_acme', LONG, async () => void steps.push('alone'))
    await settled()
    expect(steps).toEqual([])
    await expect(provider.tenant(tenant, { requestId: 'late' })).rejects.toThrow('Tenant not found')
    await provider.releaseRequestScope(scope)
    await alone
    expect(steps).toEqual(['alone'])
  })
})

describe('database/leases · the requests of a server', function () {
  this.timeout(30000)
  const rows: any[] = ['acme', 'globex'].map((slug) => ({ id: `id-${slug}`, slug, status: 'active', locator: `tenant_${slug}` }))
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volcanic-leases-'))
  const bag = globalThis as any
  const saved = { config: bag.config, log: bag.log }
  let db: PgliteDb
  let provider: PostgresProvider
  let server: any

  before(async () => {
    bag.log = {}
    bag.config = { options: { tenants: { strategy: 'schema', engine: 'postgres', resolver: 'header' } } }
    db = await openPglite()
    provider = new PostgresProvider({ pglite: db, maxOpenContainers: 1 })
    fs.writeFileSync(path.join(dir, 'probe.js'), 'export async function run(req) { return { tenant: req.tenant.tenantId, held: globalThis.__held() } }')

    server = fastify()
    server.decorate('provider', provider)
    server.decorate('tenantManager', {
      isImplemented: () => true,
      getTenantBySlug: async (_ctx: any, slug: string) => rows.find((row) => row.slug === slug) ?? null
    })
    await apply(server)
    server.get('/who', { config: { tenantContext: true } }, await controllerHandler(path.join(dir, 'probe'), 'run'))
    await server.listen({ port: 0, host: '127.0.0.1' })
  })

  after(async () => {
    await server?.close()
    await db?.$client.close()
    fs.rmSync(dir, { recursive: true, force: true })
    delete bag.__held
    bag.config = saved.config
    bag.log = saved.log
  })

  it('leaves the container free once it is answered: another may work alone on it, and it may be evicted', async () => {
    const leases = (provider as any).leases as RequestLeases
    const cached = () => [...(provider as any).containers.keys()]
    bag.__held = () => leases.inUse('tenant_acme')
    const ask = (slug: string) =>
      fetch(`http://127.0.0.1:${server.server.address().port}/who`, { headers: { 'x-tenant-id': slug } }).then((r) => r.json())

    expect(await ask('acme')).toEqual({ tenant: 'id-acme', held: true })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(leases.inUse('tenant_acme')).toBe(false)
    expect(leases.size).toBe(0)
    expect(await provider.whenIdle('tenant_acme', 0, async () => 'alone')).toBe('alone')

    // One container at most is kept: the one of the request before gives way.
    await ask('globex')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(cached()).toEqual(['tenant_globex'])
  })
})
