/* eslint-disable @typescript-eslint/no-explicit-any */
//
// What provisioning and exporting a container refuse.
//
// Four refusals. One of them guards the name: a container name SAVED raw and USED sanitised
// lets a registry row name a schema that does not exist, so a name that changes under
// sanitisation is refused rather than quietly adjusted, a rule whose whole value is that it fires.
//
import fs from 'fs'
import os from 'os'
import path from 'path'
import { expect } from 'expect'
import fastify from 'fastify'
import * as tenantsController from '../../lib/api/tenants/controller/tenants.js'
import { getBodyData, getData, getParams } from '../../lib/util/common.js'
import { buildAuthenticatorRegistry, createAuthenticatorRegistry } from '../../lib/auth/registry.js'
import { passwordAuthenticator } from '../../lib/auth/builtins.js'
import { tenantBodySchema, tenantUpdateBodySchema } from '../../lib/schemas/tenant.js'
import tenantRoutes from '../../lib/api/tenants/routes.js'
import { fakeGovernanceLog } from './fixtures/governanceLog.js'
import { fakeLock } from './fixtures/lock.js'
import { tenantLifecyclesOf } from '../../lib/util/tenantLifecycle.js'

;(global as any).log = {}

const { create, exportContainer } = tenantsController

const ACME: any = { id: 'id-acme', name: 'Acme', slug: 'acme', status: 'active', engine: 'postgres', locator: 'tenant_acme', schemaVersion: '0001_init' }

const made: string[] = []
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-provisioning-'))
  made.push(dir)
  return dir
}
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true })
})

async function build(over: any = {}) {
  const exports = over.exportDirectory ?? scratch()
  ;(global as any).config = { options: { tenants: { strategy: 'schema', engine: 'postgres' }, export_directory: exports } }

  const created: any[] = []

  const started: string[] = []
  const governance = fakeGovernanceLog()

  const server: any = fastify()
  // A build without one: what a consumer gets by passing no governance log manager.
  if (over.governance !== false) server.decorate('governanceLogManager', governance)
  server.decorate('tenantManager', {
    isImplemented: () => true,
    getTenant: async (_c: any, id: string) => (id === ACME.id ? ACME : null),
    getTenantBySlug: async (_c: any, slug: string) => (over.slugTaken && slug === 'acme' ? ACME : null),
    createTenant: async (_c: any, data: any) => {
      if (over.rowFails) throw new Error('the registry is gone')
      created.push(data)
      return { ...ACME, ...data }
    }
  })
  server.decorate('userManager', {
    isImplemented: () => true,
    createUser: async (_c: any, data: any, onCreated?: any) => {
      if (over.founderFails) throw new Error('the founder could not be written')
      started.push('founder')
      const row = { id: 'u1', ...data }
      if (onCreated) await onCreated('tx', row)
      return row
    }
  })
  server.decorate('onUserCreated', over.onUserCreated ?? null)
  if (over.mfa) server.decorate('mfaManager', { isImplemented: () => true })
  server.decorate('authFlowManager', { isImplemented: () => over.noFlowStore !== true })
  if (over.registry) server.decorate('authRegistry', over.registry)
  server.decorate('migrations', { apply: async () => '0001_init', version: async () => '0001_init' })
  server.decorate('provider', {
    strategy: over.strategy ?? 'schema',
    createContainer: async (tenant: any) => {
      if (over.containerTaken) return false
      started.push(`create ${tenant.locator}`)
      return true
    },
    dropContainer: async (locator: string) => void started.push(`drop ${locator}`),
    withContainer: async (locator: string, _id: string, fn: (handle: any) => Promise<unknown>) => await fn({ kind: 'tenant', locator }),
    withLock: fakeLock().withLock,
    // A data layer that cannot export: one injected without `exportContainer`.
    ...(over.canExport === false
      ? {}
      : {
          exportContainer: async (_t: any, request: any) => {
            started.push('export')
            fs.writeFileSync(request.target, 'dump')
            return { path: request.target, bytes: 4, schemaVersion: '0001_init', schema: 'vm_package', rowCounts: { user: 1 }, boundFunctions: [] }
          }
        })
  })
  if (over.lifecycles) server.decorate('tenantLifecycles', over.lifecycles)

  server.addHook('onRequest', async (req: any) => {
    req.data = () => getData(req)
    req.bodyData = () => getBodyData(req)
    req.parameters = () => getParams(req)
    req.control = { kind: 'control' }
    req.systemUser = { id: 'sys-1', email: 'root@system.test' }
  })

  // The route's body schema, mounted only where a test is about the edge.
  if (over.validated) server.addSchema(tenantBodySchema)
  const body = over.validated ? { schema: { body: { $ref: 'tenantBodySchema#' } } } : {}

  server.post('/tenants', { config: { tenantContext: false }, ...body }, create)
  server.post('/tenants/:id/exports', { config: { tenantContext: false } }, exportContainer)
  over.prepare?.(server)

  await server.ready()
  return { server, created, started, governance, exports }
}

const provision = (server: any, payload: any) => server.inject({ method: 'POST', url: '/tenants', payload })

describe('tenants · what an edit refuses', () => {
  it('answers 400 to a body that changes nothing, and to a field it does not write', async () => {
    const server: any = fastify()
    server.addSchema(tenantUpdateBodySchema)
    const { body } = (tenantRoutes.routes as any[]).find((route) => route.method === 'PUT' && route.path === '/:id').config
    server.put('/tenants/:id', { schema: { body } }, async () => ({ written: true }))
    const statuses: number[] = []
    for (const payload of [{}, { status: 'active' }, { name: 'Acme' }, { config: {} }]) {
      statuses.push((await server.inject({ method: 'PUT', url: '/tenants/id-acme', payload })).statusCode)
    }
    expect(statuses).toEqual([400, 400, 200, 200])
    await server.close()
  })
})

describe('tenants · where a route that writes reads its fields', () => {
  it('reads the body and never the query string, on every one of them', async () => {
    const merged: string[] = []
    const bodies: string[] = []
    const writing = (tenantRoutes.routes as any[]).filter((route) => route.method !== 'GET' && route.handler.startsWith('tenants.'))
    const { server } = await build({
      prepare: (server: any) => {
        for (const manager of ['impersonationManager', 'destructionManager']) server.decorate(manager, { isImplemented: () => true })
        // What a data layer that restores and destroys offers, so that no handler stops before it reads.
        Object.assign(server.provider, {
          containerExists: async () => true,
          inspectContainer: async () => ({}),
          restoreContainer: async () => ({}),
          whenIdle: async (_locator: string, _ms: number, work: () => Promise<unknown>) => await work()
        })
        Object.assign(server.tenantManager, { suspendTenant: async () => ACME, updateTenant: async () => ACME })
        server.decorate('tokenManager', { isImplemented: () => true, resetExternalId: async () => 'other' })
        for (const { method, path: url, handler } of writing) {
          const name = handler.slice('tenants.'.length)
          const preHandler = async (req: any) => {
            req.data = () => (merged.push(name), getData(req))
            req.bodyData = () => (bodies.push(name), getBodyData(req))
          }
          server.route({ method, url: `/every${url}`, config: { tenantContext: false }, preHandler, handler: (tenantsController as any)[name] })
        }
      }
    })
    const key = process.env.PACKAGE_SIGNING_KEY
    process.env.PACKAGE_SIGNING_KEY = 'provisioning-signing-key-0123456789'
    try {
      for (const { method, path: url } of writing) {
        await server.inject({ method, url: `/every${url.replace(':id', ACME.id)}?slug=acme&name=Acme&profile=operator&token=t&otp=1` })
      }
    } finally {
      if (key === undefined) delete process.env.PACKAGE_SIGNING_KEY
      else process.env.PACKAGE_SIGNING_KEY = key
    }
    expect(merged).toEqual([])
    // The others take the id of the address and no field at all.
    const fieldless = ['remove', 'destructionRequest', 'restore']
    expect(bodies).toEqual(writing.map((route) => route.handler.slice('tenants.'.length)).filter((name) => !fieldless.includes(name)))
    await server.close()
  })
})

describe('tenants · what provisioning refuses (T-9.5)', () => {
  after(() => {
    ;(global as any).config = undefined
  })

  it('refuses a container name that would not survive sanitisation, instead of adjusting it', async () => {
    const { server, created } = await build()

    for (const locator of ['Tenant-Acme', 'tenant acme', 'tenant";drop table user;--', 'tenant.acme']) {
      const res = await provision(server, {
        slug: 'acme',
        name: 'Acme',
        locator,
        admin: { email: 'admin@acme.test', password: 'Str0ng-passw0rd!' }
      })
      expect(res.statusCode).toBe(400)
      expect(JSON.parse(res.body).code).toBe('TENANT_LOCATOR_INVALID')
    }

    // Refusing and adjusting look the same from a happy path and differ exactly here: adjusting
    // writes one name and uses another.
    expect(created.length).toBe(0)
    await server.close()
  })

  it("records the deployment's strategy, and refuses a tenant that declares another (T-16.1)", async () => {
    const { server, created, started } = await build({ strategy: 'container' })
    const payload = { slug: 'acme', name: 'Acme', locator: 'tenant_acme', admin: { email: 'admin@acme.test', password: 'Str0ng-passw0rd!' } }

    const refused = await provision(server, { ...payload, strategy: 'schema' })
    expect(refused.statusCode).toBe(400)
    expect(JSON.parse(refused.body).code).toBe('TENANT_STRATEGY_MISMATCH')
    expect(started).toEqual([])

    // Silent on the strategy, the row still says how the container is kept: a database.
    expect((await provision(server, payload)).statusCode).toBe(201)
    expect(created.map((row) => row.strategy)).toEqual(['container'])
    await server.close()
  })

  it('provisions nothing and exports nothing without a governance log (F76)', async () => {
    const { server, created, started } = await build({ governance: false })
    const res = await provision(server, {
      slug: 'acme',
      name: 'Acme',
      locator: 'tenant_acme',
      admin: { email: 'admin@acme.test', password: 'Str0ng-passw0rd!' }
    })
    expect(res.statusCode).toBe(503)
    expect(JSON.parse(res.body).code).toBe('GOVERNANCE_LOG_NOT_AVAILABLE')

    const exported = await server.inject({ method: 'POST', url: `/tenants/${ACME.id}/exports`, payload: { profile: 'operator' } })
    expect(exported.statusCode).toBe(503)
    expect(JSON.parse(exported.body).code).toBe('GOVERNANCE_LOG_NOT_AVAILABLE')

    // Refused before the container: a container no row records is one nobody can account for.
    expect(created).toEqual([])
    expect(started).toEqual([])
    await server.close()
  })

  it('records the export as an intent before it starts, and its outcome after', async () => {
    const { server, started, governance, exports } = await build()
    const order: string[] = []
    const record = governance.record.bind(governance)
    governance.record = async (ctx, entry) => (order.push(`${entry.action} ${entry.outcome}`), record(ctx, entry))
    const before = started.length

    const res = await server.inject({ method: 'POST', url: `/tenants/${ACME.id}/exports`, payload: { profile: 'operator' } })
    expect(res.statusCode).toBe(200)
    expect(started.slice(before)).toEqual(['export'])
    expect(order).toEqual(['tenant.exported intent', 'tenant.exported success'])
    const answer = JSON.parse(res.body)
    // Named, never located: the path stays in the operator's log.
    expect(answer).toMatchObject({ package: expect.stringMatching(/^acme-0001_init-/), manifestSha256: expect.stringMatching(/^[0-9a-f]{64}$/) })
    expect(res.body).not.toContain(exports)
    const [intent, success] = governance.rows
    expect(success).toMatchObject({
      intentId: intent.id,
      tenantId: ACME.id,
      actorId: 'sys-1',
      actorKind: 'system_user',
      detail: {
        path: path.join(exports, answer.package),
        slot: 'control',
        package: answer.package,
        manifestSha256: answer.manifestSha256,
        bytes: 4,
        replaced: []
      }
    })
    await server.close()
  })

  it('does not start an export whose intent cannot be written', async () => {
    const { server, started, governance } = await build()
    governance.record = async () => {
      throw new Error('the control plane is gone')
    }
    const res = await server.inject({ method: 'POST', url: `/tenants/${ACME.id}/exports`, payload: { profile: 'operator' } })
    expect(res.statusCode).toBe(500)
    expect(started).toEqual([])
    await server.close()
  })

  it('accepts a name that is already what sanitisation would make it', async () => {
    const { server, created } = await build()
    const res = await provision(server, {
      slug: 'acme',
      name: 'Acme',
      locator: 'tenant_acme',
      admin: { email: 'admin@acme.test', password: 'Str0ng-passw0rd!' }
    })
    expect(res.statusCode).toBeLessThan(400)
    expect(created[0].locator).toBe('tenant_acme')
    await server.close()
  })

  it("runs the project's onUserCreated on the tenant's founder, as tenant and with no fields", async () => {
    const calls: any[] = []
    const onUserCreated = async (tx: any, user: any, context: any) => void calls.push({ tx, user, ...context })
    const { server } = await build({ onUserCreated })
    const res = await provision(server, { slug: 'acme', name: 'Acme', admin: { email: 'admin@acme.test', password: 'Str0ng-passw0rd!' } })
    expect(res.statusCode).toBeLessThan(400)
    expect(calls).toEqual([{ tx: 'tx', user: expect.objectContaining({ email: 'admin@acme.test', isFounder: true }), origin: 'tenant', fields: {} }])
    await server.close()
  })

  it("refuses a founder's password that fails the rule, before anything is provisioned", async () => {
    const { server, created, started } = await build({ validated: true })
    for (const password of ['weak', 'long-enough-but-plain', `Aa1!${'x'.repeat(69)}`]) {
      const res = await provision(server, { slug: 'acme', name: 'Acme', admin: { email: 'admin@acme.test', password } })
      expect([res.statusCode, JSON.parse(res.body).message]).toEqual([400, expect.stringContaining('admin.password not valid')])
    }
    expect({ created, started }).toEqual({ created: [], started: [] })
    await server.close()
  })

  it("refuses a founder's address that is not one, before anything is provisioned", async () => {
    const { server, created, started } = await build({ validated: true })
    for (const email of ['not-an-address', 'admin@', '@acme.test']) {
      const res = await provision(server, { slug: 'acme', name: 'Acme', admin: { email, password: 'Str0ng-passw0rd!' } })
      expect([email, res.statusCode, JSON.parse(res.body).message]).toEqual([email, 400, 'admin.email is not a valid address'])
    }
    expect({ created, started }).toEqual({ created: [], started: [] })
    await server.close()
  })

  it('refuses an engine other than postgres, before anything is provisioned (F59)', async () => {
    // The registry still records the engine, and there is one: a body naming another is
    // refused at the edge instead of being written into the row.
    const { server, created } = await build({ validated: true })
    const admin = { email: 'admin@acme.test', password: 'Str0ng-passw0rd!' }

    for (const engine of ['sqlite', 'libsql', 'pglite']) {
      expect((await provision(server, { slug: 'acme', name: 'Acme', engine, admin })).statusCode).toBe(400)
    }
    expect(created.length).toBe(0)

    const res = await provision(server, { slug: 'acme', name: 'Acme', engine: 'postgres', admin })
    expect(res.statusCode).toBeLessThan(400)
    expect(created[0].engine).toBe('postgres')
    await server.close()
  })

  it('answers 503 AUTH_FLOW_NOT_AVAILABLE to MANDATORY when this build keeps no flows (T-12.7, F46)', async () => {
    // The floor puts a second step in every login of that tenant, and a step without a row counts
    // no attempts: written anyway, the policy would lock the customer out at the first login.
    const { server, created } = await build({ mfa: true, noFlowStore: true })
    const res = await provision(server, {
      slug: 'acme',
      name: 'Acme',
      config: { mfa_policy: 'MANDATORY' },
      admin: { email: 'admin@acme.test', password: 'Str0ng-passw0rd!' }
    })
    expect(res.statusCode).toBe(503)
    expect(JSON.parse(res.body).code).toBe('AUTH_FLOW_NOT_AVAILABLE')
    expect(created.length).toBe(0)
    await server.close()
  })

  it('answers 409 TENANT_EXISTS instead of provisioning a second container for one slug', async () => {
    // The slug is how a request names its tenant, so two rows holding it is not a duplicate
    // record, it is an ambiguous address.
    const { server, created } = await build({ slugTaken: true })

    const res = await provision(server, {
      slug: 'acme',
      name: 'Acme again',
      admin: { email: 'admin@acme.test', password: 'Str0ng-passw0rd!' }
    })
    expect(res.statusCode).toBe(409)
    expect(JSON.parse(res.body).code).toBe('TENANT_EXISTS')
    expect(created.length).toBe(0)
    await server.close()
  })

  it('answers 503 MFA_POLICY_UNSUPPORTED to MANDATORY when the tenant plane has nothing to enrol a user in (T-12.7)', async () => {
    // The MFA manager is there, so MFA_NOT_AVAILABLE does not fire; what is missing is the method
    // the engine enrols a user without a factor in. Written anyway, the policy would send every
    // such user of this customer into a stage nobody can pass.
    const tenantPlaneBare = createAuthenticatorRegistry()
    tenantPlaneBare.register(passwordAuthenticator)
    const { server, created } = await build({ mfa: true, registry: tenantPlaneBare })

    const payload = {
      slug: 'acme',
      name: 'Acme',
      config: { mfa_policy: 'MANDATORY' },
      admin: { email: 'admin@acme.test', password: 'Str0ng-passw0rd!' }
    }
    const res = await provision(server, payload)
    expect(res.statusCode).toBe(503)
    expect(JSON.parse(res.body).code).toBe('MFA_POLICY_UNSUPPORTED')
    expect(created.length).toBe(0)
    await server.close()

    // The same write on a build whose registry has the built-ins goes through.
    const whole = await build({ mfa: true, registry: buildAuthenticatorRegistry() })
    const accepted = await provision(whole.server, payload)
    expect(accepted.statusCode).toBeLessThan(400)
    expect(whole.created.length).toBe(1)
    await whole.server.close()
  })

  it('answers 503 EXPORT_NOT_AVAILABLE when the data layer cannot produce one', async () => {
    // 503 and not 500: nothing failed. The deployment cannot do it, which is a different
    // sentence and a different thing for the operator to go and fix.
    const { server } = await build({ canExport: false })

    const res = await server.inject({ method: 'POST', url: `/tenants/${ACME.id}/exports`, payload: { profile: 'operator' } })
    expect(res.statusCode).toBe(503)
    expect(JSON.parse(res.body).code).toBe('EXPORT_NOT_AVAILABLE')
    await server.close()
  })
})

describe('tenants · the packages that follow a tenant (T-16.2)', () => {
  const PAYLOAD = { slug: 'acme', name: 'Acme', locator: 'tenant_acme', admin: { email: 'admin@acme.test', password: 'Str0ng-passw0rd!' } }
  let dir: string

  // A package that writes down what it is asked to do, in the same list as the data layer.
  const recording = (name: string, started: string[], over: { create?: boolean; export?: boolean; failOn?: string } = {}) => ({
    name,
    ...(over.create === false
      ? {}
      : {
          create: async (place: any, handle: any) => {
            started.push(`${name} create ${place.slug} ${place.locator} ${place.strategy} ${handle.locator}`)
            if (over.failOn === 'create') throw new Error('no room')
          }
        }),
    ...(over.export === false
      ? {}
      : {
          export: async (tenant: any, target: string) => {
            started.push(`${name} export ${tenant.id}`)
            fs.writeFileSync(target, `${name} data`)
            if (over.failOn === 'export') throw new Error('disk full')
            return 9
          }
        }),
    destroy: async (place: any) => void started.push(`${name} destroy ${place.locator}`)
  })

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-lifecycle-'))
  })
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
    ;(global as any).config = undefined
  })

  it('runs every package once the container is whole, and before the row', async () => {
    const lifecycles: any[] = []
    const { server, started, created } = await build({ lifecycles })
    lifecycles.push(recording('rag', started), recording('audit', started))

    expect((await provision(server, PAYLOAD)).statusCode).toBe(201)
    // The id is the registry's, assigned last: a package keys its data by the locator.
    expect(started).toEqual([
      'create tenant_acme',
      'founder',
      'rag create acme tenant_acme schema tenant_acme',
      'audit create acme tenant_acme schema tenant_acme'
    ])
    expect(created.length).toBe(1)
    await server.close()
  })

  it('undoes every package that started, the failing one included, then the container, and writes no row', async () => {
    const lifecycles: any[] = []
    const { server, started, created } = await build({ lifecycles })
    lifecycles.push(recording('rag', started), recording('audit', started, { failOn: 'create' }), recording('late', started))

    const res = await provision(server, PAYLOAD)
    expect(res.statusCode).toBe(500)
    expect(started.slice(2)).toEqual([
      'rag create acme tenant_acme schema tenant_acme',
      'audit create acme tenant_acme schema tenant_acme',
      // Last first, and the one that never started is not asked to undo anything.
      'audit destroy tenant_acme',
      'rag destroy tenant_acme',
      'drop tenant_acme'
    ])
    expect(created).toEqual([])
    await server.close()
  })

  it('undoes the packages when the row cannot be written', async () => {
    const lifecycles: any[] = []
    const { server, started } = await build({ lifecycles, rowFails: true })
    lifecycles.push(recording('rag', started))

    expect((await provision(server, PAYLOAD)).statusCode).toBe(500)
    expect(started.slice(-2)).toEqual(['rag destroy tenant_acme', 'drop tenant_acme'])
    await server.close()
  })

  it('answers 409 TENANT_LOCATOR_TAKEN to a container already there, and drops nothing (T-16.4)', async () => {
    // Two slugs can sanitise to one locator, and a declared locator can be another tenant's: the
    // undo of a failed creation would then drop a container this request never built.
    const lifecycles: any[] = []
    const { server, started, created } = await build({ lifecycles, containerTaken: true })
    lifecycles.push(recording('rag', started))

    const res = await provision(server, PAYLOAD)
    expect(res.statusCode).toBe(409)
    expect(JSON.parse(res.body).code).toBe('TENANT_LOCATOR_TAKEN')
    expect(started).toEqual([])
    expect(created).toEqual([])
    await server.close()
  })

  it('asks no package anything when the container failed before them', async () => {
    const lifecycles: any[] = []
    const { server, started } = await build({ lifecycles, founderFails: true })
    lifecycles.push(recording('rag', started))

    expect((await provision(server, PAYLOAD)).statusCode).toBe(500)
    expect(started).toEqual(['create tenant_acme', 'drop tenant_acme'])
    await server.close()
  })

  it('exports what each package keeps next to the dump, and records it', async () => {
    const lifecycles: any[] = []
    const { server, started, governance } = await build({ lifecycles, exportDirectory: dir })
    lifecycles.push(recording('rag', started), recording('quiet', started, { export: false }))

    const res = await server.inject({ method: 'POST', url: `/tenants/${ACME.id}/exports`, payload: { profile: 'operator' } })
    expect(res.statusCode).toBe(200)
    const answer = JSON.parse(res.body)
    expect(answer.artifacts).toEqual([{ name: 'rag', bytes: 9 }])
    expect(fs.readFileSync(path.join(dir, answer.package, 'tenant.rag'), 'utf8')).toBe('rag data')
    expect(started).toEqual(['export', `rag export ${ACME.id}`])
    expect(governance.rows.at(-1)).toMatchObject({ outcome: 'success', detail: { artifacts: [{ name: 'rag', bytes: 9 }] } })
    // The manifest lists both packages, the one that kept nothing outside the container too.
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, answer.package, 'manifest.json'), 'utf8'))
    expect(manifest.packages).toEqual([
      { name: 'rag', file: 'tenant.rag', unpack: false, description: null },
      { name: 'quiet', file: null, unpack: false, description: null }
    ])
    expect(manifest.files.map((f: any) => f.path)).toEqual(['tenant.rag', 'tenant.sql'])
    await server.close()
  })

  it('leaves no part of an export that a package could not finish', async () => {
    const lifecycles: any[] = []
    const { server, started, governance } = await build({ lifecycles, exportDirectory: dir })
    lifecycles.push(recording('rag', started), recording('audit', started, { failOn: 'export' }))

    const res = await server.inject({ method: 'POST', url: `/tenants/${ACME.id}/exports`, payload: { profile: 'operator' } })
    expect(res.statusCode).toBe(500)
    // An export missing part of the tenant must not sit in the directory looking like a whole one.
    expect(fs.readdirSync(dir)).toEqual([])
    expect(governance.rows.at(-1)).toMatchObject({ outcome: 'failure' })
    await server.close()
  })

  it('refuses at boot a name that is not a file name, and a name given twice', () => {
    expect(() => tenantLifecyclesOf([{ name: 'rag/../x' }])).toThrow(/not a valid name/)
    expect(() => tenantLifecyclesOf([{ name: 'rag' }, { name: 'rag' }])).toThrow(/given twice/)
    expect(tenantLifecyclesOf(undefined)).toEqual([])
  })
})
