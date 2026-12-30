/* eslint-disable @typescript-eslint/no-explicit-any */
//
// The manifest hints, verified on the real route files instead of fixtures.
//
// `manifest.spec.ts` proves the grammar on shapes written by hand, which is where the rules
// belong. What it cannot prove is that the framework's own routes.ts USE that grammar: the hint
// travels from `config.manifest.resource` through the loader into `ConfiguredRoute.resource`, and
// a hint that never reaches the manifest is a declaration nobody reads. So this suite imports the
// actual files, runs every route through the actual loader, and asks the manifest what a console
// would be handed.
//
import { expect } from 'expect'
import { processRoute } from '../../lib/loader/router.js'
import { loadSystem } from '../../lib/loader/roles.js'
import { buildManifest } from '../../lib/manifest/generator.js'
import * as commonSchemas from '../../lib/schemas/common.js'
import * as systemUserSchemas from '../../lib/schemas/systemUser.js'
import * as tenantSchemas from '../../lib/schemas/tenant.js'
import * as accessLogSchemas from '../../lib/schemas/accessLog.js'
import * as changeLogSchemas from '../../lib/schemas/changeLog.js'
import * as userSchemas from '../../lib/schemas/user.js'

const SCHEMAS: Record<string, any> = {}
for (const mod of [commonSchemas, systemUserSchemas, tenantSchemas, accessLogSchemas, changeLogSchemas, userSchemas]) {
  for (const value of Object.values(mod) as any[]) {
    if (value && typeof value === 'object' && value.$id) SCHEMAS[value.$id] = value
  }
}

const AUTH_MIDDLEWARES = ['global.isAuthenticated', 'global.isAdmin']

let savedRoles: any
let savedSystemRoles: any
let savedConfig: any

// Both files decide at import time whether they are enabled at all (`enable: isTenancyEnabled()`),
// so the config has to be in place before the module is loaded, not before it is used. Loaded
// afresh for the same reason: a suite that booted the real server has it cached with its own config.
async function routesOf(dir: string) {
  const mod = await import(`../../lib/api/${dir}/routes.js?fresh=${Date.now()}`)
  const file = mod.default
  const errors: string[] = []
  const out: any[] = []
  file.routes.forEach((r: any, i: number) => {
    const configured = processRoute(r, i, `${dir}/routes.ts`, dir, '', file.config, AUTH_MIDDLEWARES, out, errors)
    if (configured) out.push(configured)
  })
  expect(errors).toEqual([])
  return out
}

const control = (routes: any[]) =>
  buildManifest({ routes, schemas: SCHEMAS, options: { plane: 'control', splitPlanes: true } })

describe('manifest · the framework own routes, through the loader', () => {
  let manifest: any

  before(async () => {
    savedRoles = (global as any).roles
    savedSystemRoles = (global as any).systemRoles
    savedConfig = (global as any).config
    ;(global as any).log = {}
    // The shape a console actually runs in: tenants declared, and the manifest opted into. Both
    // switches matter — `/system/manifest` is not mounted at all without the second one, so a
    // suite that left it out would be describing a deployment with no console.
    ;(global as any).config = { options: { tenants: { strategy: 'schema' }, manifest: { enabled: true } } }
    ;(global as any).roles = {
      public: { code: 'public', name: 'Public' },
      admin: { code: 'admin', name: 'Admin' }
    }
    ;(global as any).systemRoles = (await loadSystem()).roles
    manifest = control([...(await routesOf('system')), ...(await routesOf('tenants'))])
  })

  after(() => {
    ;(global as any).roles = savedRoles
    ;(global as any).systemRoles = savedSystemRoles
    ;(global as any).config = savedConfig
  })

  describe('the platform operators are a resource (T-10.20)', () => {
    const operators = () => manifest.resources.find((r: any) => r.name === 'systemUser')

    it('appears in the control manifest, under the path it is served at', () => {
      expect(operators()).toBeDefined()
      expect(operators().path).toBe('system/users')
      expect(operators().titleField).toBe('email')
      expect(operators().group).toBe('system')
    })

    it('carries the five CRUD capabilities bound to the right paths', () => {
      const crud = Object.fromEntries(
        operators()
          .capabilities.filter((c: any) => c.kind !== 'action')
          .map((c: any) => [c.kind, `${c.method} ${c.path}`])
      )
      expect(crud).toEqual({
        list: 'GET /system/users',
        read: 'GET /system/users/:id',
        create: 'POST /system/users',
        update: 'PUT /system/users/:id',
        delete: 'DELETE /system/users/:id'
      })
    })

    it('carries block, unblock and the MFA reset as row actions', () => {
      const actions = operators().capabilities.filter((c: any) => c.kind === 'action')
      expect(actions.map((a: any) => a.name).sort()).toEqual(['block', 'reset', 'unblock'])
      for (const a of actions) expect(a.target).toEqual(['row'])
      // The reason a block is recorded with: the dialog has to ask for it, so the body schema
      // must reach the manifest.
      expect(actions.find((a: any) => a.name === 'block').input.fields.map((f: any) => f.name)).toEqual(['reason'])
    })

    it('describes the fields a console renders, and none of the credential columns', () => {
      const fields = operators().fields
      const names = fields.map((f: any) => f.name)
      expect(names).toEqual(expect.arrayContaining(['email', 'roles', 'blocked', 'mfaEnabled']))
      // Never readable, never listed: `password` is write-only and the rest never leaves at all.
      expect(fields.find((f: any) => f.name === 'password').readOnly).toBeUndefined()
      expect(names).not.toContain('mfaSecret')
      expect(names).not.toContain('externalId')
    })

    it('asks for the password on the creation alone, on both planes: no update writes one', async () => {
      const tenant = buildManifest({ routes: await routesOf('users'), schemas: SCHEMAS, options: { plane: 'tenant', splitPlanes: true } }) as any
      for (const { fields } of [operators(), tenant.resources.find((r: any) => r.name === 'user')]) {
        expect(fields.filter((f: any) => f.form).map((f: any) => [f.name, f.form.visibleOn])).toEqual([['password', 'create']])
      }
    })

    it('does not swallow the rest of /system: the login and the manifest stay capabilities', () => {
      const paths = operators().capabilities.map((c: any) => c.path)
      expect(paths.every((p: string) => p.startsWith('/system/users'))).toBe(true)
      const loose = (manifest.capabilities || []).map((c: any) => c.path)
      expect(loose).toEqual(expect.arrayContaining(['/system/auth/flow/start', '/system/manifest']))
    })
  })

  describe('the two phases of a destruction (T-10.21)', () => {
    const tenants = () => manifest.resources.find((r: any) => r.name === 'tenant')
    const action = (name: string) => tenants().capabilities.find((c: any) => c.name === name)

    it('keeps on the create form alone what the edit of a tenant refuses', () => {
      const onCreate = tenants().fields.filter((f: any) => f.form?.visibleOn === 'create')
      expect(onCreate.map((f: any) => f.name).sort()).toEqual(['admin', 'engine', 'locator', 'slug', 'strategy'])
      for (const name of ['name', 'config']) expect(tenants().fields.find((f: any) => f.name === name).form).toBeUndefined()
    })

    it('asks phase 2 for the token, the slug and the second factor, all three required', () => {
      // Two calls tied together: the token is shown once, and the second call wants it back
      // along with the slug typed by hand. Without an input the console has a button and no
      // dialog.
      expect(action('data').method).toBe('DELETE')
      expect(action('data').input.fields).toEqual([
        { name: 'token', type: 'string', required: true },
        { name: 'slug', type: 'string', required: true },
        { name: 'otp', type: 'string', required: true }
      ])
    })

    it('leaves phase 1 without an input, because it takes no body', () => {
      // An input here would be a promise the controller cannot keep: it reads only the id in the URL.
      expect(action('destruction-request').input).toBeUndefined()
    })

    it('asks the export for its profile, which has no default (T-17.10), and offers the move', () => {
      expect(action('exports').input.fields).toEqual([
        { name: 'profile', type: 'enum', required: true },
        { name: 'move', type: 'boolean' }
      ])
    })

    it("gives the export, the download, the import and the move to system:admin alone, no capability's holder (T-17.11)", () => {
      const four = ['POST /tenants/:id/exports', 'GET /tenants/:id/exports/:package', 'POST /tenants/import', 'POST /tenants/:id/move']
      const found = tenants().capabilities.filter((c: any) => four.includes(`${c.method} ${c.path}`))
      expect(found.map((c: any) => `${c.method} ${c.path}`).sort()).toEqual([...four].sort())
      for (const c of found) expect(c.roles).toEqual(['system:admin'])
    })
  })

  describe('the access log is a read-only resource on each plane (T-12.32)', () => {
    const F44 = ['id', 'occurredAt', 'scope', 'event', 'outcome', 'code', 'subjectId', 'methods', 'provider', 'flowId', 'sid', 'ip', 'impersonationId']
    const kinds = (resource: any) => resource.capabilities.map((c: any) => `${c.kind} ${c.method} ${c.path}`)

    it('is announced by the platform manifest at its own path, readable by the auditor', () => {
      const log = manifest.resources.find((r: any) => r.name === 'systemAccessLog')
      expect(log.path).toBe('system/access-log')
      expect(kinds(log)).toEqual(['list GET /system/access-log'])
      expect(log.capabilities[0].roles).toEqual(expect.arrayContaining(['system:admin', 'system:auditor']))
      expect(log.capabilities[0].roles).not.toContain('system:operator')
      expect(log.fields.map((f: any) => f.name).sort()).toEqual([...F44].sort())
    })

    it("is announced by the tenant manifest for the tenant's admin, and by the platform one never", async () => {
      const routes = await routesOf('access-log')
      const tenant = buildManifest({ routes, schemas: SCHEMAS, options: { plane: 'tenant', splitPlanes: true } })
      const log = tenant.resources.find((r: any) => r.name === 'accessLog') as any
      expect(kinds(log)).toEqual(['list GET /access-log'])
      expect(log.capabilities[0].roles).toEqual(['admin'])
      expect(control(routes).resources.find((r: any) => r.name === 'accessLog')).toBeUndefined()
    })
  })

  it('the change log is a read-only resource of the tenant plane, with who and when', async () => {
    const routes = await routesOf('change-log')
    const tenant = buildManifest({ routes, schemas: SCHEMAS, options: { plane: 'tenant', splitPlanes: true } })
    const log = tenant.resources.find((r: any) => r.name === 'changeLog') as any
    expect(log.capabilities.map((c: any) => `${c.kind} ${c.method} ${c.path}`)).toEqual(['list GET /change-log'])
    const types = Object.fromEntries(log.fields.map((f: any) => [f.name, f.type]))
    expect(types).toMatchObject({ createdAt: 'datetime', actor: 'string', status: 'enum', contents: 'json' })
    expect(control(routes).resources.find((r: any) => r.name === 'changeLog')).toBeUndefined()
  })

  describe('the notices stay out of both manifests: the console draws them on a page of its own', () => {
    // A route with no resource of its own lands among the top-level capabilities, so both are read.
    const paths = (m: any) => [
      ...m.resources.flatMap((r: any) => [r.path, ...r.capabilities.map((c: any) => c.path)]),
      ...(m.capabilities ?? []).map((c: any) => c.path)
    ]

    it('leaves `/notices` out of the tenant manifest, through the file-level hint, while the route is served', async () => {
      const routes = await routesOf('notices')
      expect(routes.map((r: any) => `${r.method} ${r.path}`)).toEqual(['GET /notices', 'POST /notices/seen'])
      const tenant = buildManifest({ routes, schemas: SCHEMAS, options: { plane: 'tenant', splitPlanes: true } })
      expect(paths(tenant).filter((p: string) => p.includes('notices'))).toEqual([])
    })

    it('leaves `/system/notices` out of the platform manifest, through the per-route hint', () => {
      expect(paths(manifest).filter((p: string) => p.includes('notices'))).toEqual([])
    })
  })
})
