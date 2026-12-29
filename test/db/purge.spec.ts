//
// The fan-out behind `npx volcanic <sessions|auth-flows|access-log> --purge --tenants`. That the
// registry gives every active tenant, whatever its size, is in activeTenants.spec.ts.
//
import { expect } from 'expect'
import { purgeContainers } from '../../lib/database/purge.js'

function fleet(size: number) {
  const tenants = Array.from({ length: size }, (_, i) => ({ id: `t-${i + 1}`, slug: `s-${i + 1}`, status: 'active' }))
  const reads: unknown[] = []
  const scopes: { taken: unknown[]; held: Set<unknown>; mostHeld: number } = { taken: [], held: new Set(), mostHeld: 0 }
  const layer = {
    provider: {
      control: () => ({ kind: 'control' }) as never,
      tenant: async (row: { id: string }, scope?: { requestId: string }) => {
        scopes.taken.push(scope)
        scopes.held.add(scope)
        scopes.mostHeld = Math.max(scopes.mostHeld, scopes.held.size)
        return { kind: 'tenant', id: row.id } as never
      },
      releaseRequestScope: async (scope: { requestId: string }) => void scopes.held.delete(scope)
    },
    tenantManager: {
      listActiveTenants: async (ctx: unknown) => {
        reads.push(ctx)
        return tenants as never
      }
    }
  }
  return { layer, reads, scopes }
}

describe('database · the purge fan-out over the fleet (T-12.33)', () => {
  it('passes over the control plane first, then every active container once', async () => {
    const { layer, reads } = fleet(1050)
    const visited: string[] = []
    const result = await purgeContainers(layer, { purgeExpired: async (ctx) => (visited.push((ctx as { id?: string }).id ?? 'control'), 2) }, { tenants: true })

    expect(result).toEqual({ removed: 1051 * 2, containers: 1051, failed: [] })
    expect(visited[0]).toBe('control')
    expect(new Set(visited.slice(1)).size).toBe(1050)
    expect(reads).toEqual([{ kind: 'control' }])
  })

  it('borrows each container under a scope of its own and gives it back before the next, one that fails too', async () => {
    const { layer, scopes } = fleet(3)
    const purgeExpired = async (ctx: unknown) => {
      if ((ctx as { id?: string }).id === 't-2') throw new Error('no table')
      return 1
    }
    await purgeContainers(layer, { purgeExpired }, { tenants: true })
    expect(new Set(scopes.taken).size).toBe(3)
    expect(scopes.taken).not.toContain(undefined)
    expect({ mostHeld: scopes.mostHeld, left: scopes.held.size }).toEqual({ mostHeld: 1, left: 0 })
  })

  it('touches the control plane alone without --tenants', async () => {
    const { layer, reads } = fleet(5)
    expect(await purgeContainers(layer, { purgeExpired: async () => 3 })).toEqual({ removed: 3, containers: 1, failed: [] })
    expect(reads).toEqual([])
  })

  it('goes on past a container that fails, and says which and why', async () => {
    const { layer } = fleet(4)
    const purgeExpired = async (ctx: unknown) => {
      const { id } = ctx as { id?: string }
      if (id === undefined || id === 't-2') throw new Error(`no table in ${id ?? 'control'}`)
      return 5
    }
    const result = await purgeContainers(layer, { purgeExpired }, { tenants: true })
    expect({ removed: result.removed, containers: result.containers }).toEqual({ removed: 15, containers: 3 })
    expect(result.failed.map(({ container, error }) => [container, error.message])).toEqual([
      ['control plane', 'no table in control'],
      ['s-2', 'no table in t-2']
    ])
  })
})
