import type { TenantHandle, Tenant, GeneralConfig, DataProvider, DataRequestScope } from '../../types/global.js'

//
// The seams the adapters plug into (docs/MANAGERS_V5.md §9). Types only: no implementation
// lives here, and the core depends on these shapes rather than on an ORM — that boundary is
// enforced in CI by dependency-cruiser, and it is why swapping the engine is a phase of work
// instead of a rewrite of the framework.
//
/**
 * Declared in `types/global.d.ts` and re-exported here, not redeclared: the core cannot
 * import this file (dependency-cruiser) and two declarations of the same contract drift on
 * the first change. One name, one definition, two places allowed to see it.
 */
export type RequestScope = DataRequestScope

export interface ConnectionProvider extends DataProvider {
  /** Opens or reuses the container of a registry row, honouring the LRU limit on live containers. */
  tenant(tenant: Tenant, scope?: RequestScope): Promise<TenantHandle>
}

export interface ContainerRef {
  readonly tenantId?: string
  readonly locator: string
}

export interface Migration {
  readonly id: string
  readonly name: string
}

/** A migration a container has run, with the SHA-256 of the file it ran. */
export interface AppliedMigration {
  readonly name: string
  readonly hash: string
}

export interface MigrationRunner {
  /**
   * What the container still has to apply, up to `target` when one is named, in the order it runs:
   * the framework's files, then the project's. A container is current when this is empty, and that
   * is the only test of it: two names cannot be compared across the two folders. Refuses a
   * container that ran a file whose content is another one (`MIGRATION_CHANGED`) or whose name is
   * (`MIGRATION_RENAMED`), and a set with a file that opens or ends a transaction (`MIGRATION_TRANSACTION`).
   */
  pending(container: ContainerRef, target?: string): Promise<Migration[]>
  /** Applies the pending migrations and returns the version reached. Forward only. */
  apply(container: ContainerRef, target?: string): Promise<string>
  /** Everything the container has applied, in the order of the set. Reads the container, never a central table. */
  applied(container: ContainerRef): Promise<AppliedMigration[]>
  /** The names in `migrations` this installation does not have, or has with another content. Touches no database. */
  unknown(container: ContainerRef, migrations: readonly AppliedMigration[]): string[]
  /** The last migration the container has applied: a name to show, not a test of being current. */
  version(container: ContainerRef): Promise<string | null>
  /** The last migration of the container's set: a name to show, like `version`. Touches no database. */
  expected(container: ContainerRef): string | null
}

export interface ExportResult {
  readonly path: string
  readonly bytes: number
  readonly schemaVersion: string | null
}

/** The dump of a package: what the manifest records of it. */
export interface PackagedDump extends ExportResult {
  /** The schema the dump names, `PACKAGE_SCHEMA` under the `schema` strategy; null when it names none. */
  readonly schema: string | null
  /** Rows per table after the credentials were emptied, as the dump loads back. */
  readonly rowCounts: Record<string, number>
  /** The functions whose text names the container, which a rename does not follow (lib/database/containers/functions.ts). */
  readonly boundFunctions: string[]
}

export interface ContainerReport {
  readonly locator: string
  readonly sizeBytes: number
  readonly rowCounts: Record<string, number>
  readonly schemaVersion: string | null
  readonly lastExportAt?: string
}

export interface ContainerLifecycle {
  create(tenant: Tenant): Promise<void>
  export(tenant: Tenant, destination: string): Promise<ExportResult>
  /** Irreversible and idempotent, and only ever reached after a successful export, or on a container already gone. */
  destroy(tenant: Tenant): Promise<void>
  inspect(tenant: Tenant): Promise<ContainerReport>
  /** Whether the container is there, without opening it; throws when it cannot say. */
  exists(tenant: Tenant): Promise<boolean>
}

/** What a data layer must hand back to the framework when it starts. */
export interface DataLayer {
  provider: ConnectionProvider
  migrations: MigrationRunner
  containers: ContainerLifecycle
  managers: Record<string, unknown>
}

export type DataLayerOptions = GeneralConfig['options']
