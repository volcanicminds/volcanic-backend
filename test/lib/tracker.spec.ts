/* eslint-disable @typescript-eslint/no-explicit-any */
//
// The audit trail gets a context, and a failure is visible.
//
// The failure this guards against has three layers: a tracker that calls the manager with no
// context, a manager that refuses, and a tracker that turns the refusal into a log line while
// the request answers 200. A test that only checked "addChange was called" would pass on that
// code, so what is asserted here is WHICH CONTAINER the write went to and WHAT THE CALLER SEES
// when it cannot happen.
//
import { expect } from 'expect'
import fastify from 'fastify'
import { apply } from '../../lib/loader/tenant.js'
import { getData, getParams } from '../../lib/util/common.js'
import { isFieldChanged, TrackingError } from '../../lib/util/tracker.js'
import onSend from '../../lib/hooks/onSend.js'
import preHandler from '../../lib/hooks/preHandler.js'
import preSerialization from '../../lib/hooks/preSerialization.js'

;(global as any).log = {}

const CONTROL: any = { kind: 'control' }
const ACME: any = { id: 'id-acme', slug: 'acme', status: 'active', locator: 'tenant_acme' }
const HEADER = 'x-tenant-id'

/** Records the handle every tracking call received: that is the whole point of the task. */
function fakeTracking(over: any = {}) {
  const calls: any = { retrieve: [], added: [] }
  return {
    calls,
    isImplemented: () => true,
    retrieveBy: async (ctx: any, entityName: string, entityId: string) => {
      calls.retrieve.push({ ctx, entityName, entityId })
      if (over.retrieveThrows) throw new Error('cannot read the previous state')
      return (typeof over.baseline === 'function' ? over.baseline(entityId) : over.baseline) ?? null
    },
    sensitiveFields: async (_ctx: any, entityName?: string) => (entityName ? ['password'] : ['password', 'pairingCodeHash']),
    addChange: async (ctx: any, change: any) => {
      calls.added.push({ ctx, change })
      if (over.addThrows) throw new Error('relation "change_log" does not exist')
      return { id: 'change-1' }
    },
    ...(over.isImplemented === false ? { isImplemented: () => false } : {})
  }
}

async function serverWith(opts: any = {}) {
  ;(global as any).config = { options: { tenants: opts.tenants ?? null } }
  ;(global as any).tracking = {
    'PUT::/widgets/:id': { enable: true, method: 'PUT', path: '/widgets/:id', entity: 'widget', primaryKey: 'id' },
    ...opts.tracked
  }
  ;(global as any).trackingConfig = { primaryKey: 'id', ...(opts.trackingConfig ?? {}) }

  const provider = {
    control: async () => CONTROL,
    tenant: async (row: any) => ({ kind: 'tenant', tenantId: row.id }) as any,
    releaseRequestScope: async () => {},
    shutdown: async () => {}
  }

  const server: any = fastify()
  server.decorate('provider', provider)
  server.decorate('tenantManager', {
    isImplemented: () => true,
    getTenantBySlug: async (_c: any, slug: string) => (slug === ACME.slug ? ACME : null),
    getTenant: async (_c: any, id: string) => (id === ACME.id ? ACME : null)
  })
  server.decorate('trackingManager', opts.trackingManager ?? fakeTracking())

  await apply(server)
  // What lib/hooks/onRequest.ts does for every request: closures, evaluated later, when the
  // body has actually been parsed.
  server.addHook('onRequest', async (req: any) => {
    req.data = () => getData(req)
    req.parameters = () => getParams(req)
  })
  server.addHook('preHandler', preHandler)
  server.addHook('preSerialization', preSerialization)
  server.addHook('onSend', onSend)

  server.put(
    '/widgets/:id',
    { config: { tenantContext: true, ...(opts.routeTracking ? { tracking: opts.routeTracking } : {}) } },
    async (req: any, reply: any) => {
      if (opts.failHandler) return reply.code(400).send({ statusCode: 400, error: 'Bad Request' })
      return { id: req.params.id, name: req.body?.name }
    }
  )

  return server
}

const put = (server: any, headers: any = {}) =>
  server.inject({ method: 'PUT', url: '/widgets/w1', headers, payload: { name: 'new' } })

const MULTI = { strategy: 'schema', engine: 'postgres', resolver: 'header', headerKey: HEADER }

describe('util/tracker · the audit trail gets a context (T-3.5)', () => {
  afterEach(() => {
    ;(global as any).config = undefined
    ;(global as any).tracking = undefined
    ;(global as any).trackingConfig = undefined
  })

  it('writes the change inside the tenant container, not the control plane', async () => {
    const tracking = fakeTracking({ baseline: { id: 'w1', name: 'old' } })
    const server = await serverWith({ tenants: MULTI, trackingManager: tracking })

    const res = await put(server, { [HEADER]: 'acme' })
    expect(res.statusCode).toBe(200)

    // The one assertion that matters: an empty array here is a change lost with nothing said.
    expect(tracking.calls.added.length).toBe(1)
    const { ctx, change } = tracking.calls.added[0]
    expect(ctx.kind).toBe('tenant')
    expect(ctx.tenantId).toBe('id-acme')
    expect(change.entityName).toBe('widget')
    expect(change.entityId).toBe('w1')
    expect(change.status).toBe('update')
    expect(change.contents).toEqual([{ key: 'name', old: 'old', new: 'new' }])

    // The baseline was read from the same container, before the handler ran.
    expect(tracking.calls.retrieve[0].ctx.tenantId).toBe('id-acme')
    await server.close()
  })

  it('writes to the control plane when the deployment has no tenants', async () => {
    const tracking = fakeTracking()
    const server = await serverWith({ trackingManager: tracking })

    await put(server)
    expect(tracking.calls.added[0].ctx).toBe(CONTROL)
    await server.close()
  })

  it('records what a field became when there is no baseline, and does not invent the old value', async () => {
    // A consumer's own entity: the framework cannot reach the table, so `retrieveBy`
    // answers null. Writing `old: undefined` as if the field had been empty would be a
    // false audit record.
    const tracking = fakeTracking({ baseline: null })
    const server = await serverWith({ tenants: MULTI, trackingManager: tracking })

    await put(server, { [HEADER]: 'acme' })
    expect(tracking.calls.added[0].change.contents).toEqual([{ key: 'name', new: 'new' }])
    expect('old' in tracking.calls.added[0].change.contents[0]).toBe(false)
    await server.close()
  })

  it('does not record anything for a request that failed', async () => {
    const tracking = fakeTracking()
    const server = await serverWith({ tenants: MULTI, trackingManager: tracking, failHandler: true })

    const res = await put(server, { [HEADER]: 'acme' })
    expect(res.statusCode).toBe(400)
    expect(tracking.calls.added.length).toBe(0)
    await server.close()
  })
})

/** One request through a tracked route that answers `answer`, and what the trail holds after it. */
async function changeOf(method: string, answer: (req: any, reply: any) => unknown, opts: any = {}) {
  const url = opts.url ?? '/things/:id'
  const tracking = fakeTracking(opts)
  const server = await serverWith({
    trackingManager: tracking,
    tracked: { [`${method}::${url}`]: { enable: true, method, path: url, entity: 'thing', primaryKey: 'id', fields: opts.fields } }
  })
  server.route({ method, url, config: opts.config ?? {}, handler: async (req: any, reply: any) => answer(req, reply) })
  const res = await server.inject({ method, url: opts.call ?? '/things/w1', payload: opts.payload })
  await server.close()
  return { res, added: tracking.calls.added.map((a: any) => a.change), read: tracking.calls.retrieve.map((r: any) => r.entityId) }
}

describe('util/tracker · what a change says', () => {
  afterEach(() => {
    ;(global as any).config = undefined
    ;(global as any).tracking = undefined
    ;(global as any).trackingConfig = undefined
  })

  it('sees a change inside an array, a JSON value and a date, and none where there is none', () => {
    ;(global as any).trackingConfig = { primaryKey: 'id' }
    for (const [before, after, changed] of [
      [['public'], ['public', 'admin'], true],
      [['admin'], [], true],
      [['admin'], ['admin'], false],
      [{ plan: 'free' }, { plan: 'pro' }, true],
      [{ a: { b: [1, 2] } }, { a: { b: [1, 2] } }, false],
      [new Date(1000), new Date(1000), false],
      [new Date(1000), '1970-01-01T00:00:01.000Z', false],
      [new Date(1000), new Date(2000), true],
      [null, undefined, false],
      [null, ['admin'], true],
      [{ plan: 'free' }, null, true]
    ] as const) {
      expect({ before, after, changed: isFieldChanged(before, after) }).toEqual({ before, after, changed })
    }
  })

  it('compares a related row by its id, whichever side carries the whole row', () => {
    ;(global as any).trackingConfig = { primaryKey: 'id' }
    expect(isFieldChanged({ id: 'c1', name: 'a' }, { id: 'c1', name: 'b' })).toBe(false)
    expect(isFieldChanged({ id: 'c1' }, { id: 'c2' })).toBe(true)
    expect(isFieldChanged('c1', { id: 'c1', name: 'a' })).toBe(false)
    expect(isFieldChanged({ id: 7 }, '7')).toBe(false)
    expect(isFieldChanged('c1', { id: 'c2' })).toBe(true)
  })

  it('records a role taken away and a role given', async () => {
    const { added } = await changeOf('PATCH', () => ({ id: 'w1', roles: ['admin'] }), { baseline: { id: 'w1', roles: ['public'] } })
    expect(added).toMatchObject([{ status: 'update', contents: [{ key: 'roles', old: ['public'], new: ['admin'] }] }])
  })

  it('takes the row from the URL, whatever the body, the query and the answer name', async () => {
    const rows: any = { w1: { id: 'w1', name: 'first' }, w2: { id: 'w2', name: 'second' } }
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      const { added, read } = await changeOf(method, () => ({ id: 'w2', name: 'changed' }), {
        call: '/things/w1?id=w2',
        payload: { id: 'w2', name: 'changed' },
        baseline: (id: string) => rows[id]
      })
      expect(read).toEqual(['w1'])
      expect(added.length).toBe(1)
      expect(added[0].entityId).toBe('w1')
      if (method !== 'DELETE') expect(added[0].contents).toEqual([{ key: 'name', old: 'first', new: 'changed' }])
    }
  })

  it('takes the row a create made from its answer', async () => {
    const { added, read } = await changeOf('POST', () => ({ id: 'w9', name: 'new' }), { url: '/things', call: '/things', payload: { id: 'w2' } })
    expect(read).toEqual([])
    expect(added).toMatchObject([{ status: 'create', entityId: 'w9', contents: [{ key: 'name', new: 'new' }] }])
  })

  it('never writes the value of a sensitive field, whatever `includes` says', async () => {
    // What a field carries inside is a row of another table, with secrets the entity does not declare.
    const related = (id: string) => ({ id, password: `hash-${id}`, pairingCodeHash: `hash-pairing-${id}` })
    const row = { id: 'w1', name: 'same', password: 'hash-old', owner: related('u1') }
    const answer = { id: 'w1', name: 'other', password: 'hash-new', owner: related('u2') }
    for (const fields of [undefined, { includes: ['name', 'password', 'owner'] }]) {
      const { added } = await changeOf('PUT', () => answer, { baseline: row, fields })
      expect(JSON.stringify(added)).not.toContain('hash-')
      // That it changed is worth knowing, and costs no value.
      expect(added[0].contents).toEqual([
        { key: 'name', old: 'same', new: 'other' },
        { key: 'password', redacted: true },
        { key: 'owner', old: { id: 'u1' }, new: { id: 'u2' } }
      ])
      const blind = await changeOf('PUT', () => answer, { fields })
      expect(blind.added[0].contents).toEqual([{ key: 'name', new: 'other' }, { key: 'owner', new: { id: 'u2' } }])
      const made = await changeOf('POST', () => answer, { url: '/things', call: '/things', fields })
      expect(made.added[0].contents).toEqual([{ key: 'name', new: 'other' }, { key: 'owner', new: { id: 'u2' } }])
    }
  })

  it('writes exactly one row for a delete, whatever the handler answers', async () => {
    const answers: Record<string, (req: any, reply: any) => unknown> = {
      'a 204': (_req, reply) => reply.code(204).send(),
      'true': () => true,
      'a number': () => 1,
      'null': () => null,
      'a string': () => 'deleted',
      'an object': () => ({ ok: true }),
      'an array': () => ['w1'],
      'a buffer': () => Buffer.from('deleted')
    }
    for (const [name, answer] of Object.entries(answers)) {
      const { res, added } = await changeOf('DELETE', answer)
      expect({ name, status: res.statusCode, added }).toMatchObject({
        name,
        status: name === 'a 204' ? 204 : 200,
        added: [{ status: 'delete', entityId: 'w1', contents: [] }]
      })
      expect(added.length).toBe(1)
    }
  })

  it('fails a 204 whose deletion cannot be recorded, and lets a refused one be', async () => {
    const lost = await changeOf('DELETE', (_req, reply) => reply.code(204).send(), { addThrows: true })
    expect(lost.res.statusCode).toBe(500)
    expect(lost.added.length).toBe(1)
    const refused = await changeOf('DELETE', (_req, reply) => reply.code(409).send('no'))
    expect(refused.res.statusCode).toBe(409)
    expect(refused.added).toEqual([])
  })

  it('does not fail an update that answers no object', async () => {
    for (const answer of [(_: any, reply: any) => reply.code(204).send(), () => true, () => 'ok']) {
      const { res, added } = await changeOf('PUT', answer, { baseline: { id: 'w1', name: 'old' } })
      expect(res.statusCode).toBeLessThan(300)
      expect(added).toEqual([])
    }
  })
})

describe('util/tracker · what happens when it cannot be written (T-3.5)', () => {
  afterEach(() => {
    ;(global as any).config = undefined
    ;(global as any).tracking = undefined
    ;(global as any).trackingConfig = undefined
  })

  it('carries a code the caller can act on', () => {
    const e = new TrackingError('writing the change', new Error('boom'))
    expect(e.code).toBe('TRACKING_FAILED')
    expect(e.statusCode).toBe(500)
  })

  it('fails the request by default', async () => {
    const tracking = fakeTracking({ addThrows: true })
    const server = await serverWith({ tenants: MULTI, trackingManager: tracking })

    const res = await put(server, { [HEADER]: 'acme' })
    // Strict is the default on purpose: an untracked write on a system that promises an
    // audit trail is worse than a visible error.
    expect(res.statusCode).toBe(500)
    expect(JSON.parse(res.body).message).toMatch(/strict mode/)
    await server.close()
  })

  it('lets the response through when the route says the trail is accessory', async () => {
    const tracking = fakeTracking({ addThrows: true })
    const server = await serverWith({
      tenants: MULTI,
      trackingManager: tracking,
      routeTracking: { strict: false }
    })

    const res = await put(server, { [HEADER]: 'acme' })
    expect(res.statusCode).toBe(200)
    expect(tracking.calls.added.length).toBe(1)
    await server.close()
  })

  it('honours the deployment default, and the route still wins over it', async () => {
    const lenient = await serverWith({
      tenants: MULTI,
      trackingManager: fakeTracking({ addThrows: true }),
      trackingConfig: { strict: false }
    })
    expect((await put(lenient, { [HEADER]: 'acme' })).statusCode).toBe(200)
    await lenient.close()

    const overridden = await serverWith({
      tenants: MULTI,
      trackingManager: fakeTracking({ addThrows: true }),
      trackingConfig: { strict: false },
      routeTracking: { strict: true }
    })
    expect((await put(overridden, { [HEADER]: 'acme' })).statusCode).toBe(500)
    await overridden.close()
  })

  it('fails the request when even the baseline cannot be read', async () => {
    // A wrong diff is a wrong audit record, so the read is as strict as the write.
    const server = await serverWith({ tenants: MULTI, trackingManager: fakeTracking({ retrieveThrows: true }) })
    expect((await put(server, { [HEADER]: 'acme' })).statusCode).toBe(500)
    await server.close()
  })
})
