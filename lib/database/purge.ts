import type { ControlHandle, DataHandle, Tenant, TenantManagement } from '../../types/global.js'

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
  provider: { control(): ControlHandle | Promise<ControlHandle>; tenant(tenant: Tenant): DataHandle | Promise<DataHandle> }
  tenantManager: Pick<TenantManagement, 'listActiveTenants'>
}

export interface PurgeResult {
  removed: number
  containers: number
}

/** The control plane always, then every active container when `tenants` is set. */
export async function purgeContainers(layer: PurgeLayer, target: PurgeTarget, options: { tenants?: boolean } = {}): Promise<PurgeResult> {
  const control = await layer.provider.control()
  let removed = await target.purgeExpired(control)
  let containers = 1
  if (!options.tenants) return { removed, containers }

  for (const tenant of await layer.tenantManager.listActiveTenants(control)) {
    removed += await target.purgeExpired(await layer.provider.tenant(tenant))
    containers += 1
  }
  return { removed, containers }
}
