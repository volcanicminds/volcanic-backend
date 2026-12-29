/* eslint-disable @typescript-eslint/no-explicit-any */
//
// What a request gets from the data layer, and where it gives it back.
//
// The property under test is not "the hooks run" but "the release happens exactly once,
// whoever gets there first". A single owner is only worth claiming if a test says a second
// caller changes nothing.
//
import { expect } from 'expect'
import fastify from 'fastify'
import fs from 'fs'
import net from 'net'
import os from 'os'
import path from 'path'
import { PassThrough } from 'stream'
import { controllerHandler } from '../../lib/loader/router.js'
import { apply, openTenantContext, whileHandling } from '../../lib/loader/tenant.js'
import { dataContext, NoDataContextError } from '../../lib/util/tenancy.js'

;(global as any).log = {}

/** Work that says when it is reached, and waits to be let on. */
function gate() {
  let reached!: () => void
  let open!: () => void
  const started = new Promise<void>((resolve) => (reached = resolve))
  const opened = new Promise<void>((resolve) => (open = resolve))
  return { started, opened, reached, open }
}

/** Long enough for a closed connection, and what follows it, to be seen by the server. */
const settling = () => new Promise((resolve) => setTimeout(resolve, 60))

/** Sends a request on a connection of its own, and answers how its client leaves. `cut` sends half a body, `body` a whole one. */
async function calling(
  server: any,
  line: string,
  { cut = false, body: whole }: { cut?: boolean; body?: string } = {}
): Promise<() => Promise<unknown>> {
  if (!server.server.listening) await server.listen({ port: 0, host: '127.0.0.1' })
  const socket = net.connect(server.server.address().port, '127.0.0.1')
  socket.on('error', () => {})
  const sent = (length: number, text: string) => `content-type: application/json\r\ncontent-length: ${length}\r\n\r\n${text}`
  const body = cut ? sent(50, '{"half":') : whole === undefined ? '\r\n' : sent(whole.length, whole)
  socket.write(`${line} HTTP/1.1\r\nhost: probe\r\n${body}`)
  await settling()
  return async () => {
    socket.destroy()
    return await settling()
  }
}

/** A data layer reduced to what the core is allowed to know: two handles and a release. */
function fakeProvider() {
  const releases: Array<{ requestId: string; error?: string }> = []
  const opened: string[] = []
  return {
    releases,
    opened,
    control: () => ({ kind: 'control' }) as any,
    tenant: async (row: any, scope?: any) => {
      opened.push(`${row.id}@${scope?.requestId ?? 'no-scope'}`)
      return { kind: 'tenant', tenantId: row.id } as any
    },
    releaseRequestScope: async (scope: any, error?: Error) => {
      releases.push({ requestId: scope.requestId, error: error?.message })
    },
    shutdown: async () => {}
  }
}

async function serverWith(provider: any, config?: any) {
  ;(global as any).config = { options: config ?? {} }
  const server: any = fastify()
  server.decorate('provider', provider)
  await apply(server)
  return server
}

describe('loader/tenant · the request data context (T-3.1)', () => {
  afterEach(() => {
    ;(global as any).config = undefined
  })

  it('gives every request the control plane, tenants or not', async () => {
    const provider = fakeProvider()
    const server = await serverWith(provider)
    let seen: any = null
    server.get('/x', async (req: any) => {
      seen = { control: req.control, scope: req.dataScope }
      return { ok: true }
    })

    const res = await server.inject({ method: 'GET', url: '/x' })
    expect(res.statusCode).toBe(200)
    expect(seen.control.kind).toBe('control')
    expect(seen.scope.requestId).toBeTruthy()
    await server.close()
  })

  it('releases the scope once, after the response', async () => {
    const provider = fakeProvider()
    const server = await serverWith(provider)
    server.get('/x', async () => ({ ok: true }))

    await server.inject({ method: 'GET', url: '/x' })
    await server.inject({ method: 'GET', url: '/x' })

    expect(provider.releases.length).toBe(2)
    expect(provider.releases[0].requestId).not.toBe(provider.releases[1].requestId)
    expect(provider.releases.every((r) => r.error === undefined)).toBe(true)
    await server.close()
  })

  it('releases with an error when the client goes away mid-flight', async () => {
    // A real socket, because this is the one path `inject` cannot show: Fastify may never
    // run onResponse for a request nobody is listening to any more, and the connection
    // must still be given back, marked, so a pool destroys it instead of reusing it.
    const provider = fakeProvider()
    const server = await serverWith(provider)

    let scopeSeen: any = null
    const work = gate()
    server.get('/slow', async (req: any) => {
      scopeSeen = req.dataScope
      work.reached()
      await work.opened
      return { ok: true }
    })

    const leave = await calling(server, 'GET /slow')
    await work.started
    await leave()
    work.open()
    await settling()

    expect(scopeSeen).not.toBe(null)
    expect(provider.releases.length).toBe(1)
    expect(provider.releases[0].requestId).toBe(scopeSeen.requestId)
    expect(provider.releases[0].error).toBe('Client aborted the request')
    await server.close()
  })

  it('marks a scope spent, so a second release finds nothing to give back', async () => {
    const provider = fakeProvider()
    const server = await serverWith(provider)
    let scope: any = null
    server.get('/x', async (req: any) => {
      scope = req.dataScope
      return { ok: true }
    })

    await server.inject({ method: 'GET', url: '/x' })
    expect(provider.releases.length).toBe(1)
    // The flag is the loader's, not the adapter's: whoever gets here first spends it.
    expect(scope.released).toBe(true)
    await server.close()
  })

  it('carries the request scope into the container it opens', async () => {
    const provider = fakeProvider()
    const server = await serverWith(provider)
    server.get('/x', { config: { tenantContext: false } }, async (req: any) => {
      await openTenantContext(req, { id: 'acme-id', slug: 'acme', status: 'active', locator: 'tenant_acme' } as any)
      return { tenant: (req.tenant as any).tenantId }
    })

    const res = await server.inject({ method: 'GET', url: '/x' })
    expect(JSON.parse(res.body).tenant).toBe('acme-id')
    // The container knows WHICH request is holding it: that is what the LRU consults
    // before closing one, and what the release gives back.
    expect(provider.opened[0]).toMatch(/^acme-id@.+/)
    expect(provider.opened[0]).not.toContain('no-scope')
    await server.close()
  })

  it('refuses a tenant request when nothing can resolve tenants (fail-closed)', async () => {
    const provider = fakeProvider()
    const server = await serverWith(provider, { tenants: { strategy: 'schema', engine: 'postgres' } })
    server.decorate('tenantManager', { isImplemented: () => false })
    server.get('/x', { config: { tenantContext: true } }, async () => ({ ok: true }))

    // Tenancy declared and no way to honour it: the request is refused, never served on
    // the control plane by omission.
    const res = await server.inject({ method: 'GET', url: '/x' })
    expect(res.statusCode).toBe(503)
    expect(JSON.parse(res.body).code).toBe('TENANCY_NOT_AVAILABLE')
    // Refused, but the scope it took is still given back: a rejected request is a request.
    expect(provider.releases.length).toBe(1)
    await server.close()
  })

  it('does nothing at all without a data layer', async () => {
    ;(global as any).config = { options: {} }
    const server: any = fastify()
    await apply(server)
    server.get('/x', async (req: any) => ({ control: req.control ?? null, scope: req.dataScope ?? null }))

    const res = await server.inject({ method: 'GET', url: '/x' })
    expect(JSON.parse(res.body)).toEqual({ control: null, scope: null })
    await server.close()
  })
})

//
// The scope of a request whose client leaves, over a real connection and through the handler the
// router mounts: a client that goes away stops neither the hooks nor the handler, so the container
// is theirs until they are done.
//
describe('loader/tenant · a scope goes back when the response and the work are both over', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volcanic-data-scope-'))
  const controller = path.join(dir, 'probe')
  fs.writeFileSync(
    controller + '.js',
    [
      'export async function run(req, reply) { return await globalThis.__probe(req, reply) }',
      'export function sync(req, reply) { globalThis.__probe(req, reply) }'
    ].join('\n')
  )
  let provider: ReturnType<typeof fakeProvider>
  let server: any

  beforeEach(async () => {
    provider = fakeProvider()
    server = await serverWith(provider)
  })

  afterEach(async () => {
    await server.close()
    delete (global as any).__probe
    ;(global as any).config = undefined
  })

  after(() => fs.rmSync(dir, { recursive: true, force: true }))

  it('keeps the scope of a handler that goes on after its client left, until it settles', async () => {
    const work = gate()
    ;(global as any).__probe = async () => {
      work.reached()
      await work.opened
      return { ok: true }
    }
    server.get('/slow', await controllerHandler(controller, 'run'))

    const leave = await calling(server, 'GET /slow')
    await work.started
    await leave()
    expect(provider.releases).toEqual([])
    work.open()
    await settling()
    expect(provider.releases.map((r) => r.error)).toEqual(['Client aborted the request'])
  })

  it('gives it back after a handler that fails with nobody listening', async () => {
    const work = gate()
    ;(global as any).__probe = async () => {
      work.reached()
      await work.opened
      throw new Error('the work failed')
    }
    server.get('/slow', await controllerHandler(controller, 'run'))

    const leave = await calling(server, 'GET /slow')
    await work.started
    await leave()
    expect(provider.releases).toEqual([])
    work.open()
    await settling()
    expect(provider.releases.length).toBe(1)
  })

  it('keeps it through a preHandler whose client left, for the handler that follows', async () => {
    const hook = gate()
    const work = gate()
    ;(global as any).__probe = async () => {
      work.reached()
      await work.opened
      return { ok: true }
    }
    const preHandler = async () => {
      hook.reached()
      await hook.opened
    }
    server.get('/slow', { preHandler }, await controllerHandler(controller, 'run'))

    const leave = await calling(server, 'GET /slow')
    await hook.started
    await leave()
    expect(provider.releases).toEqual([])
    hook.open()
    await work.started
    expect(provider.releases).toEqual([])
    work.open()
    await settling()
    expect(provider.releases.length).toBe(1)
  })

  it('gives back the scope of a request that a hook answers, its client there or not', async () => {
    const hook = gate()
    let handled = false
    ;(global as any).__probe = async () => (handled = true)
    const preHandler = async (_req: any, reply: any) => {
      hook.reached()
      await hook.opened
      return reply.code(403).send({ refused: true })
    }
    server.get('/refused', { preHandler }, await controllerHandler(controller, 'run'))

    const leave = await calling(server, 'GET /refused')
    await hook.started
    await leave()
    expect(provider.releases).toEqual([])
    hook.open()
    await settling()
    expect(provider.releases.length).toBe(1)

    expect((await server.inject({ method: 'GET', url: '/refused' })).statusCode).toBe(403)
    expect(provider.releases.length).toBe(2)
    expect(handled).toBe(false)
  })

  it('gives back the scope of a request whose client left before its body was whole', async () => {
    const hook = gate()
    let handled = false
    ;(global as any).__probe = async () => (handled = true)
    server.post('/body', await controllerHandler(controller, 'run'))
    server.post(
      '/body-late',
      {
        onRequest: async () => {
          hook.reached()
          await hook.opened
        }
      },
      await controllerHandler(controller, 'run')
    )

    // Left while the body was being read.
    await (await calling(server, 'POST /body', { cut: true }))()
    expect(provider.releases.length).toBe(1)

    // Left during a hook that comes before it: Fastify then waits for a body that never comes.
    const leave = await calling(server, 'POST /body-late', { cut: true })
    await hook.started
    await leave()
    expect(provider.releases.length).toBe(1)
    hook.open()
    await settling()
    expect(provider.releases.length).toBe(2)
    expect(handled).toBe(false)
  })

  it('gives back the scope of a client that left before its body was read, though it had sent it whole', async () => {
    const hook = gate()
    let handled = 0
    ;(global as any).__probe = async () => (handled++, { ok: true })
    const run = await controllerHandler(controller, 'run')
    const onRequest = async () => {
      hook.reached()
      await hook.opened
    }
    server.post('/late', { onRequest }, run)
    // A hook that throws once its client has gone answers nobody.
    const preParsing = async () => {
      throw new Error('refused')
    }
    server.post('/late-throws', { onRequest, preParsing }, run)

    const leaves = [
      await calling(server, 'POST /late', { body: '{"whole":true}' }),
      await calling(server, 'POST /late', { body: '' }),
      await calling(server, 'POST /late-throws', { body: '{"whole":true}' })
    ]
    await hook.started
    for (const leave of leaves) await leave()
    expect(provider.releases).toEqual([])
    hook.open()
    await settling()
    expect(provider.releases.map((r) => r.error)).toEqual(Array(3).fill('Client aborted the request'))
    expect(handled).toBe(0)
  })

  it('starts no handler on a body that is cut, where the route takes it unread, and keeps the scope of the hook before it', async () => {
    const hook = gate()
    let handled = false
    const refused: string[] = []
    // As the upload endpoint: no parser waits for the body, so a cut one does not stop the request.
    server.addContentTypeParser('*', (_req: any, _payload: any, done: any) => done(null))
    server.removeContentTypeParser('application/json')
    server.addHook('onError', async (_req: any, _reply: any, error: any) => void refused.push(error.code))
    server.post(
      '/raw',
      {
        preHandler: async () => {
          hook.reached()
          await hook.opened
        }
      },
      async (req: any) => await whileHandling(req, async () => (handled = true))
    )

    const leave = await calling(server, 'POST /raw', { cut: true })
    await hook.started
    await leave()
    expect(provider.releases).toEqual([])
    hook.open()
    await settling()
    expect(refused).toEqual(['REQUEST_ABANDONED'])
    expect([handled, provider.releases.length]).toEqual([false, 1])
  })

  it('keeps the scope of an answer still being written, once its handler has settled', async () => {
    const answer = new PassThrough()
    ;(global as any).__probe = async () => answer
    server.get('/stream', await controllerHandler(controller, 'run'))

    const leave = await calling(server, 'GET /stream')
    answer.write('half')
    await settling()
    expect(provider.releases).toEqual([])
    answer.end()
    await settling()
    expect(provider.releases.map((r) => r.error)).toEqual([undefined])
    await leave()
    expect(provider.releases.length).toBe(1)
  })

  it('keeps the scope of a handler that never settles', async () => {
    const work = gate()
    ;(global as any).__probe = async (_req: any, reply: any) => {
      void reply.send({ ok: true })
      work.reached()
      await work.opened
    }
    server.get('/stuck', await controllerHandler(controller, 'run'))

    expect((await server.inject({ method: 'GET', url: '/stuck' })).statusCode).toBe(200)
    await settling()
    expect(provider.releases).toEqual([])
    work.open()
    await settling()
    expect(provider.releases.length).toBe(1)
  })

  it('counts a sync handler that returns nothing as over with its response', async () => {
    const work = gate()
    ;(global as any).__probe = (_req: any, reply: any) => {
      work.reached()
      void work.opened.then(() => reply.send({ ok: true }))
    }
    server.get('/sync', await controllerHandler(controller, 'sync'))

    const answer = server.inject({ method: 'GET', url: '/sync' })
    await work.started
    expect(provider.releases).toEqual([])
    work.open()
    expect((await answer).json()).toEqual({ ok: true })
    expect(provider.releases.length).toBe(1)
  })
})

//
// The rule as a function: the control plane is what a route ASKS for, never what it gets
// because its tenant went missing. `dataContext` is pure, so the rule is stated here without a
// server: the shape of the request is the whole input.
//
describe('util/tenancy · which handle a call gets (T-3.3)', () => {
  const CONTROL: any = { kind: 'control' }
  const TENANT: any = { kind: 'tenant', tenantId: 'acme-id' }
  const req = (over: any): any => ({ method: 'GET', url: '/x', ...over })
  const withTenancy = (on: boolean) => {
    ;(global as any).config = { options: { tenants: on ? { strategy: 'schema', engine: 'postgres' } : null } }
  }

  afterEach(() => {
    ;(global as any).config = undefined
  })

  it('gives a tenant route its container', () => {
    withTenancy(true)
    expect(dataContext(req({ control: CONTROL, tenant: TENANT }))).toBe(TENANT)
  })

  it('refuses to substitute the control plane when the container is missing', () => {
    withTenancy(true)
    // A fallback such as `req.db ?? global.connection.manager` would let a request that lost
    // its context read whatever the pool handed over.
    expect(() => dataContext(req({ control: CONTROL }))).toThrow(NoDataContextError)
    try {
      dataContext(req({ control: CONTROL }))
    } catch (e: any) {
      expect(e.code).toBe('NO_DATA_CONTEXT')
      expect(e.message).toContain('scope: control')
    }
  })

  it('gives the control plane to a route that declared it, even with tenants configured', () => {
    withTenancy(true)
    const declared = req({ control: CONTROL, routeOptions: { config: { tenantContext: false } } })
    expect(dataContext(declared)).toBe(CONTROL)
  })

  it('gives the control plane to every route of a single-tenant deployment', () => {
    withTenancy(false)
    expect(dataContext(req({ control: CONTROL }))).toBe(CONTROL)
  })

  it('refuses when there is no data layer at all', () => {
    withTenancy(false)
    expect(() => dataContext(req({}))).toThrow(NoDataContextError)
  })

  //
  // The rule above is only worth having if the applications on top of the framework can obey
  // it, so `dataContext` is exported: a consuming project that writes the choice again by hand
  // reaches for the shortest form, `req.tenant ?? req.control`, which is the one case the
  // function refuses. The assertion is on the PUBLIC entry on purpose, because what a consumer
  // imports is what has to hold.
  //
  it('is exported from the package entry, and the export obeys invariant 3', async () => {
    const publicApi: any = await import('../../index.js')
    expect(typeof publicApi.dataContext).toBe('function')
    expect(typeof publicApi.NoDataContextError).toBe('function')

    // The same three cases as above, through the door a consumer actually opens.
    withTenancy(true)
    expect(publicApi.dataContext(req({ control: CONTROL, tenant: TENANT }))).toBe(TENANT)
    expect(() => publicApi.dataContext(req({ control: CONTROL }))).toThrow(publicApi.NoDataContextError)
    withTenancy(false)
    expect(publicApi.dataContext(req({ control: CONTROL }))).toBe(CONTROL)
  })
})
