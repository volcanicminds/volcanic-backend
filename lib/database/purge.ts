import { randomUUID } from 'node:crypto'
import type { DataHandle, DataProvider, TenantManagement } from '../../types/global.js'

//
// The fan-out behind `npx volcanic sessions|auth-flows|access-log --purge [--tenants]`.
//
// Here and not in the CLI so it can be proved: the walk over the registry is the part that goes
// wrong quietly, because a container it skips is not in the count it reports.
//

export interface PurgeTarget {
  purgeExpired(ctx: DataHandle): Promise<number>
}

export interface PurgeLayer {
  provider: Pick<DataProvider, 'control' | 'tenant' | 'releaseRequestScope'>
  tenantManager: Pick<TenantManagement, 'listActiveTenants'>
}

export interface PurgeResult {
  removed: number
  /** The containers purged. */
  containers: number
  /** The ones that were not, each with its cause: `control plane`, or the slug of a tenant. */
  failed: { container: string; error: Error }[]
}

/**
 * The control plane always, then every active container when `tenants` is set, each one borrowed
 * under a scope of its own and given back before the next. A container that fails keeps none of the
 * others from its turn: it is reported in `failed`.
 */
export async function purgeContainers(layer: PurgeLayer, target: PurgeTarget, options: { tenants?: boolean } = {}): Promise<PurgeResult> {
  const result: PurgeResult = { removed: 0, containers: 0, failed: [] }
  const purge = async (container: string, open: () => DataHandle | Promise<DataHandle>) => {
    try {
      result.removed += await target.purgeExpired(await open())
      result.containers += 1
    } catch (cause) {
      result.failed.push({ container, error: cause instanceof Error ? cause : new Error(String(cause)) })
    }
  }

  const control = await layer.provider.control()
  await purge('control plane', () => control)
  if (!options.tenants) return result

  for (const tenant of await layer.tenantManager.listActiveTenants(control)) {
    const scope = { requestId: `purge:${tenant.id}:${randomUUID()}` }
    await purge(tenant.slug, () => layer.provider.tenant(tenant, scope))
    await layer.provider.releaseRequestScope(scope)
  }
  return result
}
