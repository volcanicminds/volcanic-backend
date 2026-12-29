import { randomUUID } from 'node:crypto'
import type { DataHandle, DataProvider, Tenant, TenantManagement } from '../../types/global.js'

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
  provider: Pick<DataProvider, 'control' | 'tenant' | 'releaseRequestScope' | 'maintain'>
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
 * others from its turn: it is reported in `failed`. The first purge of a table that was never purged
 * takes longer than a request may, so each runs in `maintain` where the provider has it.
 */
export async function purgeContainers(layer: PurgeLayer, target: PurgeTarget, options: { tenants?: boolean } = {}): Promise<PurgeResult> {
  const { provider } = layer
  const result: PurgeResult = { removed: 0, containers: 0, failed: [] }
  const purge = async (container: string, tenant: Tenant | null) => {
    const work = (handle: DataHandle) => target.purgeExpired(handle)
    try {
      result.removed += provider.maintain ? await provider.maintain(tenant, work) : await onOrdinaryHandle(provider, tenant, work)
      result.containers += 1
    } catch (cause) {
      result.failed.push({ container, error: cause instanceof Error ? cause : new Error(String(cause)) })
    }
  }

  await purge('control plane', null)
  if (!options.tenants) return result

  for (const tenant of await layer.tenantManager.listActiveTenants(await provider.control())) await purge(tenant.slug, tenant)
  return result
}

async function onOrdinaryHandle<T>(provider: PurgeLayer['provider'], tenant: Tenant | null, work: (handle: DataHandle) => Promise<T>): Promise<T> {
  if (!tenant) return await work(await provider.control())
  const scope = { requestId: `purge:${tenant.id}:${randomUUID()}` }
  try {
    return await work(await provider.tenant(tenant, scope))
  } finally {
    await provider.releaseRequestScope(scope)
  }
}
