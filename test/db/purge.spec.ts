//
// The fan-out behind `npx volcanic <sessions|auth-flows|access-log> --purge --tenants`. That the
// registry gives every active tenant, whatever its size, is in activeTenants.spec.ts.
//
import { expect } from 'expect'
import { purgeContainers } from '../../lib/database/purge.js'

function fleet(size: number) {
  const tenants = Array.from({ length: size }, (_, i) => ({ id: `t-${i + 1}`, status: 'active' }))
  const reads: unknown[] = []
  const layer = {
    provider: { control: () => ({ kind: 'control' }) as never, tenant: (row: { id: string }) => ({ kind: 'tenant', id: row.id }) as never },
    tenantManager: {
      listActiveTenants: async (ctx: unknown) => {
        reads.push(ctx)
        return tenants as never
      }
    }
  }
  return { layer, reads }
}

describe('database · the purge fan-out over the fleet (T-12.33)', () => {
  it('passes over the control plane first, then every active container once', async () => {
    const { layer, reads } = fleet(1050)
    const visited: string[] = []
    const result = await purgeContainers(layer, { purgeExpired: async (ctx) => (visited.push((ctx as { id?: string }).id ?? 'control'), 2) }, { tenants: true })

    expect(result).toEqual({ removed: 1051 * 2, containers: 1051 })
    expect(visited[0]).toBe('control')
    expect(new Set(visited.slice(1)).size).toBe(1050)
    expect(reads).toEqual([{ kind: 'control' }])
  })

  it('touches the control plane alone without --tenants', async () => {
    const { layer, reads } = fleet(5)
    expect(await purgeContainers(layer, { purgeExpired: async () => 3 })).toEqual({ removed: 3, containers: 1 })
    expect(reads).toEqual([])
  })
})
