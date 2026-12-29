import { asc, eq, gt, isNull, and, ne, notInArray, sql } from 'drizzle-orm'
import type { TenantManagement, ControlHandle, Tenant, VQuery, TenantHandle } from '../../../types/global.js'
import { executeFind } from '../query/index.js'
import { control, table, column } from './runtime.js'
import { firstBy, prepared } from '../prepared.js'

//
// The registry and the container life cycle.
//
// Every registry method demands a ControlHandle, and the compiler enforces it: a registry
// query never runs on whatever connection the pool hands over, where a `tenant` table copied
// inside a customer's schema could answer instead.
//
// The container half (create, export, destroy, migrate) is declared here and delegated to
// the provider, because "where the data is" is the adapter's business. What is NOT here on
// purpose: destroyContainer stays unimplemented until the two-phase flow and the mandatory
// export are in front of it. An irreversible operation with no ceremony is worse than a
// missing one.
//
export interface TenantProvider {
  /** `false` when a container with that locator is already there: it is left untouched, never adopted. */
  createContainer?(tenant: Tenant): Promise<boolean>
  openContainer(tenantId: string): Promise<TenantHandle>
  closeContainer?(handle: TenantHandle): Promise<void>
}

const NAME = 'tenantManager'

/** The rows one statement of `listActiveTenants` reads. */
const REGISTRY_BATCH = 500

export function createTenantManager(provider: TenantProvider): TenantManagement {
  const registry = (ctx: unknown, what: string) => {
    const handle = control(ctx, `${NAME}.${what}`)
    return { handle, tenant: table(handle, 'tenant') }
  }

  // A destroyed row is the record that the data went, and no status change may bring it back:
  // a tenant restored to `active` would resolve into a container that no longer exists.
  const alive = (tenant: ReturnType<typeof table>, id: string) =>
    and(eq(column(tenant, 'id'), id as never), ne(column(tenant, 'status'), 'destroyed' as never))

  // A row in transit belongs to the operation that put it there, which gives the status it found
  // back: an edit in between would be lost, or would open the tenant under a dump being taken.
  const still = (tenant: ReturnType<typeof table>, id: string) =>
    and(eq(column(tenant, 'id'), id as never), notInArray(column(tenant, 'status'), ['destroyed', 'destroying', 'moving'] as never[]))

  const notImplemented = (what: string, task: string) => {
    throw new Error(`${NAME}.${what} arrives with ${task}: it is not implemented in this build`)
  }

  return {
    isImplemented: () => true,

    async listTenants(ctx: ControlHandle, query?: VQuery) {
      const { handle, tenant } = registry(ctx, 'listTenants')
      return (await executeFind(handle, tenant, (query ?? {}) as never)) as never
    },

    // Not a page of `listTenants`: the page size clients are allowed would cut the fleet short,
    // and a tenant created or removed during the walk would shift the offsets of the others.
    async listActiveTenants(ctx: ControlHandle) {
      const { handle, tenant } = registry(ctx, 'listActiveTenants')
      const id = column(tenant, 'id')
      const statement = prepared(handle.db, tenant, 'activeAfter', () =>
        handle.db
          .select()
          .from(tenant)
          .where(and(eq(column(tenant, 'status'), 'active' as never), isNull(column(tenant, 'deletedAt')), gt(id, sql.placeholder('last'))))
          .orderBy(asc(id))
          .limit(REGISTRY_BATCH)
      )
      const all: Tenant[] = []
      for (;;) {
        // The empty string sorts before every id.
        const batch = (await statement.execute({ last: all.at(-1)?.id ?? '' })) as Tenant[]
        all.push(...batch)
        if (batch.length < REGISTRY_BATCH) return all
      }
    },

    // The two lookups of tenant resolution (lib/loader/tenant.ts), on every request: prepared.
    async getTenant(ctx: ControlHandle, id: string) {
      const { handle, tenant } = registry(ctx, 'getTenant')
      return await firstBy<Tenant>(handle.db, tenant, 'id', id)
    },

    async getTenantBySlug(ctx: ControlHandle, slug: string) {
      const { handle, tenant } = registry(ctx, 'getTenantBySlug')
      const statement = prepared(handle.db, tenant, 'bySlug', () =>
        handle.db
          .select()
          .from(tenant)
          .where(and(eq(column(tenant, 'slug'), sql.placeholder('slug')), isNull(column(tenant, 'deletedAt'))))
          .limit(1)
      )
      const rows = await statement.execute({ slug })
      return (rows[0] as Tenant) ?? null
    },

    /**
     * Writes the registry ROW, and nothing else.
     *
     * Creating the container right after the insert is exactly the order the creation flow
     * may not have: if the container cannot be built or migrated, a row already exists
     * pointing at a container that does not work, and the next request resolves a tenant into
     * nothing. Provisioning is orchestrated by the route
     * (build, migrate, seed, and only then record), so the row is written last and means
     * what it says.
     */
    async createTenant(ctx: ControlHandle, data: Record<string, unknown>) {
      const { handle, tenant } = registry(ctx, 'createTenant')

      const rows = await handle.db
        .insert(tenant)
        .values({
          name: String(data.name),
          slug: String(data.slug),
          strategy: String(data.strategy ?? 'schema'),
          engine: String(data.engine ?? 'postgres'),
          // Sanitised once, before it is stored, by the caller (docs/SCHEMA_V5.md §4): the
          // stored value and the used value are the same string.
          locator: String(data.locator ?? data.slug),
          config: data.config ?? {},
          // The version the container was actually brought to, recorded with the row that
          // points at it.
          schemaVersion: data.schemaVersion ?? null,
          status: 'active'
        })
        .returning()

      return rows[0] as Tenant
    },

    // The two columns an edit reaches, by name: where the data is, the version of its schema, the
    // status and the dates each belong to the operation that changes them.
    async updateTenant(ctx: ControlHandle, id: string, data: { name?: string; config?: Record<string, unknown> }) {
      const { handle, tenant } = registry(ctx, 'updateTenant')
      const values: Record<string, unknown> = { updatedAt: new Date() }
      if (data.name !== undefined) values.name = data.name
      if (data.config !== undefined) values.config = data.config

      const rows = await handle.db.update(tenant).set(values).where(still(tenant, id)).returning()
      return (rows[0] as Tenant) ?? null
    },

    async changeTenantStatus(ctx: ControlHandle, id: string, change: { from: Tenant['status']; to: Tenant['status'] }) {
      const { handle, tenant } = registry(ctx, 'changeTenantStatus')
      const rows = await handle.db
        .update(tenant)
        .set({ status: change.to, updatedAt: new Date() })
        .where(and(alive(tenant, id), eq(column(tenant, 'status'), change.from as never)))
        .returning()
      return (rows[0] as Tenant) ?? null
    },

    async suspendTenant(ctx: ControlHandle, id: string) {
      const { handle, tenant } = registry(ctx, 'suspendTenant')
      const rows = await handle.db
        .update(tenant)
        .set({ status: 'suspended', updatedAt: new Date() })
        .where(still(tenant, id))
        .returning()
      return rows.length > 0
    },

    async restoreTenant(ctx: ControlHandle, id: string) {
      const { handle, tenant } = registry(ctx, 'restoreTenant')
      const rows = await handle.db
        .update(tenant)
        .set({ status: 'active', movedTo: null, deletedAt: null, updatedAt: new Date() })
        .where(alive(tenant, id))
        .returning()
      return rows.length > 0
    },

    async softDeleteTenant(ctx: ControlHandle, id: string) {
      const { handle, tenant } = registry(ctx, 'softDeleteTenant')
      const rows = await handle.db
        .update(tenant)
        .set({ deletedAt: new Date(), status: 'archived', updatedAt: new Date() })
        .where(still(tenant, id))
        .returning()
      return rows.length > 0
    },

    /**
     * The tenant went to `destination`; its container stays until a destruction removes it. Only
     * from `moving`, where it is since before the package it went with was made: a row serving
     * requests may hold writes that package does not.
     */
    async markTenantMoved(ctx: ControlHandle, id: string, destination: string) {
      const { handle, tenant } = registry(ctx, 'markTenantMoved')
      const rows = await handle.db
        .update(tenant)
        .set({ status: 'moved', movedTo: destination, updatedAt: new Date() })
        .where(and(eq(column(tenant, 'id'), id as never), eq(column(tenant, 'status'), 'moving' as never)))
        .returning()
      return rows.length > 0
    },

    /** Written by a destruction once the container is gone; nothing moves a row out of it. */
    async markTenantDestroyed(ctx: ControlHandle, id: string) {
      const { handle, tenant } = registry(ctx, 'markTenantDestroyed')
      const rows = await handle.db
        .update(tenant)
        .set({ deletedAt: new Date(), status: 'destroyed', updatedAt: new Date() })
        .where(eq(column(tenant, 'id'), id as never))
        .returning()
      return rows.length > 0
    },

    openContainer: async (tenantId: string) => await provider.openContainer(tenantId),

    async closeContainer(handle: TenantHandle) {
      if (provider.closeContainer) await provider.closeContainer(handle)
    },

    // This entry point is not the way in: a container is migrated
    // through `layer.migrations.apply(container)` or, for the fleet, `layer.migrateTenants`.
    // Left refusing rather than made into a third door onto the same operation.
    migrateContainer: async (_tenantId: string) =>
      notImplemented('migrateContainer', 'nothing: use layer.migrations.apply() or npx volcanic migrate --tenants') as never,
    exportContainer: async () => notImplemented('exportContainer', 'T-6.2') as never,
    destroyContainer: async () => notImplemented('destroyContainer', 'T-6.3, which puts a two-phase flow and a mandatory export in front of it') as never,
    inspectContainer: async () => notImplemented('inspectContainer', 'T-6.2') as never
  }
}
