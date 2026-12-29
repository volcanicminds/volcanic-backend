/* eslint-disable @typescript-eslint/no-explicit-any */
//
// A cache entry belongs to one container, and says so.
//
// A key on the SQL alone is not unique: with a schema-per-tenant strategy the SQL of two tenants
// is the same string. So the container is written into the key explicitly rather than inferred:
// isolation that holds by accident holds until something else changes.
//
import path from 'path'
import { fileURLToPath } from 'url'
import { expect } from 'expect'
import fastify from 'fastify'
import { loadSystem } from '../../lib/loader/roles.js'
import * as loaderRouter from '../../lib/loader/router.js'
import {
  configureCache,
  cacheGet,
  cacheSet,
  invalidateCache,
  keyFor,
  containerOf,
  defaultTtlFor,
  cacheStats
} from '../../lib/util/cache.js'

;(global as any).log = {}

const req = (over: any = {}): any => ({
  method: 'GET',
  url: '/orders',
  roles: () => ['admin'],
  ...over
})

const withTenancy = (on: boolean) => {
  ;(global as any).config = { options: { tenants: on ? { strategy: 'schema', engine: 'postgres' } : null } }
}

describe('util/cache · the container is part of the key (T-3.6)', () => {
  afterEach(() => {
    ;(global as any).config = undefined
  })

  it('names the container, and names it differently for the control plane', () => {
    expect(containerOf(req())).toBe('control')
    expect(containerOf(req({ tenantInfo: { id: 'id-acme' } }))).toBe('tenant:id-acme')
  })

  it('keeps two tenants apart even when everything else about the request matches', () => {
    withTenancy(true)
    configureCache({ enabled: true, ttl: 60 })

    const acme = req({ tenantInfo: { id: 'id-acme' }, user: { externalId: 'u1' } })
    const globex = req({ tenantInfo: { id: 'id-globex' }, user: { externalId: 'u1' } })

    cacheSet(keyFor(acme, 'orders'), 'ACME ROWS')
    // Same user, same roles, same method, same url: without the container in the key this is
    // the same key, and the second tenant reads the first one's rows.
    expect(cacheGet(keyFor(globex, 'orders'))).toBe(undefined)
    expect(cacheGet(keyFor(acme, 'orders'))).toBe('ACME ROWS')
  })

  it('keeps a control-scope response out of a tenant, and the other way round', () => {
    withTenancy(true)
    configureCache({ enabled: true, ttl: 60 })

    const platform = req({ url: '/tenants' })
    const inside = req({ url: '/tenants', tenantInfo: { id: 'id-acme' } })

    cacheSet(keyFor(platform, 'tenants'), 'REGISTRY')
    expect(cacheGet(keyFor(inside, 'tenants'))).toBe(undefined)
  })

  it('invalidates inside one container without touching the others', () => {
    withTenancy(true)
    configureCache({ enabled: true, ttl: 60 })

    const acme = req({ tenantInfo: { id: 'id-acme' } })
    const globex = req({ tenantInfo: { id: 'id-globex' } })
    cacheSet(keyFor(acme, 'orders'), 'ACME')
    cacheSet(keyFor(globex, 'orders'), 'GLOBEX')

    // A write inside one customer's container cannot have staled another customer's data.
    const removed = invalidateCache('orders', containerOf(acme))
    expect(removed).toBe(1)
    expect(cacheGet(keyFor(acme, 'orders'))).toBe(undefined)
    expect(cacheGet(keyFor(globex, 'orders'))).toBe('GLOBEX')

    // Called by hand without a container it still sweeps everything: that is a deliberate
    // administrative act, not a request's side effect.
    expect(invalidateCache('orders')).toBe(1)
  })
})

describe('util/cache · an entry belongs to one caller', () => {
  const user = { externalId: 'one' }

  it('gives every caller a key of their own, by kind and through an impersonation', () => {
    const callers: any = {
      nobody: {},
      user: { user },
      'another user': { user: { externalId: 'two' } },
      operator: { systemUser: { externalId: 'one' } },
      'another operator': { systemUser: { externalId: 'two' } },
      token: { token: { id: 'one' } },
      'an operator acting as the user': { user, impersonation: { id: 'i1' } },
      'another one acting as the user': { user, impersonation: { id: 'i2' } }
    }
    const keys = Object.values(callers).map((who: any) => keyFor(req(who), 'orders'))
    expect(new Set(keys).size).toBe(keys.length)
    expect(keyFor(req({ user }), 'orders')).toBe(keyFor(req({ user: { ...user } }), 'orders'))
  })
})

describe('util/cache · a cached route behind its own middleware', () => {
  const cwd = process.cwd()
  const saved: any = {}
  const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), './fixtures/cached')

  before(async () => {
    for (const name of ['roles', 'systemRoles', 'config', 'routes']) saved[name] = (global as any)[name]
    ;(global as any).roles = { public: { code: 'public' }, admin: { code: 'admin' } }
    ;(global as any).systemRoles = (await loadSystem()).roles
    ;(global as any).config = { options: { tenants: null } }
    process.chdir(project)
  })
  after(() => {
    process.chdir(cwd)
    Object.assign(global as any, saved)
    configureCache({ enabled: false })
  })

  it('never hands the kept answer to a caller the middleware refuses', async () => {
    configureCache({ enabled: true, ttl: 60 })
    const server = fastify()
    // The framework's own routes come with the loader; the one under test is the project's.
    await loaderRouter.apply({
      route: (def: any) => def.path === '/vault' && server.route({ ...def, url: def.path, schema: undefined })
    })
    const read = (key?: string) => server.inject({ url: '/vault', headers: key ? { 'x-api-key': key } : {} })

    expect((await read()).statusCode).toBe(403)
    expect((await read('right')).json()).toEqual({ secret: 42 })
    const before = cacheStats().hits
    expect((await read('right')).json()).toEqual({ secret: 42 })
    expect(cacheStats().hits).toBe(before + 1)

    const refused = await read()
    expect(refused.statusCode).toBe(403)
    expect(refused.body).not.toContain('42')
    await server.close()
  })

  it("runs the middleware's onSend and the cache's, and keeps no answer the middleware put a cookie on", async () => {
    configureCache({ enabled: false })
    configureCache({ enabled: true, ttl: 60 })
    invalidateCache('vault')
    const server = fastify()
    await loaderRouter.apply({
      route: (def: any) => def.path === '/vault' && server.route({ ...def, url: def.path, schema: undefined })
    })
    const read = (headers = {}) => server.inject({ url: '/vault', headers: { 'x-api-key': 'right', ...headers } })
    const { hits } = cacheStats()

    const personal = await read({ 'x-visitor': 'anna' })
    expect(personal.headers).toMatchObject({ 'x-gate': 'passed', 'set-cookie': 'visitor=anna' })
    // Nothing was kept, so the next caller's answer is a fresh one, and the one after it a replay.
    for (const expected of [hits, hits + 1]) {
      const plain = await read()
      expect(plain.json()).toEqual({ secret: 42 })
      expect(plain.headers['x-gate']).toBe('passed')
      expect(plain.headers['set-cookie']).toBeUndefined()
      expect(cacheStats().hits).toBe(expected)
    }
    await server.close()
  })
})

describe('util/cache · the default TTL follows the deployment (D-26)', () => {
  afterEach(() => {
    ;(global as any).config = undefined
  })

  it('is an hour for a single application and a minute where there are tenants', () => {
    expect(defaultTtlFor(false)).toBe(3600)
    expect(defaultTtlFor(true)).toBe(60)
  })

  it('applies the shape it finds at boot', () => {
    withTenancy(false)
    expect(configureCache({ enabled: true }).ttl).toBe(3600)

    withTenancy(true)
    // The store is per process: an invalidation reaches one instance, and the TTL is what
    // bounds how long the others stay behind.
    expect(configureCache({ enabled: true }).ttl).toBe(60)
  })

  it('never overrides a number the consumer wrote', () => {
    withTenancy(true)
    expect(configureCache({ enabled: true, ttl: 900 }).ttl).toBe(900)
    expect(cacheStats().ttl).toBe(900)
  })
})

describe('util/cache · the LRU cap is a bound on memory (T-9.4)', () => {
  afterEach(() => {
    ;(global as any).config = undefined
  })

  it('ships the cap the bench confirmed', () => {
    withTenancy(false)
    // 1000 entries cost between 4.3 MB and 16.3 MB depending on the page shape (docs/TUNING.md).
    // The number is asserted here so it cannot drift away from the measurement that justifies it.
    expect(configureCache({ enabled: true }).maxEntries).toBe(1000)
  })

  it('evicts the least-recently-used entry, not the one written first', () => {
    withTenancy(false)
    configureCache({ enabled: true, maxEntries: 3 })
    cacheSet('orders::control::u|admin::GET /1', 'one')
    cacheSet('orders::control::u|admin::GET /2', 'two')
    cacheSet('orders::control::u|admin::GET /3', 'three')

    // Reading the first entry makes it the most recently used, so the next write must not be
    // what evicts it: that is the whole difference between an LRU and a queue.
    expect(cacheGet('orders::control::u|admin::GET /1')).toBe('one')
    cacheSet('orders::control::u|admin::GET /4', 'four')

    expect(cacheGet('orders::control::u|admin::GET /1')).toBe('one')
    expect(cacheGet('orders::control::u|admin::GET /2')).toBe(undefined)
    expect(cacheStats().size).toBe(3)
  })
})
