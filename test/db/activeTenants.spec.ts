/* eslint-disable @typescript-eslint/no-explicit-any */
//
// The loops over the whole fleet, against a real registry. The page size a deployment allows its
// clients says nothing about how many tenants there are: a loop that reads a clamped page as the
// last one leaves the containers after it without the work, and reports success.
//
import { sql } from 'drizzle-orm'
import { expect } from 'expect'
import { createTenantManager } from '../../lib/database/managers/index.js'
import { purgeContainers } from '../../lib/database/purge.js'
import { runnerFor } from '../../lib/loader/schedules.js'
import { migratedPglite, type Migrated } from './fixtures/migrated.js'

// More than two of the batches the registry is read in.
const ACTIVE = 1_001

let db: Migrated
let control: any
let saved: string | undefined
const manager = createTenantManager({ openContainer: async () => undefined as never })

describe('database · the active tenants of the registry', () => {
  before(async () => {
    saved = process.env.VOLCANIC_MAX_PAGE_SIZE
    process.env.VOLCANIC_MAX_PAGE_SIZE = '3'
    ;(global as any).log ??= {}
    db = await migratedPglite()
    control = db.control
    await control.execute(sql`
      insert into tenant (id, name, slug, strategy, engine, locator, status, deleted_at)
      select lpad(g::text, 5, '0'), 'n', 's' || g, 'schema', 'postgres', 't_' || g,
        case when g = ${ACTIVE + 1} then 'suspended' else 'active' end,
        case when g = ${ACTIVE + 2} then now() end
      from generate_series(1, ${ACTIVE + 2}) g order by (g * 7919) % 1009`)
  })

  after(async () => {
    if (saved === undefined) delete process.env.VOLCANIC_MAX_PAGE_SIZE
    else process.env.VOLCANIC_MAX_PAGE_SIZE = saved
    await db?.close()
  })

  it('lists every one of them once, whatever page size clients are allowed', async () => {
    const ids = (await manager.listActiveTenants(control)).map((t) => t.id)
    expect(ids).toEqual(Array.from({ length: ACTIVE }, (_, i) => String(i + 1).padStart(5, '0')))
    // What a client asks is still clamped.
    expect((await manager.listTenants(control, { _pageSize: '100' })).records.length).toBe(3)
  })

  it('refuses a handle that is not the control plane', async () => {
    await expect(manager.listActiveTenants(db.tenant as never)).rejects.toThrow(/control plane/)
  })

  it('is what a purge walks', async () => {
    const layer = { provider: { control: () => control, tenant: (row: any) => row, releaseRequestScope: async () => {} }, tenantManager: manager }
    const result = await purgeContainers(layer, { purgeExpired: async () => 1 }, { tenants: true })
    expect(result).toEqual({ removed: ACTIVE + 1, containers: ACTIVE + 1, failed: [] })
  })

  it('is what a job of every tenant walks', async () => {
    const provider = { control: async () => control, tenant: async (row: any) => row, releaseRequestScope: async () => {} }
    const seen = new Set<string>()
    const job = async (_ctx: unknown, run: any) => void seen.add(run.tenant.id)
    const server: any = { provider, tenantManager: manager }
    await runnerFor(server, 'sweep', { scope: 'every-tenant', concurrency: 8 } as any, job as any, new AbortController().signal)()
    expect(seen.size).toBe(ACTIVE)
  })
})
