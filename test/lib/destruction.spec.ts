/* eslint-disable @typescript-eslint/no-explicit-any */
//
// Destroying a customer's data, in two phases.
//
// This is the one operation the framework cannot undo, so the tests are almost entirely about
// what it REFUSES. A destruction that works is one line; a destruction that cannot be
// triggered by a stale token, a mistyped slug, a borrowed permission, a missing second factor
// or a failed export is the whole feature.
//
import { expect } from 'expect'
import fastify from 'fastify'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { destructionRequest, destroyData, restore } from '../../lib/api/tenants/controller/tenants.js'
import { hashToken } from '../../lib/database/managers/destruction.js'
import { challengeMac } from '../../lib/database/managers/authFlow.js'
import { getBodyData, getData, getParams } from '../../lib/util/common.js'
import { fakeGovernanceLog } from './fixtures/governanceLog.js'
import { fakeLock } from './fixtures/lock.js'

;(global as any).log = {}

// The export directory of the last build: each test gets its own, and the packages land in it.
let exports = ''
const made: string[] = []
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true })
})
const packages = () => fs.readdirSync(exports)

const ACME: any = { id: 'id-acme', name: 'Acme', slug: 'acme', status: 'active', engine: 'postgres', locator: 'tenant_acme', schemaVersion: '0001_init' }
const ACTOR: any = { id: 'sys-1', externalId: 'sys-ext-1', email: 'root@system.test', mfaEnabled: true, mfaLastUsedCounter: null }

function fakes(over: any = {}) {
  const requests = new Map<string, any>()
  const dropped: string[] = []
  const exported: any[] = []
  const steps: string[] = []
  const deliveries: any[] = []
  const marked: string[] = []
  // The status of the tenant's row at each step that reads its container.
  const transit: string[] = []
  const row = { status: over.destroyedTenant ? 'destroyed' : (over.status ?? 'active') }
  const container = { there: !over.containerGone }
  const lock = fakeLock()
  // The rollback of the registry's row, beside the one the fake log does of its own.
  const governanceLogManager = fakeGovernanceLog()
  const within = governanceLogManager.within
  governanceLogManager.within = async (ctx, change) => {
    const before = row.status
    try {
      return await within(ctx, change)
    } catch (error) {
      row.status = before
      throw error
    }
  }
  const spend = (id: string, token: string, maxAttempts: number) => {
    const r = requests.get(id)
    if (!r || r.consumedAt || r.tokenHash !== hashToken(token) || r.codeAttempts >= maxAttempts) return null
    r.codeAttempts += 1
    return r
  }
  const idps = [
    { tenantId: ACME.id, key: 'entra' },
    { tenantId: ACME.id, key: 'okta' },
    { tenantId: 'id-other', key: 'entra' }
  ]

  return {
    requests,
    dropped,
    exported,
    steps,
    idps,
    deliveries,
    marked,
    row,
    container,
    transit,
    held: lock.held,
    governanceLogManager,
    destructionManager: {
      isImplemented: () => true,
      openRequest: async (_c: any, data: any) => {
        // Mirrors the real manager: the token is hashed and dropped, never carried into the
        // stored row. A fake that keeps it would let the assertion below pass on code that
        // stores the token.
        const { token, code, ...rest } = data
        const record = {
          id: `req-${requests.size + 1}`,
          ...rest,
          tokenHash: hashToken(token),
          codeHash: code ? challengeMac(token, code) : null,
          codeAttempts: 0,
          consumedAt: null,
          createdAt: new Date()
        }
        requests.set(record.id, record)
        return record
      },
      findLiveRequest: async (_c: any, tenantId: string, token: string) =>
        [...requests.values()].find(
          (r) =>
            r.tenantId === tenantId &&
            r.tokenHash === hashToken(token) &&
            !r.consumedAt &&
            new Date(r.expiresAt).getTime() > Date.now()
        ) ?? null,
      checkCode: async (_c: any, id: string, input: any) => {
        const r = requests.get(id)?.codeHash ? spend(id, input.token, input.maxAttempts) : null
        if (!r) return { ok: false, remaining: 0 }
        return { ok: r.codeHash === challengeMac(input.token, input.code), remaining: input.maxAttempts - r.codeAttempts }
      },
      spendAttempt: async (_c: any, id: string, input: any) => {
        const r = spend(id, input.token, input.maxAttempts)
        return { ok: !!r, remaining: r ? input.maxAttempts - r.codeAttempts : 0 }
      },
      consumeRequest: async (_c: any, id: string, exportRef: string) => {
        const r = requests.get(id)
        if (!r || r.consumedAt) return null
        r.consumedAt = new Date()
        r.exportRef = exportRef
        return r
      }
    },
    tenantManager: {
      isImplemented: () => true,
      getTenant: async (_c: any, id: string) => {
        if (over.missingTenant || id !== ACME.id) return null
        return { ...ACME, status: row.status }
      },
      markTenantDestroyed: async (_c: any, id: string) => {
        steps.push('markTenantDestroyed')
        if (over.markFails) throw new Error('the registry is gone')
        marked.push(id)
        row.status = 'destroyed'
        return true
      },
      // Mirrors the real manager: it changes the row only from the status the caller read.
      changeTenantStatus: async (_c: any, id: string, { from, to }: any) => {
        if (id !== ACME.id || row.status !== from) return null
        row.status = to
        return { ...ACME, status: to }
      },
      // Mirrors the real manager: a destroyed row is left alone, and the answer is "unchanged".
      restoreTenant: async (_c: any, id: string) => {
        if (over.missingTenant || id !== ACME.id || row.status === 'destroyed') return false
        row.status = 'active'
        return true
      }
    },
    provider: {
      inspectContainer: async () => {
        if (!container.there) throw new Error('the schema does not exist')
        return { locator: ACME.locator, sizeBytes: 4096, rowCounts: { user: 3, widget: 17 }, schemaVersion: '0001_init' }
      },
      containerExists: async () => {
        if (over.existsFails) throw new Error('the server does not answer')
        return container.there
      },
      strategy: 'schema',
      withLock: lock.withLock,
      whenIdle: async (locator: string, _ms: number, fn: () => Promise<any>) => {
        transit.push(`idle ${locator} ${row.status}`)
        return over.stillInUse ? null : await fn()
      },
      exportContainer: async (_t: any, request: any) => {
        transit.push(`export ${row.status}`)
        await over.duringExport?.(row)
        if (over.exportFails) throw new Error('pg_dump is not available')
        if (!container.there) throw new Error('no matching schemas were found')
        fs.writeFileSync(request.target, over.emptyExport ? '' : 'x'.repeat(2048))
        const bytes = over.emptyExport ? 0 : 2048
        const result = { path: request.target, bytes, schemaVersion: '0001_init', schema: 'vm_package', rowCounts: { user: 3 }, boundFunctions: [] }
        exported.push(result)
        return result
      },
      dropContainer: async (locator: string) => {
        steps.push('dropContainer')
        if (over.dropFails) throw new Error('the server refused')
        container.there = false
        if (over.dropAnswerLost) throw new Error('the connection closed')
        dropped.push(locator)
      }
    },
    identityProviderManager: {
      isImplemented: () => !over.noIdentityProviders,
      list: async (_c: any, tenantId: string) => idps.filter((p) => p.tenantId === tenantId),
      removeAll: async (_c: any, tenantId: string) => {
        steps.push('removeAll')
        const before = idps.length
        idps.splice(0, idps.length, ...idps.filter((p) => p.tenantId !== tenantId))
        return before - idps.length
      }
    },
    challengeDeliveryManager: {
      isImplemented: () => over.delivery !== false,
      deliver: async (message: any) => {
        if (over.deliveryFails) throw new Error('SMTP refused')
        deliveries.push(message)
      }
    },
    mfaManager: {
      isImplemented: () => true,
      // A verifier answers with a DELTA: how many steps away from now the accepted code was,
      // which is zero for a code typed in its own window. A fixture answering a number no
      // verifier returns would let the replay check pass while comparing the wrong two things.
      verify: async (code: string) => (code === '123456' ? 0 : null)
    },
    systemUserManager: {
      isImplemented: () => true,
      retrieveMfaSecret: async () => (over.noSecret ? null : 'JBSWY3DPEHPK3PXP'),
      // Mirrors the real manager: it writes over a null or a lower step, and says whether it wrote.
      recordMfaCounter: async (_c: any, _id: string, counter: number) => {
        if (over.codeSpentElsewhere || (ACTOR.mfaLastUsedCounter !== null && ACTOR.mfaLastUsedCounter >= counter)) return false
        ACTOR.mfaLastUsedCounter = counter
        return true
      }
    }
  }
}

async function build(over: any = {}) {
  exports = fs.mkdtempSync(path.join(os.tmpdir(), 'destruction-'))
  made.push(exports)
  ;(global as any).config = { options: { tenants: { strategy: 'schema', engine: 'postgres' }, export_directory: exports } }
  ;(global as any).authFlows = { limits: { otpMaxAttempts: 5 } }
  const f = fakes(over)

  const server: any = fastify()
  for (const [name, value] of Object.entries(f)) {
    if (typeof value === 'object' && !Array.isArray(value) && !(value instanceof Map)) server.decorate(name, value)
  }
  // A build that cannot destroy: either the manager is absent or the data layer cannot drop a
  // container. Both are the deployment's shape, not the caller's mistake.
  if (over.noDestructionManager) {
    server.destructionManager.isImplemented = () => false
  }
  if (over.noDropSupport) {
    delete (server.provider as any).dropContainer
    delete (server.provider as any).inspectContainer
  }
  if (over.noDrain) delete (server.provider as any).whenIdle
  if (over.cannotSayIfThere) delete (server.provider as any).containerExists
  server.decorate('migrations', { version: async () => '0001_init' })
  if (over.lifecycles) server.decorate('tenantLifecycles', over.lifecycles(f.steps))
  // The owners of the uploads in the transfer manager's store, which `removeOwned` thins out.
  if (over.uploads) {
    const owners: string[] = over.uploads
    server.decorate('transferManager', {
      isImplemented: () => true,
      removeOwned: async (owns: (owner: string) => boolean) => {
        f.steps.push('removeOwned')
        if (over.uploadsFail) throw new Error('the bucket is unreachable')
        const before = owners.length
        owners.splice(0, owners.length, ...owners.filter((owner) => !owns(owner)))
        return before - owners.length
      }
    })
  }

  server.addHook('onRequest', async (req: any) => {
    req.data = () => getData(req)
    req.bodyData = () => getBodyData(req)
    req.parameters = () => getParams(req)
    req.control = { kind: 'control' }
    if (over.anonymousActor !== true) req.systemUser = over.actor ?? ACTOR
  })

  server.post('/tenants/:id/destruction-request', { config: { tenantContext: false } }, destructionRequest)
  server.delete('/tenants/:id/data', { config: { tenantContext: false } }, destroyData)
  server.post('/tenants/:id/restore', { config: { tenantContext: false } }, restore)
  await server.ready()
  return { server, ...f }
}

const ask = (server: any, id = ACME.id) =>
  server.inject({ method: 'POST', url: `/tenants/${id}/destruction-request`, payload: {} })

const destroy = (server: any, payload: any, id = ACME.id) =>
  server.inject({ method: 'DELETE', url: `/tenants/${id}/data`, payload })

describe('destruction · phase 1, what would be lost (T-6.3)', () => {
  beforeEach(() => {
    ACTOR.mfaEnabled = true
    ACTOR.mfaLastUsedCounter = null
  })
  afterEach(() => {
    ;(global as any).config = undefined
  })

  it('counts what is in the container, and says the backups keep it anyway', async () => {
    const { server } = await build()
    const res = await ask(server)
    const body = JSON.parse(res.body)

    expect(res.statusCode).toBe(200)
    // An operator about to lose a customer's data should see it counted, not estimated.
    expect(body.preview.rowCounts).toEqual({ user: 3, widget: 17 })
    expect(body.preview.sizeBytes).toBe(4096)
    // The one promise this operation cannot make, made explicit in the response itself.
    expect(body.warning).toMatch(/backup/i)
    await server.close()
  })

  it('returns the token once, and stores only its hash', async () => {
    const { server, requests } = await build()
    const body = JSON.parse((await ask(server)).body)

    expect(typeof body.token).toBe('string')
    const stored = [...requests.values()][0]
    // A leaked control plane leaks nothing that can destroy anything: the only copy of the
    // token went out in this response.
    expect(stored.token).toBe(undefined)
    expect(stored.tokenHash).toBe(hashToken(body.token))
    await server.close()
  })

  it('gives it ten minutes', async () => {
    const { server } = await build()
    const body = JSON.parse((await ask(server)).body)
    const minutes = (new Date(body.expiresAt).getTime() - Date.now()) / 60000
    expect(minutes).toBeGreaterThan(9)
    expect(minutes).toBeLessThanOrEqual(10)
    await server.close()
  })

  it('refuses a caller with no platform identity', async () => {
    const { server } = await build({ anonymousActor: true })
    expect((await ask(server)).statusCode).toBe(403)
    await server.close()
  })
})

describe('destruction · phase 2, every way it says no (T-6.3)', () => {
  it('answers 503 DESTRUCTION_NOT_AVAILABLE when the build cannot destroy', async () => {
    // 503 and not 403: the operator has the permission and typed everything right, the
    // deployment simply cannot do it. Answering 403 would send them looking for a missing
    // capability that is not the problem.
    for (const shape of [{ noDestructionManager: true }, { noDropSupport: true }, { noDrain: true }, { cannotSayIfThere: true }]) {
      const { server } = await build(shape)

      const asked = await ask(server)
      expect(asked.statusCode).toBe(503)
      expect(JSON.parse(asked.body).code).toBe('DESTRUCTION_NOT_AVAILABLE')

      const attempted = await destroy(server, { token: 'anything', slug: 'acme', otp: '123456' })
      expect(attempted.statusCode).toBe(503)
      expect(JSON.parse(attempted.body).code).toBe('DESTRUCTION_NOT_AVAILABLE')
      await server.close()
    }
  })

  beforeEach(() => {
    ACTOR.mfaEnabled = true
    ACTOR.mfaLastUsedCounter = null
  })
  afterEach(() => {
    ;(global as any).config = undefined
  })

  const open = async (over: any = {}) => {
    const ctx = await build(over)
    const body = JSON.parse((await ask(ctx.server)).body)
    return { ...ctx, token: body.token }
  }

  it('destroys, after exporting first', async () => {
    const { server, token, dropped, exported, requests } = await open()
    const res = await destroy(server, { token, slug: 'acme', otp: '123456' })

    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).destroyed).toBe(true)
    // The export ran, produced a file, and its reference is on the record: no export, no
    // destruction, and no record without the reference.
    expect(exported.length).toBe(1)
    expect(dropped).toEqual([ACME.locator])
    // The reference is the package's name, never a path of the server.
    const [written] = packages()
    expect(written).toMatch(/^acme-0001_init-/)
    expect([...requests.values()][0].exportRef).toBe(written)
    expect(JSON.parse(res.body)).toMatchObject({ exportRef: written, manifestSha256: expect.stringMatching(/^[0-9a-f]{64}$/) })
    expect(res.body).not.toContain(exports)
    // The envelope keeps the providers the destruction removes: after it, they are only there.
    const envelope = JSON.parse(fs.readFileSync(path.join(exports, written, 'envelope.json'), 'utf8'))
    expect(envelope.identityProviders.map((p: any) => p.key)).toEqual(['entra', 'okta'])
    // The package that outlives the tenant is the one a restore accepts, and nobody's slot: no
    // export replaces it and the cleanup leaves it.
    expect(JSON.parse(fs.readFileSync(path.join(exports, written, 'manifest.json'), 'utf8')).profile).toBe('operator')
    expect(envelope.slot).toBeUndefined()
    await server.close()
  })

  it("removes the tenant's identity providers, its own only, after the container", async () => {
    const { server, token, idps, steps } = await open()
    expect((await destroy(server, { token, slug: 'acme', otp: '123456' })).statusCode).toBe(200)

    // Each one carries a client secret of the customer's, in the control plane, where dropping
    // the container does not reach.
    expect(idps).toEqual([{ tenantId: 'id-other', key: 'entra' }])
    // The container goes first: a drop that fails leaves the customer able to come back whole.
    expect(steps).toEqual(['dropContainer', 'removeAll', 'markTenantDestroyed'])
    await server.close()
  })

  it("removes the tenant's uploads, its own only, after the container, and counts them in the record", async () => {
    // A tenant whose id starts like ACME's, and an upload of a deployment without tenants.
    const uploads = [`${ACME.id}/token:1`, `${ACME.id}/user:2`, `${ACME.id}-copy/token:1`, 'token:9']
    const { server, token, steps, governanceLogManager } = await open({ uploads })
    expect((await destroy(server, { token, slug: 'acme', otp: '123456' })).statusCode).toBe(200)

    // They sit in the one folder or bucket every tenant shares, which dropping the container does not reach.
    expect(uploads).toEqual([`${ACME.id}-copy/token:1`, 'token:9'])
    expect(steps).toEqual(['dropContainer', 'removeAll', 'removeOwned', 'markTenantDestroyed'])
    expect(governanceLogManager.rows.at(-1)).toMatchObject({ outcome: 'success', detail: { uploads: 2 } })
    await server.close()
  })

  it('goes on with the rest when one part cannot be removed, and a new destruction completes it without an export', async () => {
    const over: any = { uploads: [`${ACME.id}/token:1`], uploadsFail: true, lifecycles: rag() }
    const { server, token, steps, row, marked, exported, governanceLogManager } = await open(over)
    const res = await destroy(server, { token, slug: 'acme', otp: '123456' })
    expect([res.statusCode, res.json().code]).toEqual([500, 'DESTRUCTION_INCOMPLETE'])
    expect(res.json().message).toContain('uploads')
    expect(steps).toEqual(['rag export tenant.rag', 'dropContainer', 'removeAll', 'removeOwned', 'rag destroy tenant_acme'])
    expect([row.status, marked]).toEqual(['destroying', []])
    expect(governanceLogManager.rows.at(-1)).toMatchObject({
      outcome: 'failure',
      detail: { reason: 'DESTRUCTION_INCOMPLETE', containerDropped: true, left: ['uploads'], exportRef: packages()[0] }
    })

    over.uploadsFail = false
    ACTOR.mfaLastUsedCounter = null
    const again = (await ask(server)).json()
    const completed = await destroy(server, { token: again.token, slug: 'acme', otp: '123456' })
    expect([completed.statusCode, completed.json().exportRef]).toEqual([200, null])
    // The package that holds the data is the first destruction's.
    expect([exported.length, packages().length]).toEqual([1, 1])
    expect([row.status, over.uploads, marked]).toEqual(['destroyed', [], [ACME.id]])
    await server.close()
  })

  // What a package keeps for the tenant outside the container: exported with it, removed after it.
  const rag = (failDestroy = false) => (steps: string[]) => [
    {
      name: 'rag',
      export: async (_t: any, target: string) => {
        steps.push(`rag export ${path.basename(target)}`)
        fs.writeFileSync(target, 'index')
        return 5
      },
      destroy: async (place: any) => {
        steps.push(`rag destroy ${place.locator}`)
        if (failDestroy) throw new Error('the folder is busy')
      }
    }
  ]

  it('exports what the packages keep, removes it after the container, and records both (T-16.2)', async () => {
    const { server, token, steps, governanceLogManager } = await open({ lifecycles: rag() })
    const res = await destroy(server, { token, slug: 'acme', otp: '123456' })

    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).artifacts).toEqual(['rag'])
    expect(steps).toEqual([
      'rag export tenant.rag',
      'dropContainer',
      'removeAll',
      'rag destroy tenant_acme',
      'markTenantDestroyed'
    ])
    expect(governanceLogManager.rows.at(-1)).toMatchObject({
      outcome: 'success',
      detail: { artifacts: ['rag'], packages: ['rag'] }
    })
    await server.close()
  })

  it('keeps the tenant out of service when a package cannot remove its part, and does not mark it destroyed (T-16.2)', async () => {
    const { server, token, steps, row, governanceLogManager } = await open({ lifecycles: rag(true) })
    const res = await destroy(server, { token, slug: 'acme', otp: '123456' })

    expect([res.statusCode, res.json().code]).toEqual([500, 'DESTRUCTION_INCOMPLETE'])
    expect(steps).not.toContain('markTenantDestroyed')
    expect(row.status).toBe('destroying')
    expect(governanceLogManager.rows.at(-1)).toMatchObject({ outcome: 'failure', detail: { containerDropped: true, left: ['packages'] } })
    await server.close()
  })

  it('destroys without an identity provider manager', async () => {
    const { server, token, idps, dropped } = await open({ noIdentityProviders: true })
    expect((await destroy(server, { token, slug: 'acme', otp: '123456' })).statusCode).toBe(200)
    expect(dropped).toEqual([ACME.locator])
    expect(idps.length).toBe(3)
    await server.close()
  })

  it('writes the record before the data goes', async () => {
    const { server, token, requests } = await open()
    await destroy(server, { token, slug: 'acme', otp: '123456' })
    const record = [...requests.values()][0]
    // Afterwards there may be nothing left to write with.
    expect(record.consumedAt).toBeTruthy()
    await server.close()
  })

  it('refuses a token that was already spent', async () => {
    const { server, token, requests, dropped } = await open()
    // Spent by a call that stopped after writing the record, on a tenant still standing.
    for (const r of requests.values()) r.consumedAt = new Date()

    const again = await destroy(server, { token, slug: 'acme', otp: '123456' })
    expect(again.statusCode).toBe(403)
    expect(JSON.parse(again.body).code).toBe('DESTRUCTION_TOKEN_INVALID')
    expect(dropped).toEqual([])
    await server.close()
  })

  it('refuses a token a concurrent call spent during the export, and removes nothing', async () => {
    const over: any = { status: 'suspended' }
    const { server, token, requests, dropped, steps, row } = await open(over)
    // Two calls passed the check on the token together: the record is written by one of them.
    over.duringExport = () => {
      for (const r of requests.values()) r.consumedAt = new Date()
    }
    const res = await destroy(server, { token, slug: 'acme', otp: '123456' })
    expect([res.statusCode, res.json().code]).toEqual([403, 'DESTRUCTION_TOKEN_INVALID'])
    expect([dropped, steps]).toEqual([[], []])
    expect(row.status).toBe('suspended')
    await server.close()
  })

  it('refuses a code another call spent at the same moment, whatever the row this request read says', async () => {
    const { server, token, dropped, exported } = await open({ codeSpentElsewhere: true })
    const res = await destroy(server, { token, slug: 'acme', otp: '123456' })
    expect([res.statusCode, res.json().code]).toEqual([403, 'DESTRUCTION_OTP_INVALID'])
    expect([exported, dropped]).toEqual([[], []])
    await server.close()
  })

  it('reads the body alone: token, slug and code in the query string destroy nothing', async () => {
    const { server, token, dropped } = await open()
    const query = new URLSearchParams({ token, slug: 'acme', otp: '123456' })
    const res = await server.inject({ method: 'DELETE', url: `/tenants/${ACME.id}/data?${query}` })
    expect(res.statusCode).toBe(400)
    expect(dropped).toEqual([])
    await server.close()
  })

  it('answers alreadyDestroyed to the same call made twice, and drops once', async () => {
    const { server, token, dropped, marked } = await open()
    expect((await destroy(server, { token, slug: 'acme', otp: '123456' })).statusCode).toBe(200)
    expect(marked).toEqual([ACME.id])

    const again = await destroy(server, { token, slug: 'acme', otp: '123456' })
    expect(again.statusCode).toBe(200)
    expect(JSON.parse(again.body).alreadyDestroyed).toBe(true)
    expect(dropped).toEqual([ACME.locator])
    await server.close()
  })

  it('refuses to restore a destroyed tenant, or to ask for its destruction again', async () => {
    const { server } = await build({ destroyedTenant: true })
    const restored = await server.inject({ method: 'POST', url: `/tenants/${ACME.id}/restore`, payload: {} })
    // `active` would resolve requests into a container that no longer exists.
    expect(restored.statusCode).toBe(409)
    expect(JSON.parse(restored.body).code).toBe('TENANT_DESTROYED')

    const asked = await ask(server)
    expect(asked.statusCode).toBe(409)
    expect(JSON.parse(asked.body).code).toBe('TENANT_DESTROYED')
    await server.close()
  })

  it('still answers 404 to restoring a tenant that does not exist', async () => {
    const { server } = await build({ missingTenant: true })
    const res = await server.inject({ method: 'POST', url: `/tenants/${ACME.id}/restore`, payload: {} })
    expect(res.statusCode).toBe(404)
    await server.close()
  })

  it('refuses a token that expired', async () => {
    const { server, token, requests } = await open()
    for (const r of requests.values()) r.expiresAt = new Date(Date.now() - 1000)

    const res = await destroy(server, { token, slug: 'acme', otp: '123456' })
    expect(res.statusCode).toBe(403)
    await server.close()
  })

  it('refuses a token that belongs to another operator', async () => {
    const { server, token, requests } = await open()
    for (const r of requests.values()) r.systemUserId = 'sys-someone-else'

    // Handing the token to a colleague is how a two-person control becomes one person with
    // two windows open.
    const res = await destroy(server, { token, slug: 'acme', otp: '123456' })
    expect(res.statusCode).toBe(403)
    expect(JSON.parse(res.body).code).toBe('DESTRUCTION_TOKEN_INVALID')
    await server.close()
  })

  it('refuses a slug that does not match', async () => {
    const { server, token, dropped } = await open()
    const res = await destroy(server, { token, slug: 'globex', otp: '123456' })

    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.body).code).toBe('DESTRUCTION_SLUG_MISMATCH')
    expect(dropped).toEqual([])
    await server.close()
  })

  it('refuses a wrong code, and a replayed one', async () => {
    const { server, token, dropped } = await open()
    const wrong = await destroy(server, { token, slug: 'acme', otp: '000000' })
    expect(wrong.statusCode).toBe(403)
    expect(JSON.parse(wrong.body).code).toBe('DESTRUCTION_OTP_INVALID')
    // The request counts them, whichever factor it asked for.
    expect(JSON.parse(wrong.body).remaining).toBe(4)

    // The step is spent by the first use, so the same code cannot destroy a second container.
    //
    // The value is a STEP, not a delta: all three call sites store what `lib/util/mfaCounter.ts`
    // computes, so a spent step is the step a current code belongs to.
    ACTOR.mfaLastUsedCounter = Math.floor(Date.now() / 1000 / 30)
    const replayed = await destroy(server, { token, slug: 'acme', otp: '123456' })
    expect(replayed.statusCode).toBe(403)
    expect(dropped).toEqual([])
    await server.close()
  })

  it('refuses a TOTP request once the operator has no MFA left', async () => {
    const { server, token, dropped } = await open()
    ACTOR.mfaEnabled = false

    const res = await destroy(server, { token, slug: 'acme', otp: '123456' })
    expect(res.statusCode).toBe(403)
    expect(JSON.parse(res.body).code).toBe('DESTRUCTION_OTP_INVALID')
    expect(JSON.parse(res.body).message).toMatch(/again/)
    expect(dropped).toEqual([])
    await server.close()
  })

  it('does not destroy anything when the export fails', async () => {
    const { server, token, dropped, steps } = await open({ exportFails: true })
    const res = await destroy(server, { token, slug: 'acme', otp: '123456' })

    expect(res.statusCode).toBe(409)
    expect(JSON.parse(res.body).code).toBe('DESTRUCTION_EXPORT_FAILED')
    // No export, no destruction.
    expect(dropped).toEqual([])
    expect(steps).toEqual([])
    await server.close()
  })

  it('does not export nor drop anything when the intent cannot be written (F76)', async () => {
    const { server, token, exported, dropped, steps, governanceLogManager } = await open()
    governanceLogManager.record = async () => {
      throw new Error('the control plane is gone')
    }
    const res = await destroy(server, { token, slug: 'acme', otp: '123456' })

    expect(res.statusCode).toBe(500)
    expect(exported).toEqual([])
    expect(dropped).toEqual([])
    expect(steps).toEqual([])
    await server.close()
  })

  it('closes the intent with the failure when the export fails, naming no message', async () => {
    const { server, token, governanceLogManager } = await open({ exportFails: true })
    expect((await destroy(server, { token, slug: 'acme', otp: '123456' })).statusCode).toBe(409)

    const rows = governanceLogManager.rows.filter((r) => r.action === 'tenant.destroyed')
    expect(rows.map((r) => r.outcome)).toEqual(['intent', 'failure'])
    expect(rows[1]).toMatchObject({ intentId: rows[0].id, tenantId: ACME.id, detail: { reason: 'DESTRUCTION_EXPORT_FAILED' } })
    // The tool's message may carry a connection string: the row keeps a code.
    expect(JSON.stringify(rows)).not.toContain('pg_dump')
    await server.close()
  })

  it('closes the intent with the success, carrying the request and the export', async () => {
    const { server, token, governanceLogManager } = await open()
    expect((await destroy(server, { token, slug: 'acme', otp: '123456' })).statusCode).toBe(200)

    const [requested, intent, success] = governanceLogManager.rows
    expect(requested).toMatchObject({ action: 'tenant.destruction_requested', outcome: 'success', detail: { factor: 'totp' } })
    expect(intent).toMatchObject({ action: 'tenant.destroyed', outcome: 'intent', detail: { requestId: requested.detail?.requestId } })
    expect(success).toMatchObject({
      action: 'tenant.destroyed',
      outcome: 'success',
      intentId: intent.id,
      detail: { requestId: requested.detail?.requestId, exportRef: packages()[0], identityProviders: 2 }
    })
    await server.close()
  })

  it('does not accept an empty export as an export', async () => {
    const { server, token, dropped } = await open({ emptyExport: true })
    const res = await destroy(server, { token, slug: 'acme', otp: '123456' })

    expect(res.statusCode).toBe(409)
    expect(dropped).toEqual([])
    // And it does not stay behind looking like one.
    expect(packages()).toEqual([])
    await server.close()
  })

  it('asks for all three parts of the body', async () => {
    const { server, token } = await open()
    for (const payload of [{ token }, { slug: 'acme' }, { token, slug: 'acme' }]) {
      const res = await destroy(server, payload)
      expect(res.statusCode).toBe(400)
    }
    await server.close()
  })

  it('answers without an error when there is nothing left to destroy', async () => {
    const { server } = await build({ missingTenant: true })
    const res = await destroy(server, { token: 'whatever', slug: 'acme', otp: '123456' })

    // Idempotent: the second caller is told so instead of being handed an error to interpret.
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).alreadyDestroyed).toBe(true)
    await server.close()
  })

  it('counts the wrong TOTP codes on the request, and past the last one refuses the right one', async () => {
    const { server, token, dropped } = await open()
    const left: number[] = []
    for (let i = 0; i < 5; i++) left.push((await destroy(server, { token, slug: 'acme', otp: '000000' })).json().remaining)
    expect(left).toEqual([4, 3, 2, 1, 0])

    const right = await destroy(server, { token, slug: 'acme', otp: '123456' })
    expect([right.statusCode, right.json().code, right.json().remaining]).toEqual([403, 'DESTRUCTION_OTP_INVALID', 0])
    expect(right.json().message).toMatch(/again/)
    expect(dropped).toEqual([])
    await server.close()
  })

  it('writes every refusal to the governance log, with its code and the request it was about', async () => {
    const refusals: [string, any, any][] = [
      ['DESTRUCTION_TOKEN_INVALID', {}, { slug: 'acme' }],
      ['DESTRUCTION_TOKEN_INVALID', { token: 'made-up' }, {}],
      ['DESTRUCTION_TOKEN_INVALID', {}, { otherOperator: true }],
      ['DESTRUCTION_SLUG_MISMATCH', { slug: 'globex' }, {}],
      ['DESTRUCTION_OTP_INVALID', { otp: '000000' }, {}]
    ]
    for (const [reason, over, how] of refusals) {
      const { server, token, requests, governanceLogManager } = await open()
      if (how.otherOperator) for (const r of requests.values()) r.systemUserId = 'sys-someone-else'
      const res = await destroy(server, how.slug ? { slug: how.slug } : { token, slug: 'acme', otp: '123456', ...over })
      expect(res.json().code).toBe(reason)

      const written = governanceLogManager.rows.filter((r) => r.action === 'tenant.destroyed')
      expect(written).toHaveLength(1)
      expect(written[0]).toMatchObject({ outcome: 'failure', tenantId: ACME.id, detail: { reason } })
      // Known only once the token named a request; the token itself is in no row.
      expect(!!written[0].detail?.requestId).toBe(!how.slug && over.token !== 'made-up')
      expect(JSON.stringify(governanceLogManager.rows)).not.toContain(token)
      await server.close()
    }
  })
})

describe('destruction · a tenant that serves nobody while its last copy is taken (§6.2)', () => {
  beforeEach(() => {
    ACTOR.mfaEnabled = true
    ACTOR.mfaLastUsedCounter = null
  })
  afterEach(() => {
    ;(global as any).config = undefined
  })

  const run = async (over: any = {}) => {
    ACTOR.mfaLastUsedCounter = null
    const ctx = await build(over)
    const { token } = (await ask(ctx.server)).json()
    const res = await destroy(ctx.server, { token, slug: 'acme', otp: '123456' })
    const written = ctx.governanceLogManager.rows.filter((r) => r.action === 'tenant.destroyed')
    return { ...ctx, res, written }
  }

  it('is out of service before its requests are waited for, and before the export', async () => {
    const { server, res, transit, row, written } = await run()
    expect(res.statusCode).toBe(200)
    expect(transit).toEqual(['idle tenant_acme destroying', 'export destroying'])
    expect(row.status).toBe('destroyed')
    // The way back is on the record before anything starts.
    expect(written[0]).toMatchObject({ outcome: 'intent', detail: { from: 'active' } })
    await server.close()
  })

  it('gets back the status it had from every failure before the drop', async () => {
    for (const [over, http, reason] of [
      [{ exportFails: true }, 409, 'DESTRUCTION_EXPORT_FAILED'],
      [{ emptyExport: true }, 409, 'DESTRUCTION_EXPORT_FAILED'],
      [{ stillInUse: true }, 409, 'TENANT_BUSY']
    ] as const) {
      const { server, res, row, dropped, written } = await run({ ...over, status: 'suspended' })
      expect(res.statusCode).toBe(http)
      expect(row.status).toBe('suspended')
      expect(dropped).toEqual([])
      expect(written.map((r) => r.outcome)).toEqual(['intent', 'failure'])
      expect(written[1]).toMatchObject({ intentId: written[0].id, detail: { reason } })
      await server.close()
    }
  })

  it('stays out of service when the container is gone and the row could not say so', async () => {
    const { server, res, row, dropped, written } = await run({ markFails: true })
    expect(res.statusCode).toBe(500)
    expect(dropped).toEqual([ACME.locator])
    // Given its status back, it would resolve requests into a container that is gone.
    expect(row.status).toBe('destroying')
    expect(written.at(-1)).toMatchObject({ outcome: 'failure', detail: { containerDropped: true, exportRef: packages()[0] } })
    await server.close()
  })

  // A second destruction of the same tenant, with a request and a code of its own.
  const again = async (server: any) => {
    ACTOR.mfaLastUsedCounter = null
    const asked = (await ask(server)).json()
    return { asked, res: await destroy(server, { token: asked.token, slug: 'acme', otp: '123456' }) }
  }

  it('stays out of service from the drop on, removes nothing else when the drop fails, and is destroyed whole by a new request', async () => {
    const over: any = { dropFails: true }
    const { server, res, row, steps, idps, exported, written } = await run(over)
    expect([res.statusCode, res.json().code]).toEqual([500, 'DESTRUCTION_INCOMPLETE'])
    expect(row.status).toBe('destroying')
    // The container is whole, and so is what sits beside it.
    expect(steps).toEqual(['dropContainer'])
    expect(idps).toHaveLength(3)
    expect(written.at(-1)).toMatchObject({ outcome: 'failure', detail: { containerDropped: false } })

    over.dropFails = false
    const { asked, res: second } = await again(server)
    expect(asked.preview).toMatchObject({ containerGone: false, rowCounts: { user: 3, widget: 17 } })
    expect(second.statusCode).toBe(200)
    // Its container was there, so its data was exported again.
    expect(exported).toHaveLength(2)
    expect(row.status).toBe('destroyed')
    await server.close()
  })

  it('stays out of service when the answer of the drop is lost, and is completed by a new request that exports nothing', async () => {
    const over: any = { dropAnswerLost: true, status: 'suspended' }
    const { server, res, row, exported, written } = await run(over)
    expect([res.statusCode, res.json().code]).toEqual([500, 'DESTRUCTION_INCOMPLETE'])
    expect(row.status).toBe('destroying')
    expect(written.at(-1)).toMatchObject({ outcome: 'failure', detail: { containerDropped: true } })

    over.dropAnswerLost = false
    const { asked, res: second } = await again(server)
    expect(asked.preview).toMatchObject({ containerGone: true, sizeBytes: 0, rowCounts: {} })
    expect(second.json()).toMatchObject({ destroyed: true, exportRef: null, manifestSha256: null, artifacts: [] })
    expect(exported).toHaveLength(1)
    expect(row.status).toBe('destroyed')
    await server.close()
  })

  it('stays out of service when nobody can say whether the container is there', async () => {
    // Failed before the drop, on a tenant that was in service; and found out of service by an earlier one.
    for (const over of [{ exportFails: true, status: 'active' }, { status: 'destroying' }] as any[]) {
      ACTOR.mfaLastUsedCounter = null
      const ctx = await build(over)
      const { token } = (await ask(ctx.server)).json()
      over.existsFails = true
      const res = await destroy(ctx.server, { token, slug: 'acme', otp: '123456' })
      expect(res.statusCode).toBeGreaterThanOrEqual(400)
      expect([ctx.row.status, ctx.steps]).toEqual(['destroying', []])
      expect(ctx.governanceLogManager.rows.at(-1)).toMatchObject({ outcome: 'failure', detail: { containerDropped: null } })
      await ctx.server.close()
    }
  })

  it('completes the destruction of a moved tenant whose container somebody removed, without an export', async () => {
    const { server, res, row, steps, exported } = await run({ status: 'moved', containerGone: true })
    expect(res.statusCode).toBe(200)
    expect(exported).toEqual([])
    expect(steps).toEqual(['dropContainer', 'removeAll', 'markTenantDestroyed'])
    expect(row.status).toBe('destroyed')
    await server.close()
  })

  it('does not take a missing container of a tenant in service for a finished destruction', async () => {
    const { server, res, row, steps } = await run({ containerGone: true })
    // Its data went somewhere no destruction sent it: there is no copy, and the answer says so.
    expect([res.statusCode, res.json().code]).toEqual([409, 'DESTRUCTION_EXPORT_FAILED'])
    expect(steps).toEqual([])
    // Back in service it would resolve requests into nothing.
    expect(row.status).toBe('destroying')
    await server.close()
  })

  it('refuses to restore a tenant whose container is gone, and names the way out', async () => {
    const { server, row } = await build({ status: 'destroying', containerGone: true })
    const res = await server.inject({ method: 'POST', url: `/tenants/${ACME.id}/restore`, payload: {} })
    expect([res.statusCode, res.json().code]).toEqual([409, 'TENANT_CONTAINER_GONE'])
    expect(res.json().message).toContain('request its destruction')
    expect(row.status).toBe('destroying')
    await server.close()
  })

  it('removes nothing when the tenant came back into service during the export', async () => {
    const { server, res, row, dropped } = await run({ duringExport: (r: any) => (r.status = 'active') })
    expect([res.statusCode, res.json().code]).toEqual([409, 'TENANT_BUSY'])
    expect(dropped).toEqual([])
    expect(row.status).toBe('active')
    await server.close()
  })

  it('refuses a second operation on the tenant while one runs, a restore included, and restores a row left behind', async () => {
    const { server, held, row, governanceLogManager } = await build({ status: 'destroying' })
    const { token } = (await ask(server)).json()
    const back = () => server.inject({ method: 'POST', url: `/tenants/${ACME.id}/restore`, payload: {} })

    held.add(`lifecycle:${ACME.id}`)
    for (const res of [await back(), await destroy(server, { token, slug: 'acme', otp: '123456' })]) {
      expect([res.statusCode, res.json().code]).toEqual([409, 'TENANT_BUSY'])
    }
    expect(row.status).toBe('destroying')
    // No intent of this call was written, so the refusal is a record of its own.
    const written = governanceLogManager.rows.filter((r) => r.action === 'tenant.destroyed')
    expect(written).toHaveLength(1)
    expect(written[0]).toMatchObject({ outcome: 'failure', detail: { reason: 'TENANT_BUSY' } })

    // The lock is free once the process that held it is gone.
    held.clear()
    expect((await back()).statusCode).toBe(200)
    expect(row.status).toBe('active')
    await server.close()
  })
})

describe('destruction · the emailed code of an operator without MFA (§6.2)', () => {
  beforeEach(() => {
    ACTOR.mfaEnabled = false
    ACTOR.mfaLastUsedCounter = null
  })
  afterEach(() => {
    ACTOR.mfaEnabled = true
    ;(global as any).config = undefined
  })

  const open = async (over: any = {}) => {
    const ctx = await build(over)
    const res = await ask(ctx.server)
    return { ...ctx, res, body: JSON.parse(res.body) }
  }

  it('sends the code to the address on file, worded as a destruction, and stores it bound to the token', async () => {
    const { server, body, deliveries, requests } = await open()

    expect(body.factor).toEqual({ method: 'email-otp', destination: 'r***@s***.test' })
    expect(deliveries).toHaveLength(1)
    const [sent] = deliveries
    expect(sent).toMatchObject({
      channel: 'email',
      to: ACTOR.email,
      purpose: 'destruction',
      plane: 'control',
      tenantId: ACME.id,
      subjectId: ACTOR.externalId
    })
    expect(sent.code).toMatch(/^\d{6}$/)
    // The code is in the email and nowhere else: not in the response, not in the row.
    expect(JSON.stringify(body)).not.toContain(sent.code)
    const stored = [...requests.values()][0]
    expect(stored.codeHash).toBe(challengeMac(body.token, sent.code))
    expect(JSON.stringify(stored)).not.toContain(sent.code)
    await server.close()
  })

  it('asks an operator with MFA for the TOTP, and sends nothing', async () => {
    ACTOR.mfaEnabled = true
    const { server, body, deliveries } = await open()
    expect(body.factor).toEqual({ method: 'totp' })
    expect(deliveries).toEqual([])
    await server.close()
  })

  it('destroys with the emailed code, and not with a TOTP', async () => {
    const { server, body, deliveries, dropped } = await open()

    // The request was opened for the emailed code: a valid TOTP is not the factor it asked for.
    const totp = await destroy(server, { token: body.token, slug: 'acme', otp: '123456' })
    expect(totp.statusCode).toBe(403)
    expect(JSON.parse(totp.body).code).toBe('DESTRUCTION_OTP_INVALID')

    const res = await destroy(server, { token: body.token, slug: 'acme', otp: deliveries[0].code })
    expect(res.statusCode).toBe(200)
    expect(dropped).toEqual([ACME.locator])
    await server.close()
  })

  it('counts the wrong codes, and past the last one refuses the right one', async () => {
    const { server, body, deliveries, dropped } = await open()
    const wrong = deliveries[0].code === '000000' ? '000001' : '000000'

    const first = await destroy(server, { token: body.token, slug: 'acme', otp: wrong })
    expect(first.statusCode).toBe(403)
    expect(JSON.parse(first.body).code).toBe('DESTRUCTION_OTP_INVALID')
    expect(JSON.parse(first.body).message).toMatch(/4 attempt/)
    // The count is data, as on a login: the console words it from here, not from the message.
    expect(JSON.parse(first.body).remaining).toBe(4)
    for (let i = 0; i < 4; i++) await destroy(server, { token: body.token, slug: 'acme', otp: wrong })

    const right = await destroy(server, { token: body.token, slug: 'acme', otp: deliveries[0].code })
    expect(right.statusCode).toBe(403)
    expect(JSON.parse(right.body).message).toMatch(/again/)
    expect(JSON.parse(right.body).remaining).toBe(0)
    expect(dropped).toEqual([])
    await server.close()
  })

  it('answers 503 DESTRUCTION_FACTOR_NOT_AVAILABLE, before any token, when no code can reach the operator', async () => {
    for (const shape of [{ delivery: false }, { deliveryFails: true }]) {
      const { server, res, body, requests } = await open(shape)
      expect(res.statusCode).toBe(503)
      expect(body.code).toBe('DESTRUCTION_FACTOR_NOT_AVAILABLE')
      // A permission the second phase could never accept is not handed out.
      expect(body.token).toBe(undefined)
      if (shape.delivery === false) expect(requests.size).toBe(0)
      await server.close()
    }
  })

  it('answers 503 as well to an operator without an address on file', async () => {
    const { email } = ACTOR
    delete ACTOR.email
    try {
      const { server, res } = await open()
      expect(res.statusCode).toBe(503)
      await server.close()
    } finally {
      ACTOR.email = email
    }
  })
})
