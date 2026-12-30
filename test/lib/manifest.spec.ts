/* eslint-disable @typescript-eslint/no-explicit-any */
//
// The admin manifest.
//
// It is what an admin console renders from: the resources it shows, the fields it puts on a
// form, the capabilities it gates buttons with. A wrong manifest does not throw — it draws a
// form without a field, or draws one WITH a field that should never leave the server, and the
// second of those is the reason these tests exist. `password` may be written and never read;
// `mfaSecret`, `token`, `resetPasswordTokens` and `confirmationTokens` must appear nowhere at all.
//
// It reads `global.routes` and the registered JSON Schemas and touches no database, so it can
// be exercised directly on the shapes the router produces.
//
import { readdirSync } from 'node:fs'
import { expect } from 'expect'
import { buildManifest, manifestI18n, tenancyOf } from '../../lib/manifest/generator.js'

;(global as any).log = {}

const productSchema = {
  $id: 'productSchema',
  type: 'object',
  required: ['name'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    name: { type: 'string', minLength: 2, maxLength: 80 },
    price: { type: 'number', minimum: 0 },
    stock: { type: 'integer' },
    active: { type: 'boolean' },
    status: { type: 'string', enum: ['draft', 'published'] },
    email: { type: 'string', format: 'email' },
    site: { type: 'string', format: 'uri' },
    createdAt: { type: 'string', format: 'date-time' },
    meta: { type: 'object' },
    labels: { type: 'array', items: { type: 'string' } },
    channels: { type: 'array', items: { type: 'string', enum: ['mail', 'sms'] } },
    points: { type: 'array', items: { type: 'number' } },
    // Never read, never listed, never on a form.
    mfaSecret: { type: 'string' },
    token: { type: 'string' },
    // Written on a form, never read back.
    password: { type: 'string' }
  }
}

const route = (over: any) => ({
  method: 'GET',
  path: '/products',
  roles: [{ code: 'admin' }],
  doc: {},
  ...over
})

const CRUD = [
  route({ method: 'GET', path: '/products', doc: { response: { 200: { type: 'array', items: { $ref: 'productSchema#' } } } } }),
  route({ method: 'GET', path: '/products/count' }),
  route({ method: 'GET', path: '/products/:id', doc: { response: { 200: { $ref: 'productSchema#' } } } }),
  route({ method: 'POST', path: '/products', doc: { body: { $ref: 'productSchema#' } } }),
  route({ method: 'PUT', path: '/products/:id', doc: { body: { $ref: 'productSchema#' } } }),
  route({ method: 'DELETE', path: '/products/:id' })
]

const build = (routes: any[] = CRUD, options: any = {}) =>
  buildManifest({ routes: routes as any, schemas: { productSchema }, options })

const resourceOf = (m: any, name = 'products') => m.resources.find((r: any) => r.name === name)
const fieldNames = (m: any, name = 'products') => resourceOf(m, name).fields.map((f: any) => f.name)
const fieldOf = (m: any, field: string, name = 'products') => resourceOf(m, name).fields.find((f: any) => f.name === field)

describe('manifest · resources and capabilities (T-9.5)', () => {
  it('groups routes into one resource by their first path segment', () => {
    const m = build()
    expect(m.version).toBe(2)
    expect(m.resources.map((r: any) => r.name)).toEqual(['products'])
    // The segment, without a leading slash: the console composes it as `<apiUrl>/<path>` (plus an
    // optional prefix), so a leading slash here would produce `//products`.
    expect(resourceOf(m).path).toBe('products')
  })

  it('names each CRUD capability by what it is, not by its method', () => {
    // The console gates a button on `update`, not on "the PUT one": a capability named after
    // the verb would move every time a route did.
    const m = build()
    const kinds = resourceOf(m).capabilities.map((c: any) => c.kind)
    expect(kinds.sort()).toEqual(['create', 'delete', 'list', 'read', 'update'])
  })

  it('leaves /count out: it is pagination plumbing, not something to render', () => {
    const m = build()
    const names = resourceOf(m).capabilities.map((c: any) => c.name)
    expect(names).not.toContain('count')
  })

  it('describes no route marked exclude: no resource, no capability', () => {
    const m = build([
      ...CRUD,
      route({ method: 'POST', path: '/products/:id/archive', exclude: true }),
      route({ method: 'GET', path: '/inbox', exclude: true }),
      route({ method: 'POST', path: '/inbox/seen', exclude: true })
    ])
    expect(m.resources.map((r: any) => r.name)).toEqual(['products'])
    expect(resourceOf(m).capabilities.map((c: any) => c.name)).not.toContain('archive')
  })

  it('binds delete to the item path when both a row and a bulk delete exist', () => {
    // `DELETE /products` and `DELETE /products/:id` are two different buttons, and a console
    // that bound the row button to the collection path deletes everything.
    const m = build([...CRUD, route({ method: 'DELETE', path: '/products' })])
    const del = resourceOf(m).capabilities.find((c: any) => c.kind === 'delete')
    expect(del.path).toBe('/products/:id')
  })

  it('reports a custom action under the name of its last named segment', () => {
    const m = build([...CRUD, route({ method: 'POST', path: '/products/:id/publish' })])
    const action = resourceOf(m).capabilities.find((c: any) => c.kind === 'action')
    expect(action.name).toBe('publish')
    expect(action.method).toBe('POST')
  })

  it('carries the roles of each route, so the console hides what a user cannot call', () => {
    const m = build([
      ...CRUD,
      route({ method: 'POST', path: '/products/:id/publish', roles: [{ code: 'editor' }, { code: 'admin' }] })
    ])
    const action = resourceOf(m).capabilities.find((c: any) => c.name === 'publish')
    expect(action.roles.sort()).toEqual(['admin', 'editor'])
  })
})

describe('manifest · fields, and what never leaves the server (T-9.5)', () => {
  it('maps every JSON Schema shape to the widget type the console expects', () => {
    const m = build()
    const type = (f: string) => fieldOf(m, f)?.type

    expect(type('name')).toBe('string')
    expect(type('price')).toBe('number')
    expect(type('stock')).toBe('integer')
    expect(type('active')).toBe('boolean')
    expect(type('status')).toBe('enum')
    expect(type('email')).toBe('email')
    expect(type('site')).toBe('url')
    expect(type('id')).toBe('uuid')
    expect(type('createdAt')).toBe('datetime')
    expect(type('meta')).toBe('json')
  })

  it('describes a list of strings as an enum of several values, and other lists as json', () => {
    const m = build()
    expect(fieldOf(m, 'labels')).toMatchObject({ type: 'enum', multiple: true })
    expect(fieldOf(m, 'labels').enum).toBeUndefined()
    expect(fieldOf(m, 'channels')).toMatchObject({
      type: 'enum',
      multiple: true,
      enum: [
        { value: 'mail', label: 'enum.channels.mail' },
        { value: 'sms', label: 'enum.channels.sms' }
      ]
    })
    expect(fieldOf(m, 'points').type).toBe('json')
    expect(fieldOf(m, 'points').multiple).toBeUndefined()
  })

  it('never emits a field that must not leave the server', () => {
    // The reason this file exists. A console rendering `mfaSecret` on a detail page has
    // published a second factor to whoever can read the page.
    const names = fieldNames(build())
    for (const secret of ['mfaSecret', 'token']) expect(names).not.toContain(secret)
  })

  it('keeps a write-only field on the form and out of every response', () => {
    // `password` has to be on the create form and must never come back in a response, and the
    // generator expresses that by adding it from the WRITE side only. Dropping it would make
    // the form unusable; adding it from the read side would put a hash in a list.
    const password = fieldOf(build(), 'password')
    expect(password).toBeTruthy()
    // Not read-only: read-only is the opposite property, and it is what a field the server
    // only ever sends gets.
    expect(password.readOnly).toBeFalsy()
    // And it says so out loud, because a console cannot infer it. Without the flag `password` is
    // indistinguishable from a field the server simply never filled in, so the console draws a
    // column of empty cells and a detail row that can never have a value: exactly what the
    // platform console did until this was emitted.
    expect(password.writeOnly).toBe(true)
  })

  it('marks a field the schema requires, so the form does not have to guess', () => {
    expect(fieldOf(build(), 'name').required).toBe(true)
    expect(fieldOf(build(), 'price').required).toBeFalsy()
  })

  it('carries the validation the schema already states, instead of restating it in the console', () => {
    const name = fieldOf(build(), 'name')
    expect(name.validation).toEqual({ minLength: 2, maxLength: 80 })
    expect(fieldOf(build(), 'price').validation).toEqual({ min: 0 })
  })

  it('lists the values of an enum with a label each', () => {
    const status = fieldOf(build(), 'status')
    expect(status.enum.map((e: any) => e.value)).toEqual(['draft', 'published'])
    for (const entry of status.enum) expect(typeof entry.label).toBe('string')
  })

  it('marks a field that only ever appears in a response as read-only', () => {
    // `id` and `createdAt` are in the read schema and in the body schema here, so the
    // interesting case is built explicitly: a field the server sends and never accepts.
    const readOnlySchema = {
      $id: 'readOnlySchema',
      type: 'object',
      properties: { id: { type: 'string' }, computed: { type: 'string' } }
    }
    const writeSchema = { $id: 'writeSchema', type: 'object', properties: { id: { type: 'string' } } }

    const m = buildManifest({
      routes: [
        route({ method: 'GET', path: '/things/:id', doc: { response: { 200: { $ref: 'readOnlySchema#' } } } }),
        route({ method: 'PUT', path: '/things/:id', doc: { body: { $ref: 'writeSchema#' } } })
      ] as any,
      schemas: { readOnlySchema, writeSchema },
      options: {}
    })

    expect(fieldOf(m, 'computed', 'things').readOnly).toBe(true)
    expect(fieldOf(m, 'computed', 'things').writeOnly).toBeFalsy()
    // `id` travels in both directions, so it is neither: the two flags are not each other's
    // negation, and a field that is plainly readable and writable carries no flag at all.
    expect(fieldOf(m, 'id', 'things').readOnly).toBeFalsy()
    expect(fieldOf(m, 'id', 'things').writeOnly).toBeFalsy()
  })

  // `version` travels back as the condition of a write: a form has nothing to ask about it.
  it('keeps a field its body schema declares readOnly out of what a form may write', () => {
    const properties = { name: { type: 'string' }, version: { type: 'integer' } }
    const m = buildManifest({
      routes: [
        route({ method: 'GET', path: '/things/:id', doc: { response: { 200: { $ref: 'thingRow#' } } } }),
        route({ method: 'PUT', path: '/things/:id', doc: { body: { $ref: 'thingBody#' } } })
      ] as any,
      schemas: {
        thingRow: { $id: 'thingRow', type: 'object', properties },
        thingBody: { $id: 'thingBody', type: 'object', properties: { ...properties, version: { type: 'integer', readOnly: true } } }
      },
      options: {}
    })
    expect(fieldOf(m, 'version', 'things').readOnly).toBe(true)
    expect(fieldOf(m, 'name', 'things').readOnly).toBeFalsy()
  })

  describe('a field only one of the two forms writes', () => {
    const things = (create: any, edit: any, path = '/things/:id') =>
      buildManifest({
        routes: [
          route({ method: 'GET', path: '/things/:id', doc: { response: { 200: { $ref: 'thingRow#' } } } }),
          route({ method: 'POST', path: '/things', doc: create && { body: { $id: 'c', type: 'object', properties: create } } }),
          route({ method: 'PUT', path, doc: edit && { body: { $id: 'e', type: 'object', properties: edit } } })
        ] as any,
        schemas: { thingRow: { $id: 'thingRow', type: 'object', properties: { id: text, name: text, slug: text, note: text, version: text } } },
        options: {}
      })
    const text = { type: 'string' }

    it('names the form of a field one body takes and the other refuses', () => {
      const m = things({ name: text, slug: text, secret: text }, { name: text, note: text, version: { type: 'integer', readOnly: true } })
      expect(fieldOf(m, 'slug', 'things').form).toEqual({ visibleOn: 'create' })
      expect(fieldOf(m, 'secret', 'things').form).toEqual({ visibleOn: 'create' })
      expect(fieldOf(m, 'note', 'things').form).toEqual({ visibleOn: 'edit' })
      // In both bodies, in neither, and sent back as it was read: no form to name.
      for (const name of ['name', 'id', 'version']) expect(fieldOf(m, name, 'things').form).toBeUndefined()
    })

    it('reads the singleton update as the edit form', () => {
      expect(fieldOf(things({ name: text, slug: text }, { name: text }, '/things'), 'slug', 'things').form).toEqual({ visibleOn: 'create' })
    })

    it('says nothing when a body has no schema to compare with', () => {
      expect(fieldOf(things({ name: text, slug: text }, undefined), 'slug', 'things').form).toBeUndefined()
      expect(fieldOf(things(undefined, { note: text }), 'note', 'things').form).toBeUndefined()
    })
  })

  it('honours a caller who redefines what counts as sensitive', () => {
    // A consuming project has its own secrets, and the alternative to this option is forking
    // the generator.
    const m = build(CRUD, { sensitiveAlways: ['price'], sensitiveWriteOnly: [] })
    const names = fieldNames(m)
    expect(names).not.toContain('price')
    // And the defaults are replaced, not merged: the caller said what the list is.
    expect(names).toContain('mfaSecret')
  })
})

describe('manifest · the envelope the console reads first (T-9.5)', () => {
  it('reports the auth mode and endpoints it was given', () => {
    const m = build(CRUD, {
      authMode: 'cookie',
      authEndpoints: {
        flowOptions: '/login/options',
        flowStart: '/login/start',
        flowStep: '/login/step',
        refresh: '/auth/refresh-token',
        logout: '/auth/logout'
      }
    })
    expect(m.auth.mode).toBe('cookie')
    expect(m.auth.endpoints.flowStart).toBe('/login/start')
  })

  it('reports single tenancy by default, and multi when it is told', () => {
    expect(build().tenancy.mode).toBe('single')
    const multi = build(CRUD, { tenancy: { mode: 'multi', header: 'x-tenant-id', switchable: true } })
    expect(multi.tenancy).toEqual({ mode: 'multi', header: 'x-tenant-id', switchable: true })
  })

  //
  // What the LIVE manifest says about tenancy is asked the way the router, the hooks and the
  // data layer ask it: a `tenants` block with no strategy boots single tenant, and announcing it
  // as multi would make a console draw a switcher for a header nobody reads.
  //
  describe('tenancy of the live manifest (T-10.5)', () => {
    const withTenants = (tenants: any) => {
      ;(global as any).config = { options: { tenants } }
    }
    afterEach(() => {
      ;(global as any).config = undefined
    })

    it('is single when no tenants block is declared', () => {
      withTenants(null)
      expect(tenancyOf()).toEqual({ mode: 'single' })
    })

    it('is single when the block is declared without a strategy, because that is how it boots', () => {
      withTenants({ resolver: 'header', headerKey: 'x-tenant-id' })
      expect(tenancyOf()).toEqual({ mode: 'single' })
    })

    it('names the header the backend actually reads, and offers no switcher (T-10.15)', () => {
      // From the login on the token binds the tenant: another tenant under the same
      // session is TENANT_MISMATCH, so a console switches by signing in again. The list the
      // switcher read, `/tenants`, is a control route no customer user can call either.
      withTenants({ strategy: 'schema', resolver: 'header', headerKey: 'x-org' })
      expect(tenancyOf()).toEqual({ mode: 'multi', switchable: false, header: 'x-org' })
    })

    it('names no header on the control plane, where there is no tenant to declare (T-10.14)', () => {
      withTenants({ strategy: 'schema', resolver: 'header', headerKey: 'x-org' })
      expect(tenancyOf('control')).toEqual({ mode: 'multi', switchable: false })
    })

    it('offers no switcher and no header when the host is the tenant', () => {
      withTenants({ strategy: 'schema', resolver: 'subdomain' })
      const tenancy = tenancyOf()
      expect(tenancy.mode).toBe('multi')
      expect(tenancy.switchable).toBe(false)
      expect(tenancy.header).toBeUndefined()
    })
  })

  describe('one console, one plane (T-10.14)', () => {
    // The router resolves `scope: 'control'` into `tenantContext: false`.
    const PLANES = [
      ...CRUD.map((r) => ({ ...r, tenantContext: true })),
      route({ method: 'GET', path: '/tenants', tenantContext: false, roles: [{ code: 'system:admin' }] }),
      route({ method: 'POST', path: '/tenants', tenantContext: false, roles: [{ code: 'system:admin' }] })
    ]
    const names = (m: any) => m.resources.map((r: any) => r.name).sort()

    it('describes only the tenant routes to a tenant console when the planes are split', () => {
      const m = build(PLANES, { splitPlanes: true, plane: 'tenant' })
      // A customer's users must not receive the platform's route map and role codes.
      expect(names(m)).toEqual(['products'])
      expect(m.auth.plane).toBe('tenant')
      // The login is the flow: there is no login route to name, and no MFA verification.
      expect(m.auth.endpoints).toMatchObject({
        flowOptions: '/auth/flow/options',
        flowStart: '/auth/flow/start',
        flowStep: '/auth/flow/step',
        flowStepUp: '/auth/flow/step-up',
        flowChallenge: '/auth/flow/challenge',
        flowCancel: '/auth/flow/cancel'
      })
      expect(m.auth.endpoints.login).toBeUndefined()
      // The console reads where its own devices are listed instead of knowing the path.
      expect(m.auth.endpoints.sessions).toBe('/auth/sessions')
    })

    it('describes only the control routes to the platform console, with the platform auth routes', () => {
      const m = build(PLANES, { splitPlanes: true, plane: 'control' })
      expect(names(m)).toEqual(['tenants'])
      expect(m.auth.plane).toBe('control')
      // The tenant login resolves users inside a container: an operator is not there.
      expect(m.auth.endpoints).toMatchObject({
        flowOptions: '/system/auth/flow/options',
        flowStart: '/system/auth/flow/start',
        flowStep: '/system/auth/flow/step',
        flowStepUp: '/system/auth/flow/step-up',
        flowChallenge: '/system/auth/flow/challenge',
        flowCancel: '/system/auth/flow/cancel',
        refresh: '/system/auth/refresh-token',
        logout: '/system/auth/logout',
        me: '/system/auth/me',
        // Account management of an operator already logged in.
        mfaSetup: '/system/auth/mfa/setup',
        mfaEnable: '/system/auth/mfa/enable',
        // The platform sessions are their own list: an operator closing a device must not be
        // pointed at the tenant route, which resolves users inside a container.
        sessions: '/system/auth/sessions'
      })
      expect(m.auth.endpoints.login).toBeUndefined()
      expect(m.auth.endpoints.mfaVerify).toBeUndefined()
    })

    it('filters nothing where the two planes are one identity space', () => {
      // Without tenants a control route authenticates the application's own users, so leaving
      // it out would hide screens those users can open.
      expect(names(build(PLANES, { splitPlanes: false }))).toEqual(['products', 'tenants'])
      expect(build(PLANES).auth.plane).toBe('tenant')
    })
  })

  it('stamps when it was generated, so a stale manifest is visible', () => {
    const at = '2026-09-10T12:00:00.000Z'
    expect(build(CRUD, { generatedAt: at }).generatedAt).toBe(at)
    expect(new Date(build().generatedAt).getTime()).not.toBeNaN()
  })

  it('collects the groups the routes declare, once each', () => {
    const m = build([
      route({ method: 'GET', path: '/products', group: 'catalog' }),
      route({ method: 'GET', path: '/brands', group: 'catalog' })
    ])
    expect(m.groups.map((g: any) => g.name)).toEqual(['catalog'])
  })

  describe('the input of a custom action (T-10.16)', () => {
    const impersonateSchema = {
      $id: 'impersonateSchema',
      type: 'object',
      required: ['userId'],
      properties: { userId: { type: 'string' }, reason: { type: 'string' }, ttl: { type: 'integer' } }
    }
    const destroySchema = {
      $id: 'destroySchema',
      type: 'object',
      properties: { token: { type: 'string' }, slug: { type: 'string' }, otp: { type: 'string' } }
    }
    const withActions = (actions: any[]) =>
      buildManifest({
        routes: [...CRUD, ...actions] as any,
        schemas: { productSchema, impersonateSchema, destroySchema },
        options: {}
      })
    const actionOf = (m: any, name: string) => resourceOf(m).capabilities.find((c: any) => c.name === name)

    it('derives the fields and their types from the body schema the route validates', () => {
      const m = withActions([
        route({ method: 'POST', path: '/products/:id/impersonate', doc: { body: { $ref: 'impersonateSchema#' } } })
      ])
      expect(actionOf(m, 'impersonate').input).toEqual({
        fields: [
          { name: 'userId', type: 'string', required: true },
          { name: 'reason', type: 'string' },
          { name: 'ttl', type: 'integer' }
        ]
      })
    })

    it('lets the route hint add presentation, exclusions and a required the controller enforces', () => {
      const m = withActions([
        route({
          method: 'POST',
          path: '/products/:id/impersonate',
          doc: { body: { $ref: 'impersonateSchema#' } },
          input: {
            exclude: ['ttl'],
            fields: { reason: { required: true, widget: 'textarea', label: 'input.reason' } },
            submitLabel: 'action.impersonate.go'
          }
        })
      ])
      expect(actionOf(m, 'impersonate').input).toEqual({
        fields: [
          { name: 'userId', type: 'string', required: true },
          { name: 'reason', type: 'string', required: true, widget: 'textarea', label: 'input.reason' }
        ],
        submitLabel: 'action.impersonate.go'
      })
    })

    it('asks for the destruction token: an input is typed, never read back, so nothing is filtered', () => {
      const m = withActions([route({ method: 'DELETE', path: '/products/:id/data', doc: { body: { $ref: 'destroySchema#' } } })])
      expect(actionOf(m, 'data').input.fields.map((f: any) => f.name)).toEqual(['token', 'slug', 'otp'])
    })

    it('describes no input for an action without a body, and none for CRUD', () => {
      const m = withActions([route({ method: 'POST', path: '/products/:id/publish' })])
      expect(actionOf(m, 'publish').input).toBeUndefined()
      for (const cap of resourceOf(m).capabilities.filter((c: any) => c.kind !== 'action')) {
        expect(cap.input).toBeUndefined()
      }
    })
  })

  it('survives a route whose schema is missing, instead of failing the whole manifest', () => {
    // One resource with a broken $ref must not cost the console every other resource.
    const m = build([...CRUD, route({ method: 'GET', path: '/ghosts', doc: { response: { 200: { $ref: 'nowhere#' } } } })])
    expect(m.resources.map((r: any) => r.name).sort()).toEqual(['ghosts', 'products'])
    expect(resourceOf(m, 'ghosts').fields).toEqual([])
  })
})

//
// A resource does not always begin at the first segment.
//
// The platform's operators live at `/system/users`, and `system` is shared with the platform
// login and the console manifest. Grouped on that first segment they are not a resource at all:
// six methods on one table land among the loose capabilities, and the console has no screen for
// deciding who administers the platform.
//
describe('manifest · a resource declared under a longer prefix (T-10.20)', () => {
  const hint = { prefix: 'system/users', name: 'systemUser', titleField: 'email' }
  const op = (over: any) => route({ resource: hint, ...over })

  const OPERATORS = [
    op({ path: '/system/users', doc: { response: { 200: { type: 'array', items: { $ref: 'productSchema#' } } } } }),
    op({ path: '/system/users/count' }),
    op({ path: '/system/users/:id', doc: { response: { 200: { $ref: 'productSchema#' } } } }),
    op({ method: 'POST', path: '/system/users', doc: { body: { $ref: 'productSchema#' } } }),
    op({ method: 'PUT', path: '/system/users/:id' }),
    op({ method: 'DELETE', path: '/system/users/:id' }),
    op({ method: 'POST', path: '/system/users/:id/block' }),
    op({ method: 'POST', path: '/system/users/:id/mfa/reset' })
  ]
  // The rest of the same first segment: no prefix declared, so they group as they always did.
  const REST = [route({ method: 'POST', path: '/system/auth/flow/start' }), route({ path: '/system/manifest' })]
  const all = () => build([...OPERATORS, ...REST])

  it('groups on the declared prefix and gives the routes the shape of a resource', () => {
    const operators = resourceOf(all(), 'systemUser')
    expect(operators.path).toBe('system/users')
    expect(operators.titleField).toBe('email')
    const kinds = operators.capabilities.filter((c: any) => c.kind !== 'action').map((c: any) => c.kind)
    expect(kinds.sort()).toEqual(['create', 'delete', 'list', 'read', 'update'])
    // The fields are collected the same way: a resource under a prefix is a resource.
    expect(operators.fields.map((f: any) => f.name)).toContain('name')
  })

  it('reads every path from the end of the prefix, so /system/users/:id is an item', () => {
    const operators = resourceOf(all(), 'systemUser')
    expect(operators.capabilities.find((c: any) => c.kind === 'read').path).toBe('/system/users/:id')
    const actions = operators.capabilities.filter((c: any) => c.kind === 'action')
    expect(actions.map((a: any) => a.name).sort()).toEqual(['block', 'reset'])
    // Two segments deep and still a row action: the console draws it on the record, not on the
    // list, which is the difference between resetting one operator's factor and everyone's.
    expect(actions.find((a: any) => a.name === 'block').target).toEqual(['row'])
    expect(operators.capabilities.map((c: any) => c.name)).not.toContain('count')
  })

  it('leaves the rest of the first segment out of the resource', () => {
    const m = all()
    expect(m.resources.map((r: any) => r.name)).toEqual(['systemUser'])
    expect(resourceOf(m, 'systemUser').capabilities.every((c: any) => c.path.startsWith('/system/users'))).toBe(true)
    // The login and the manifest are no CRUD, so they stay loose capabilities, as before.
    expect((m.capabilities || []).map((c: any) => c.name).sort()).toEqual(['manifest', 'start'])
  })

  it('ignores a prefix the path does not start with, and groups by the URL', () => {
    // The router serves the URL; a hint that disagreed with it would file the route under a
    // resource whose every call is a 404.
    const m = build([...CRUD, route({ method: 'POST', path: '/products/:id/audit', resource: { prefix: 'system/users' } })])
    expect(m.resources.map((r: any) => r.name)).toEqual(['products'])
    expect(resourceOf(m).capabilities.map((c: any) => c.name)).toContain('audit')
  })
})

//
// A console offers to sort by every field the manifest does not call unsortable, and sends
// `_sort` for it. A list that is not a Magic Query collection ignores or refuses that parameter,
// so its route says which fields it sorts by, and the rest go out unsortable.
//
describe('manifest · the fields a list sorts by', () => {
  const sorted = (sort: string[]) => build([{ ...CRUD[0], resource: { sort } }, ...CRUD.slice(1)])
  const sortable = (m: any) => resourceOf(m).fields.filter((f: any) => f.sortable !== false).map((f: any) => f.name)

  it('says nothing where the route declares nothing, as a Magic Query collection sorts by any column', () => {
    expect(resourceOf(build()).fields.some((f: any) => 'sortable' in f)).toBe(false)
  })

  it('leaves sortable only the fields the route names', () => {
    expect(sortable(sorted(['name', 'createdAt']))).toEqual(['name', 'createdAt'])
  })

  it('makes every field unsortable for a list that sorts by none', () => {
    expect(sortable(sorted([]))).toEqual([])
  })
})

describe('manifest · the languages a console offers, from options.manifest.i18n', () => {
  it('offers English alone when the project declares nothing', () => {
    expect(manifestI18n(undefined)).toEqual({ defaultLocale: 'en', locales: ['en'] })
    expect(buildManifest({ routes: [], schemas: {} }).i18n).toEqual({ defaultLocale: 'en', locales: ['en'] })
  })

  it('passes on the languages the project declares, the default among them', () => {
    expect(manifestI18n({ defaultLocale: 'it', locales: ['it', 'en'] })).toEqual({ defaultLocale: 'it', locales: ['it', 'en'] })
  })

  it('refuses a default the list does not hold, an empty list, a blank code and a repeated one', () => {
    expect(() => manifestI18n({ defaultLocale: 'fr', locales: ['it', 'en'] })).toThrow(/defaultLocale: expected one of it, en/)
    expect(() => manifestI18n({ defaultLocale: 'it', locales: [] })).toThrow(/non-empty list/)
    expect(() => manifestI18n({ defaultLocale: 'it', locales: ['it', ' en'] })).toThrow(/non-empty list/)
    expect(() => manifestI18n({ defaultLocale: 'it', locales: ['it', 'it'] })).toThrow(/listed twice/)
  })
})

describe('manifest · instants are declared as instants', () => {
  // A console formats a `datetime` field in the reader's locale and prints anything else as it
  // came: an `...At` string without `format: 'date-time'` reaches the screen as a raw ISO string.
  it("gives every `...At` string of the framework's schemas format 'date-time'", async () => {
    const dir = new URL('../../lib/schemas/', import.meta.url)
    const files = readdirSync(dir).filter((f) => f.endsWith('.ts'))
    const missing: string[] = []
    const walk = (node: any, path: string): void => {
      if (!node || typeof node !== 'object') return
      for (const [name, prop] of Object.entries<any>(node.properties ?? {})) {
        const types = [prop?.type].flat()
        if (/At$/.test(name) && types.includes('string') && prop.format !== 'date-time') missing.push(`${path}.${name}`)
        walk(prop, `${path}.${name}`)
      }
      walk(node.items, `${path}[]`)
    }
    for (const file of files) {
      const mod = await import(new URL(file, dir).href)
      for (const [name, schema] of Object.entries(mod)) walk(schema, `${file}:${name}`)
    }
    expect(files.length).toBeGreaterThan(5)
    expect(missing).toEqual([])
  })
})
