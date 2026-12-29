/* eslint-disable @typescript-eslint/no-explicit-any */
//
// What the tenant and export routes accept at the edge, read from the real route files and the real
// schemas: the fields of an update, the length of a name that becomes a container's, and the limits
// on the calls that are worth repeating to somebody who should not make them.
//
import { expect } from 'expect'
import fastify from 'fastify'
import * as schemas from '../../lib/schemas/tenant.js'
import { LOCATOR_MAX_LENGTH, SLUG_MAX_LENGTH, isUsableSlug, locatorFor } from '../../lib/util/tenantLocator.js'

async function routesOf(dir: string): Promise<any[]> {
  const saved = (global as any).config
  // The files decide at import time whether they are on: the config comes before the module.
  ;(global as any).config = { options: { tenants: { strategy: 'schema' } } }
  try {
    return (await import(`../../lib/api/${dir}/routes.js?contracts=${Date.now()}`)).default.routes
  } finally {
    ;(global as any).config = saved
  }
}

const find = (routes: any[], method: string, path: string) => routes.find((r) => r.method === method && r.path === path)

/** A server that answers with the body it received, behind the body schema a route names. */
async function echo(route: any) {
  const server = fastify()
  for (const schema of Object.values(schemas) as any[]) if (schema.$id) server.addSchema(schema)
  server.route({ method: route.method, url: '/', schema: { body: route.config.body }, handler: async (req) => ({ received: req.body }) })
  await server.ready()
  return {
    send: async (payload: any) => {
      const res = await server.inject({ method: route.method, url: '/', payload })
      return [res.statusCode, res.statusCode === 200 ? res.json().received : res.json().message]
    },
    close: () => server.close()
  }
}

describe('tenants · the fields an update takes (§6)', () => {
  it('takes the name and the configuration, and answers 400 to any other field', async () => {
    const { send, close } = await echo(find(await routesOf('tenants'), 'PUT', '/:id'))
    const allowed = { name: 'Acme', config: { brand: 'blue' } }
    expect(await send(allowed)).toEqual([200, allowed])
    // Refused and not dropped: a 200 to a field that changed nothing reads as a change made.
    for (const field of ['status', 'slug', 'locator', 'id', 'schemaVersion', 'movedTo', 'deletedAt', 'strategy', 'engine', 'invented']) {
      expect([field, (await send({ ...allowed, [field]: 'x' }))[0]]).toEqual([field, 400])
    }
    await close()
  })
})

describe('tenants · a slug that names a container', () => {
  it('is at most as long as the name it becomes can hold, at creation and at a restore', async () => {
    expect(locatorFor('a'.repeat(SLUG_MAX_LENGTH))).toHaveLength(LOCATOR_MAX_LENGTH)

    const routes = await routesOf('tenants')
    const bodies: [string, any][] = [
      ['/', { name: 'Acme', admin: { email: 'a@acme.test', password: 'x' } }],
      ['/import', { package: 'acme-1', founderPassword: 'x' }]
    ]
    for (const [path, body] of bodies) {
      const { send, close } = await echo(find(routes, 'POST', path))
      expect((await send({ ...body, slug: 'a'.repeat(SLUG_MAX_LENGTH) }))[0]).toBe(200)
      expect((await send({ ...body, slug: 'a'.repeat(SLUG_MAX_LENGTH + 1) }))[0]).toBe(400)
      expect((await send({ ...body, locator: 'a'.repeat(LOCATOR_MAX_LENGTH + 1) }))[0]).toBe(400)
      await close()
    }
    // A slug read from a package went through neither schema.
    expect(['acme', 'a'.repeat(SLUG_MAX_LENGTH + 1), 'Acme', '', 'a b'].map(isUsableSlug)).toEqual([true, false, false, false, false])
  })
})

describe('tenants · the calls that are limited per address', () => {
  it('limits both phases of a destruction, and the lists of the packages', async () => {
    const tenants = await routesOf('tenants')
    for (const route of [find(tenants, 'POST', '/:id/destruction-request'), find(tenants, 'DELETE', '/:id/data')]) {
      expect(route.rateLimit).toEqual({ max: 10, timeWindow: 60_000 })
    }
    for (const route of [find(tenants, 'GET', '/:id/exports'), find(await routesOf('exports'), 'GET', '/')]) {
      expect(route.rateLimit?.max).toBeGreaterThan(0)
      expect(route.roles).not.toContain('public')
    }
  })
})
