/* eslint-disable @typescript-eslint/no-explicit-any */
//
// What managing a platform identity refuses.
//
// Two refusals guard the last door out (an instance whose only administrator blocked or deleted
// itself is not recoverable from the inside), one keeps the two role catalogues from leaking into
// each other, and the apex keeps `system:admin` to the superusers: an operator who manages the
// others never grants it and never touches one who holds it.
//
import { expect } from 'expect'
import fastify from 'fastify'
import { create, update, remove, block, unblock, resetMfa } from '../../lib/api/system/controller/systemUser.js'
import { loadSystem } from '../../lib/loader/roles.js'
import { EMAIL_ALREADY_REGISTERED, LAST_ROLE_HOLDER } from '../../lib/config/constants.js'
import { getBodyData, getParams } from '../../lib/util/common.js'
import { fakeGovernanceLog } from './fixtures/governanceLog.js'

;(global as any).log = {}

const ROOT: any = { id: 'sys-1', externalId: 'sys-ext-1', email: 'root@system.test', roles: ['system:admin'] }
const OTHER: any = { id: 'sys-2', externalId: 'sys-ext-2', email: 'auditor@system.test', roles: ['system:auditor'] }
// The controller does not read capabilities (the route does), so any role but the apex stands for
// an operator a project gave `system-users`.
const MANAGER: any = { id: 'sys-3', externalId: 'sys-ext-3', email: 'manager@system.test', roles: ['system:operator'] }
const PEER: any = { id: 'sys-4', externalId: 'sys-ext-4', email: 'peer@system.test', roles: ['system:admin'] }

let savedSystemRoles: any

async function build(over: any = {}) {
  ;(global as any).config = { options: { tenants: { strategy: 'schema', engine: 'postgres' } } }

  const caller = over.caller ?? ROOT
  let rows: any[] = over.users ?? [ROOT, OTHER, MANAGER, PEER]
  const store = (id: string, values: any) => (rows = rows.map((u) => (u.id === id ? { ...u, ...values } : u)))
  const created: any[] = []
  const updated: any[] = []
  const removed: string[] = []
  const blocked: any[] = []
  const unblocked: string[] = []
  const reset: string[] = []

  const server: any = fastify()
  server.decorate('governanceLogManager', fakeGovernanceLog())
  server.decorate('systemUserManager', {
    isImplemented: () => over.systemUsers !== false,
    retrieveSystemUserById: async (_c: any, id: string) => rows.find((u) => u.id === id) ?? null,
    // As the data layer's: the count comes after the change, and a refusal undoes it.
    keepingLastHolder: async (ctx: any, id: string, role: string, change: any) => {
      const holders = () => rows.filter((u) => u.roles.includes(role) && !u.blocked)
      const counted = holders().some((u) => u.id === id)
      const undo = { rows, updated: updated.length, removed: removed.length, blocked: blocked.length }
      const result = await change(ctx)
      if (counted && !holders().length) {
        rows = undo.rows
        updated.length = undo.updated
        removed.length = undo.removed
        blocked.length = undo.blocked
        throw Object.assign(new Error('last holder'), { code: LAST_ROLE_HOLDER })
      }
      return result
    },
    createSystemUser: async (_c: any, data: any) => {
      if (data.email === over.taken) throw Object.assign(new Error('taken'), { code: EMAIL_ALREADY_REGISTERED })
      created.push(data)
      return { ...OTHER, ...data }
    },
    updateSystemUserById: async (_c: any, id: string, data: any) => {
      if (data.email && data.email === over.taken) throw Object.assign(new Error('taken'), { code: EMAIL_ALREADY_REGISTERED })
      updated.push({ id, data })
      store(id, data)
      return { ...OTHER, ...data }
    },
    deleteSystemUser: async (_c: any, id: string) => {
      removed.push(id)
      rows = rows.filter((u) => u.id !== id)
      return true
    },
    blockSystemUserById: async (_c: any, id: string, reason: string) => {
      blocked.push({ id, reason })
      store(id, { blocked: true })
      return true
    },
    resetExternalId: async (_c: any, id: string) => `renewed-${id}`,
    unblockSystemUserById: async (_c: any, id: string) => {
      unblocked.push(id)
      return true
    },
    disableMfa: async (_c: any, id: string) => {
      reset.push(id)
      return true
    }
  })

  server.addHook('onRequest', async (req: any) => {
    req.bodyData = () => getBodyData(req)
    req.parameters = () => getParams(req)
    req.control = { kind: 'control' }
    req.systemUser = caller
    req.roles = () => caller.roles
  })

  server.post('/system/users', { config: { tenantContext: false } }, create)
  server.put('/system/users/:id', { config: { tenantContext: false } }, update)
  server.delete('/system/users/:id', { config: { tenantContext: false } }, remove)
  server.post('/system/users/:id/block', { config: { tenantContext: false } }, block)
  server.post('/system/users/:id/unblock', { config: { tenantContext: false } }, unblock)
  server.post('/system/users/:id/mfa/reset', { config: { tenantContext: false } }, resetMfa)

  await server.ready()
  return { server, created, updated, removed, blocked, unblocked, reset }
}

const code = (res: any) => JSON.parse(res.body).code

describe('system users · what it refuses (T-9.5)', () => {
  before(async () => {
    savedSystemRoles = (global as any).systemRoles
    ;(global as any).systemRoles = (await loadSystem()).roles
  })

  after(() => {
    ;(global as any).systemRoles = savedSystemRoles
    ;(global as any).config = undefined
  })

  it('refuses a tenant role on a platform identity, and names the offending one', async () => {
    // `admin` is a real role — in the OTHER catalogue. Granting it here would create an
    // identity whose role code means one thing where it is stored and another where it is
    // read.
    const { server, created } = await build()

    const res = await server.inject({
      method: 'POST',
      url: '/system/users',
      payload: { email: 'new@system.test', password: 'Str0ng-passw0rd!', roles: ['admin', 'system:auditor'] }
    })
    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.body).code).toBe('ROLE_NOT_IN_SCOPE')
    // Named, not just rejected: an operator with a list of five roles needs to know which one.
    expect(JSON.parse(res.body).message).toContain('admin')
    expect(created.length).toBe(0)
    await server.close()
  })

  it('refuses the same role on an update, not only on a create', async () => {
    // The check has to be on both doors. Guarding creation alone leaves the same identity one
    // PUT away from the state creation refused.
    const { server, updated } = await build()

    const res = await server.inject({
      method: 'PUT',
      url: `/system/users/${OTHER.id}`,
      payload: { roles: ['nonsense:role'] }
    })
    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.body).code).toBe('ROLE_NOT_IN_SCOPE')
    expect(updated.length).toBe(0)
    await server.close()
  })

  it('refuses to delete the identity making the request', async () => {
    // An instance whose administrator deleted itself cannot be repaired from the inside. One
    // that merely has no administrator still can.
    const { server, removed } = await build()

    const res = await server.inject({ method: 'DELETE', url: `/system/users/${ROOT.id}` })
    expect(res.statusCode).toBe(409)
    expect(JSON.parse(res.body).code).toBe('SELF_DELETE')
    expect(removed).toEqual([])

    // And someone else is still deletable: the guard is about the caller, not about the role.
    const other = await server.inject({ method: 'DELETE', url: `/system/users/${OTHER.id}` })
    expect(other.statusCode).toBeLessThan(400)
    expect(removed).toEqual([OTHER.id])
    await server.close()
  })

  it('refuses to block the identity making the request', async () => {
    const { server, blocked } = await build()

    const res = await server.inject({
      method: 'POST',
      url: `/system/users/${ROOT.id}/block`,
      payload: { reason: 'testing' }
    })
    expect(res.statusCode).toBe(409)
    expect(JSON.parse(res.body).code).toBe('SELF_BLOCK')
    expect(blocked).toEqual([])
    await server.close()
  })

  it('keeps system:admin to the superusers: an operator neither grants it nor touches one who holds it (SUPERUSER_ONLY)', async () => {
    const { server, created, updated, removed, blocked, unblocked, reset } = await build({ caller: MANAGER })
    const grant = { roles: ['system:auditor', 'system:admin'] }

    const minted = await server.inject({ method: 'POST', url: '/system/users', payload: { email: 'new@system.test', password: 'Str0ng-passw0rd!', ...grant } })
    expect([minted.statusCode, code(minted)]).toEqual([403, 'SUPERUSER_ONLY'])
    // Its own account is no way round: the grant is refused whoever the subject is.
    const self = await server.inject({ method: 'PUT', url: `/system/users/${MANAGER.id}`, payload: grant })
    expect([self.statusCode, code(self)]).toEqual([403, 'SUPERUSER_ONLY'])

    const onPeer = [
      server.inject({ method: 'PUT', url: `/system/users/${PEER.id}`, payload: { roles: ['system:auditor'] } }),
      server.inject({ method: 'DELETE', url: `/system/users/${PEER.id}` }),
      server.inject({ method: 'POST', url: `/system/users/${PEER.id}/block`, payload: { reason: 'takeover' } }),
      server.inject({ method: 'POST', url: `/system/users/${PEER.id}/unblock` }),
      server.inject({ method: 'POST', url: `/system/users/${PEER.id}/mfa/reset` })
    ]
    for (const res of await Promise.all(onPeer)) expect([res.statusCode, code(res)]).toEqual([403, 'SUPERUSER_ONLY'])
    expect({ created, updated, removed, blocked, unblocked, reset }).toEqual({ created: [], updated: [], removed: [], blocked: [], unblocked: [], reset: [] })

    // The other operators are still the manager's to manage.
    const onOther = [
      { method: 'PUT', url: `/system/users/${OTHER.id}`, payload: { roles: ['system:operator'] } },
      { method: 'POST', url: `/system/users/${OTHER.id}/block`, payload: { reason: 'left' } },
      { method: 'POST', url: `/system/users/${OTHER.id}/unblock` },
      { method: 'POST', url: `/system/users/${OTHER.id}/mfa/reset` },
      { method: 'DELETE', url: `/system/users/${OTHER.id}` }
    ]
    for (const request of onOther) expect((await server.inject(request as any)).statusCode).toBe(200)
    await server.close()
  })

  it('lets a superuser grant system:admin and act on another superuser', async () => {
    const { server, created, updated, blocked } = await build({ caller: ROOT })

    const minted = await server.inject({ method: 'POST', url: '/system/users', payload: { email: 'new@system.test', password: 'Str0ng-passw0rd!', roles: ['system:admin'] } })
    expect(minted.statusCode).toBe(201)
    const demoted = await server.inject({ method: 'PUT', url: `/system/users/${PEER.id}`, payload: { roles: ['system:auditor'] } })
    expect(demoted.statusCode).toBe(200)
    const stopped = await server.inject({ method: 'POST', url: `/system/users/${PEER.id}/block`, payload: { reason: 'left' } })
    expect(stopped.statusCode).toBe(200)
    expect([created.length, updated.length, blocked.length]).toEqual([1, 1, 1])
    await server.close()
  })

  it('never lets the last superuser who can sign in give system:admin away (LAST_SUPERUSER)', async () => {
    // The other superuser is blocked, and only a superuser could unblock it.
    const { server, updated } = await build({ users: [ROOT, OTHER, { ...PEER, blocked: true }] })

    const demoted = await server.inject({ method: 'PUT', url: `/system/users/${ROOT.id}`, payload: { roles: ['system:auditor'] } })
    expect([demoted.statusCode, code(demoted)]).toEqual([409, 'LAST_SUPERUSER'])
    expect(updated).toEqual([])

    // Keeping the role, changing anything else, or demoting the blocked one is not giving it away.
    for (const [id, payload] of [
      [ROOT.id, { roles: ['system:admin', 'system:auditor'] }],
      [ROOT.id, { email: 'root2@system.test' }],
      [PEER.id, { roles: ['system:auditor'] }]
    ] as const) {
      expect((await server.inject({ method: 'PUT', url: `/system/users/${id}`, payload })).statusCode).toBe(200)
    }
    expect(updated.length).toBe(3)
    await server.close()
  })

  it('refuses to remove or block the last superuser who can sign in, whoever asks (LAST_SUPERUSER)', async () => {
    // Two requests, one session each: the caller still reads as a superuser after its own block.
    const { server, removed, blocked } = await build({ users: [{ ...ROOT, blocked: true }, PEER] })

    const asked = [
      await server.inject({ method: 'DELETE', url: `/system/users/${PEER.id}` }),
      await server.inject({ method: 'POST', url: `/system/users/${PEER.id}/block`, payload: { reason: 'left' } })
    ]
    expect(asked.map((res) => [res.statusCode, code(res)])).toEqual([
      [409, 'LAST_SUPERUSER'],
      [409, 'LAST_SUPERUSER']
    ])
    expect({ removed, blocked }).toEqual({ removed: [], blocked: [] })
    await server.close()
  })

  it('answers 404 for an identity that does not exist, on every route that writes one', async () => {
    const { server, updated, removed, blocked, unblocked, reset } = await build()
    const url = '/system/users/sys-none'

    for (const request of [
      { method: 'PUT', url, payload: { roles: ['system:auditor'] } },
      { method: 'DELETE', url },
      { method: 'POST', url: `${url}/block`, payload: { reason: 'left' } },
      { method: 'POST', url: `${url}/unblock` },
      { method: 'POST', url: `${url}/mfa/reset` }
    ]) {
      const res = await server.inject(request as any)
      expect([request.method, request.url, res.statusCode]).toEqual([request.method, request.url, 404])
    }
    expect({ updated, removed, blocked, unblocked, reset }).toEqual({ updated: [], removed: [], blocked: [], unblocked: [], reset: [] })
    await server.close()
  })

  it('asks a new identity for an address and a password that pass the rule', async () => {
    const { server, created } = await build()

    for (const payload of [
      { password: 'Str0ng-passw0rd!' },
      { email: 'not an address', password: 'Str0ng-passw0rd!' },
      { email: 'new@system.test' },
      { email: 'new@system.test', password: 'weak' },
      { email: 'new@system.test', password: `Aa1!${'x'.repeat(69)}` }
    ]) {
      expect((await server.inject({ method: 'POST', url: '/system/users', payload })).statusCode).toBe(400)
    }
    expect(created).toEqual([])
    await server.close()
  })

  it('answers 409 EMAIL_ALREADY_REGISTERED for a taken address, on a create and on an update', async () => {
    const taken = 'taken@system.test'
    const { server } = await build({ taken })

    const asked = [
      await server.inject({ method: 'POST', url: '/system/users', payload: { email: taken, password: 'Str0ng-passw0rd!' } }),
      await server.inject({ method: 'PUT', url: `/system/users/${OTHER.id}`, payload: { email: taken } })
    ]
    expect(asked.map((res) => [res.statusCode, code(res)])).toEqual([
      [409, 'EMAIL_ALREADY_REGISTERED'],
      [409, 'EMAIL_ALREADY_REGISTERED']
    ])
    await server.close()
  })

  it('writes the fields of the route alone, from the body alone', async () => {
    const { server, created, updated } = await build()
    const closed = { externalId: 'mine', blocked: false, blockedReason: 'x', mfaEnabled: false, isFounder: true }
    const inTheUrl = 'externalId=mine&blockedReason=x&roles=system:auditor'

    const email = 'new@system.test'
    const password = 'Str0ng-passw0rd!'
    const made = await server.inject({ method: 'POST', url: `/system/users?${inTheUrl}`, payload: { ...closed, email, password, version: 2 } })
    expect(made.statusCode).toBe(201)
    expect(created).toEqual([{ email, password }])

    const changed = await server.inject({ method: 'PUT', url: `/system/users/${OTHER.id}?${inTheUrl}`, payload: { ...closed, email, password, version: 2 } })
    expect(changed.statusCode).toBe(200)
    // `version` is the condition of the write, for the manager to hold.
    expect(updated).toEqual([{ id: OTHER.id, data: { email, version: 2 } }])
    await server.close()
  })

  it('answers 503 SYSTEM_USERS_NOT_AVAILABLE when the build has no platform identities', async () => {
    // A single-tenant deployment never creates a system user, so these routes have nothing to
    // manage. 503 says the deployment cannot; 404 would say the identity is missing.
    const { server } = await build({ systemUsers: false })

    const res = await server.inject({ method: 'DELETE', url: `/system/users/${OTHER.id}` })
    expect(res.statusCode).toBe(503)
    expect(JSON.parse(res.body).code).toBe('SYSTEM_USERS_NOT_AVAILABLE')
    await server.close()
  })
})
