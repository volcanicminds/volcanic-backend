import pg from 'pg'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import type { PgliteDatabase } from 'drizzle-orm/pglite'
import type { PGlite } from '@electric-sql/pglite'
import { sql, type SQLWrapper } from 'drizzle-orm'
import type { ControlHandle, TenantHandle, GeneralConfig, Tenant, DataRequestScope } from '../../../../types/global.js'
import { appTables, registryTables, type AppTables, type RegistryTables } from '../../schema/pg.js'
import { ContainersBusyError, RequestLeases } from '../../leases.js'
import crypto from 'node:crypto'
import fs from 'node:fs'
import {
  copyContainer,
  dumpInto,
  ExportFailedError,
  loadFrom,
  PACKAGE_SCHEMA,
  renameSchema,
  replaceSchema,
  requireTools,
  RestoreIntegrityError,
  SCRATCH_PREFIX
} from '../../containers/export.js'
import { connectionUrl, databaseOf, databaseUrl, parseConnection } from '../../containers/connection.js'
import { functionsNaming } from '../../containers/functions.js'
import { locatorRefusal } from '../../containers/names.js'
import { countRows, countsDiffer, scrubCredentials } from '../../containers/scrub.js'
import type { PackagedDump } from '../../ports.js'
import { DatabaseUnavailableError } from './connectionLoss.js'
import { assertNoTransactionControl, guardPglite, guardPool } from './guard.js'
import { assertNotControl, drizzleOnPglite, drizzleOnPool, executeOwn, lend, RESET_SETTINGS } from './lend.js'
import { firstBy } from '../../prepared.js'
import { envInt, wholeNumber } from '../../env.js'
import { sqlStateOf } from '../../sqlState.js'

//
// Postgres adapter.
//
// The one idea in this file: **a container is a set of table objects, not a connection
// setting**. `appTables('tenant_acme')` produces tables that print their own schema into the
// SQL, so choosing a tenant is choosing an object. Nothing is written to the session, so
// nothing has to be undone before the connection goes back to the pool.
//
// The two consequences worth stating:
//
//   - a request may be served by any connection of the pool without a preparation step, and
//     without a reset afterwards. That is also what makes PgBouncer in transaction mode
//     usable;
//   - raw SQL that genuinely needs `search_path` (migrations) runs inside a transaction with
//     `SET LOCAL`, which the commit or the rollback undoes by definition. Verified against
//     Postgres 16: inside the transaction the value applies, after it the connection is back
//     to the pinned one.
//
// The same code runs on PGlite: Postgres compiled to WebAssembly, inside the process,
// for development and tests. Same dialect, same tables, same migrations, same session guard;
// what it lacks is a server, so there is no pool to size, no database per tenant, no
// `pg_dump`.
//

/** Drizzle bound to PGlite, as `openPglite()` returns it. */
export type PgliteDb = PgliteDatabase & { $client: PGlite }

/** Drizzle over either driver: a pool of `pg` connections, or one PGlite instance. */
export type PgDb = NodePgDatabase | PgliteDb

/** What raw SQL answers on both drivers: `pg` and PGlite agree on `rows`, and on little else. */
export interface RawRows<T = Record<string, unknown>> {
  rows: T[]
}

export interface PostgresHandle {
  readonly kind: 'control' | 'tenant'
  readonly tenantId?: string
  /** The schema this handle addresses, when it addresses one. Raw SQL is run inside it. */
  readonly locator?: string
  /** Drizzle bound to the pool, or to PGlite. Shared: it holds no per-container state. */
  readonly db: PgDb
  /** The application tables, already qualified for this container. */
  readonly tables: AppTables
  /** The registry. Present on the control handle only: a container never carries it. */
  readonly registry?: RegistryTables
  execute<T = Record<string, unknown>>(query: SQLWrapper | string): Promise<RawRows<T>>
  transaction<T>(fn: (tx: PgDb) => Promise<T>): Promise<T>
  /** Text SQL with bound `$n` parameters, inside this container like `execute`. */
  readonly raw: RawSql
}

/** One statement of text SQL with its bound parameters. */
export type RawQuery = <T = Record<string, unknown>>(text: string, params?: unknown[]) => Promise<RawRows<T>>

/**
 * SQL written by hand, with bound parameters, for code that owns its own tables and writes its own
 * statements: a package that is not built on the ORM. Same container rule as `execute`: on a
 * tenant handle under the `schema` strategy every statement runs in a transaction with `SET LOCAL
 * search_path`, so an unqualified table is the tenant's and never the control plane's.
 */
export interface RawSql {
  query: RawQuery
  /** `run` in one transaction: committed if it resolves, rolled back if it throws. */
  transaction<T>(run: (query: RawQuery) => Promise<T>): Promise<T>
}

export interface PostgresProviderOptions {
  url?: string
  schema?: string
  poolMax?: number
  idleTimeoutMs?: number
  /** How long a query waits for a connection, from a server that does not answer or a pool all lent out. */
  connectionTimeoutMs?: number
  /** What the server allows one statement, on every pool. 0 leaves the server's own limit. */
  statementTimeoutMs?: number
  /** What the server allows a transaction that has nothing to run. 0 leaves the server's own limit. */
  idleInTransactionTimeoutMs?: number
  /** Both limits above for the work of `maintain`, an export and a restore. */
  maintenanceTimeoutMs?: number
  /**
   * How many containers may be open at once, one no request holds giving its place to the next. Under
   * `container` it bounds the pools; under `schema` a container is table objects, and it bounds a cache.
   */
  maxOpenContainers?: number
  /** How long a request waits for a container to be given back when all of them are in use. */
  containerWaitMs?: number
  /** `schema` (containers are schemas of one database) or `container` (one database each). */
  strategy?: 'schema' | 'container'
  /** Pool size of ONE container's database, under the `container` strategy. */
  containerPoolMax?: number
  /** A container idle for this long is closed and its connections given back. */
  containerIdleMs?: number
  /**
   * A pool to use instead of opening one. The seam exists so the session-state rule can be
   * proved against a double, without a database: a test hands in a recording pool and reads
   * back every statement the data layer emitted.
   */
  pool?: pg.Pool
  /**
   * Drizzle on a PGlite instance, used instead of a pool; `openPglite()` builds one.
   * The provider owns it from here on: `shutdown()` closes it.
   */
  pglite?: PgliteDb
}

const DEFAULT_SCHEMA = 'public'

/** A day: the longest limit the environment may ask for, far below what the server can hold. */
const MAX_TIMEOUT_MS = 86_400_000

/** The declared string, or the one the `DB_*` variables make. Each of them is taken as it is written, never decoded. */
function connectionStringFrom(options: PostgresProviderOptions): string {
  if (options.url) return options.url
  return connectionUrl({
    host: process.env.DB_HOST || '127.0.0.1',
    port: process.env.DB_PORT || '5432',
    user: process.env.DB_USERNAME || 'vminds',
    password: process.env.DB_PASSWORD || 'vminds',
    database: process.env.DB_NAME || 'vminds',
    parameters: {}
  })
}

/** The database of one tenant while it is open: its pool, and when it was last taken or given back. */
interface OpenContainer {
  pool: pg.Pool
  db: NodePgDatabase
  tables: AppTables
  usedAt: number
}

/** A request waiting for its container to be opened. */
interface Waiter {
  serve(entry: OpenContainer): void
  refuse(error: Error): void
}

/** How long a pool that is ending keeps its place among the open ones. */
const LEAVING_MS = 1000

const closedLayer = () => new Error('The data layer is closed: no container can be opened')

export class PostgresProvider {
  /** Absent on PGlite, which has one session and no pool. */
  private readonly pool: pg.Pool | null
  /** Present on PGlite only. */
  private readonly pglite: PGlite | null
  private readonly db: PgDb
  /** Which driver runs underneath. The dialect is Postgres either way. */
  readonly engine: 'postgres' | 'pglite'
  /** Locks held by this process: the PGlite form of an advisory lock (`withLock`). */
  private readonly heldLocks = new Set<string>()
  private readonly controlSchema: string
  private readonly registry: RegistryTables
  private readonly controlHandle: PostgresHandle
  /** Qualified table sets, keyed by schema. Plain objects: no connection is held here. */
  private readonly containers = new Map<string, AppTables>()
  private readonly maxOpenContainers: number
  private readonly leases = new RequestLeases()
  /** Absent on PGlite: there is no server, so what needs one asks `serverUrl()` and is refused by name. */
  private readonly url: string | null
  readonly strategy: 'schema' | 'container'
  private readonly containerPoolMax: number
  private readonly containerIdleMs: number
  private readonly containerWaitMs: number
  private readonly connectionTimeoutMs: number
  private readonly statementTimeoutMs: number
  private readonly idleInTransactionTimeoutMs: number
  private readonly maintenanceTimeoutMs: number
  /** False when the pool was handed in: there is no server to open a second one on. */
  private readonly ownsPool: boolean

  //
  // Live container databases, most recently used last.
  //
  // Only the `container` strategy has these, and only they cost anything: under `schema` a
  // container is a set of table objects on the shared pool, so "open" means nothing. Here an
  // open container is a POOL, which is at least one connection held on the server, and the
  // measured constraint is the connection and not the ORM: at `max_connections = 100`, 150
  // containers each holding one fail with "too many clients".
  //
  // So they are opened on demand, bounded well below what the server allows, and closed when
  // idle. Twenty live containers serving three hundred tenants is the shape; one pool per tenant
  // is the shape that stops working on the day the sales team succeeds.
  //
  // The bound holds whatever the load: a pool is opened only when there is a place for it, and a
  // place is made by closing the oldest container nobody holds. When every one is held the next
  // request waits its turn, and is refused when its time is over.
  //
  private readonly openContainers = new Map<string, OpenContainer>()
  /** Pools on their way out, for the shutdown to wait for. */
  private readonly closing = new Set<Promise<void>>()
  /** How many of them still count against the bound. */
  private leaving = 0
  /** Who waits for a container that is not open, by container, first come first served. */
  private readonly waitingForRoom = new Map<string, Set<Waiter>>()
  private warnedBusyAt = 0
  /** The leases behind the handles of `openContainer`, given back by `closeContainer`. */
  private readonly handedOut = new WeakMap<object, DataRequestScope>()
  private sweeper: ReturnType<typeof setInterval> | null = null
  private closed: Promise<void> | null = null

  constructor(options: PostgresProviderOptions = {}) {
    // It is written into the options of every connection, where a space would start another one.
    this.controlSchema = assertLocator(options.schema || DEFAULT_SCHEMA)
    // Each has a reason to be a number of things: with none open no tenant can be served, a pool of
    // none never gives a connection, and `NaN` is under every bound and over it.
    this.maxOpenContainers = wholeNumber('tenants.containers.maxOpen', options.maxOpenContainers ?? 20, 1)
    this.strategy = options.strategy || 'schema'
    this.containerPoolMax = wholeNumber('tenants.containers.poolMax', options.containerPoolMax ?? 2, 1)
    this.containerIdleMs = options.containerIdleMs ?? 300000
    this.containerWaitMs = wholeNumber('tenants.containers.waitTimeoutMs', options.containerWaitMs ?? 5000, 0)
    const poolMax = wholeNumber('control.pool.max', options.poolMax ?? 10, 1)
    this.connectionTimeoutMs = options.connectionTimeoutMs ?? 5000
    this.statementTimeoutMs = options.statementTimeoutMs ?? 60000
    this.idleInTransactionTimeoutMs = options.idleInTransactionTimeoutMs ?? 60000
    this.maintenanceTimeoutMs = options.maintenanceTimeoutMs ?? 1800000
    this.ownsPool = !options.pglite && !options.pool

    if (options.pglite) {
      refuseContainersOnPglite(this.strategy)
      this.engine = 'pglite'
      this.url = null
      this.pool = null
      // The pool's refusal below, on the one session PGlite has.
      this.pglite = guardPglite(options.pglite.$client)
      this.db = drizzleOnPglite(options.pglite)
    } else {
      this.engine = 'postgres'
      this.url = connectionStringFrom(options)
      this.pglite = null

      // A pool handed in is the caller's, and so are its listeners.
      const pool =
        options.pool ??
        reportIdleErrors(
          new pg.Pool({
            ...this.connectionConfig(this.url),
            max: poolMax,
            idleTimeoutMillis: options.idleTimeoutMs ?? 30000,
            options: this.pinnedToControl()
          }),
          'the control plane'
        )

      // From here on the pool refuses to carry a session `search_path`.
      // The check sits on the driver rather than on this class so it also covers raw SQL
      // written by a consumer through `handle.execute`.
      this.pool = guardPool(pool)
      this.db = drizzleOnPool(this.pool)
    }

    this.registry = registryTables(this.controlSchema)
    this.controlHandle = this.buildHandle('control', appTables(this.controlSchema), undefined, this.controlSchema)
  }

  /**
   * How every connection of this provider is made, whichever database it reaches. The string is read
   * here first: the error of the driver would carry it, and with it the password, into the logs.
   */
  private connectionConfig(connectionString: string, statementMs = this.statementTimeoutMs, idleMs = this.idleInTransactionTimeoutMs) {
    parseConnection(connectionString)
    return {
      connectionString,
      connectionTimeoutMillis: this.connectionTimeoutMs,
      statement_timeout: statementMs,
      idle_in_transaction_session_timeout: idleMs
    }
  }

  /**
   * Pinned once, at connect time, identical on every connection of the control database:
   * configuration, not session state. It matters only for the control plane in `public`, which
   * Drizzle cannot qualify (docs/SCHEMA_V5.md §1).
   */
  private pinnedToControl(): string {
    return `-c search_path=${this.controlSchema}`
  }

  /** `on` is a pool other than the control one: the copy an export works on, or the pool of `maintain`. */
  private buildHandle(
    kind: 'control' | 'tenant',
    tables: AppTables,
    tenantId?: string,
    locator?: string,
    on?: { pool: pg.Pool; db: PgDb }
  ): PostgresHandle {
    const db = on?.db ?? this.db
    const pool = on?.pool ?? this.pool

    //
    // RAW SQL on a tenant handle runs inside the container.
    //
    // Choosing a container is choosing table objects, and that works because drizzle prints
    // the schema into the SQL it builds. Raw SQL has no table objects: `execute('select ...
    // from widget')` is a string, so on its own it resolves against the connection's pinned
    // `search_path` and reads the CONTROL plane, silently, from a handle whose whole meaning
    // is "inside this customer's data". That is the one place qualification cannot reach.
    //
    // So a raw statement on a tenant handle is wrapped in a transaction with `SET LOCAL`,
    // which is the use of `search_path` the session-state rule allows: undone by the commit,
    // never left on a pooled connection. Statements built from the qualified tables are
    // unaffected, because they already name their schema.
    //
    const enter = async (tx: { execute(query: SQLWrapper): Promise<unknown> }) => {
      if (locator) await executeOwn(tx, sql.raw(enterSchema(locator)))
    }

    const execute: PostgresHandle['execute'] =
      kind === 'tenant' && locator
        ? async (query) => {
            assertNotControl(query)
            return (await db.transaction(async (tx) => {
              await enter(tx)
              return await tx.execute(query as never)
            })) as never
          }
        : (query) => db.execute(query as never) as never

    const transaction: PostgresHandle['transaction'] =
      kind === 'tenant' && locator
        ? (fn) =>
            db.transaction(async (tx) => {
              await enter(tx)
              return await fn(tx as never)
            }) as never
        : (fn) => db.transaction(fn as never) as never

    // The control handle needs no `SET LOCAL`: its pool is pinned to the control schema already.
    const inside = kind === 'tenant' ? locator : undefined
    const raw = pool ? poolRawSql(pool, inside) : pgliteRawSql(this.pglite!, inside)

    return {
      kind,
      tenantId,
      locator,
      db,
      tables,
      registry: kind === 'control' ? this.registry : undefined,
      execute,
      transaction,
      raw
    }
  }

  /**
   * Refuses to start when the configured pools cannot fit in the server.
   *
   * The arithmetic is the measured constraint: what runs out first is connections, not memory
   * and not ORM objects. `maxOpen` live containers, which is as many as are ever open, times the
   * pool of each, plus the control pool, has to fit under `max_connections` with room for
   * everything else that talks to this server. Discovering that at the two-hundredth tenant means
   * discovering it in production, so it is checked once, at boot, and it is fatal.
   *
   * The reserve is not a safety blanket: `max_connections` includes superuser slots,
   * replication, the monitoring agent, the operator's own psql and the connections this provider
   * opens for a lock, an export or `maintain`. A framework that plans to
   * use all of it plans to be the reason nobody can log in to fix it.
   */
  async assertConnectionBudget(onFatal?: (message: string) => void): Promise<void> {
    if (this.strategy !== 'container') return

    const fail =
      onFatal ||
      ((message: string) => {
        if (globalThis.log?.f) globalThis.log.fatal(message)
        process.exit(1)
      })

    let available: number
    try {
      const result = await this.db.execute(sql.raw('show max_connections'))
      available = Number(result.rows?.[0]?.max_connections ?? 0)
    } catch (e) {
      return fail(`Startup: cannot read max_connections to size the container pools: ${(e as Error)?.message}`)
    }
    if (!Number.isFinite(available) || available <= 0) return

    const RESERVE = 20
    const controlPool = Number((this.pool as unknown as { options?: { max?: number } }).options?.max ?? 10)
    const wanted = this.maxOpenContainers * this.containerPoolMax + controlPool
    if (wanted + RESERVE > available) {
      return fail(
        `Startup: the container pools do not fit. ${this.maxOpenContainers} live containers x ${this.containerPoolMax} ` +
          `connections plus the control pool is ${wanted}, the server allows ${available}, and ${RESERVE} are left for ` +
          'everything else that talks to it. Lower tenants.containers.maxOpen or poolMax, or raise max_connections.'
      )
    }

    if (this.maxOpenContainers > 100 && globalThis.log?.w) {
      globalThis.log.warn(
        `Postgres: ${this.maxOpenContainers} live containers is past where PgBouncer in transaction mode is the ` +
          'recommended configuration. The framework holds no session state, so it is already compatible.'
      )
    }
  }

  /** The control plane: the registry, the system users, and the application data when there are no tenants. */
  control(): ControlHandle {
    return this.controlHandle as unknown as ControlHandle
  }

  /**
   * A tenant's container. The registry row says where it is, and the caller has just read it:
   * reading it again here would be a second registry query on every request. The tables
   * are built once per locator and cached, because they are objects and cost nothing to keep;
   * the bound exists for the `container` strategy, where a live container also means a
   * live pool.
   */
  async tenant(row: Tenant, scope: DataRequestScope): Promise<TenantHandle> {
    if (row.status !== 'active') throw new Error(`Tenant '${row.slug}' is ${row.status}`)
    return (await this.forLocator(row.locator, row.id, scope)) as unknown as TenantHandle
  }

  /**
   * Builds (or reuses) the handle for a container, without going through the registry.
   *
   * Async because under the `container` strategy it may have to open a pool, and one entry
   * point that sometimes opens a connection is better than two that differ by strategy: the
   * caller asks for a container, and where that container lives is the adapter's business.
   *
   * `scope` holds the container until `releaseRequestScope(scope)`. `withContainer` does both.
   */
  async forLocator(locator: string, tenantId: string, scope: DataRequestScope): Promise<PostgresHandle> {
    // Validated BEFORE it is used as a cache key or a database name: it reaches `pgSchema()`,
    // which prints it into every statement built from these tables, and `CREATE DATABASE`,
    // which cannot parameterise it. A locator that has not been through here has no business
    // being remembered either.
    assertLocator(locator)
    this.leases.take(scope, locator)

    if (this.strategy === 'container') return await this.openContainer_(locator, tenantId)

    let tables = this.containers.get(locator)
    if (tables) {
      // Reinsert so the key order is recency, not first use: without this the bound evicts
      // the container the whole deployment is hammering and keeps the idle ones.
      this.containers.delete(locator)
    } else {
      tables = appTables(locator)
    }
    this.containers.set(locator, tables)
    this.evictContainers()

    return this.buildHandle('tenant', tables, tenantId, locator)
  }

  /** Runs `fn` on a container, held from its first query to its last: for work no request scope covers. */
  async withContainer<T>(locator: string, tenantId: string, fn: (handle: TenantHandle) => Promise<T>): Promise<T> {
    return await this.holding(locator, 'container', async (scope) => {
      return await fn((await this.forLocator(locator, tenantId, scope)) as unknown as TenantHandle)
    })
  }

  /** Runs `fn` under a lease of its own on the container, whether or not `fn` opens it. */
  private async holding<T>(locator: string, label: string, fn: (scope: DataRequestScope) => Promise<T>): Promise<T> {
    const scope: DataRequestScope = { requestId: `${label}:${locator}:${crypto.randomUUID()}` }
    this.leases.take(scope, assertLocator(locator))
    try {
      return await fn(scope)
    } finally {
      await this.releaseRequestScope(scope)
    }
  }

  /**
   * Runs `fn` on connections of its own, whose statements may take as long as a purge or a count of
   * every row does: on the container of `tenant`, held meanwhile, or on the control plane when it is
   * null. The limits of a request stay on the pools the requests use. PGlite has no server and no
   * limits, and there the handle is the ordinary one.
   */
  async maintain<T>(tenant: Pick<Tenant, 'id' | 'locator'> | null, fn: (handle: ControlHandle | TenantHandle) => Promise<T>): Promise<T> {
    if (!tenant) return await this.onMaintenancePool(null, this.controlHandle, fn)
    const { id, locator } = tenant
    return await this.holding(locator, 'maintenance', async (scope) =>
      this.ownsPool ? await this.onMaintenancePool({ id, locator }, null, fn) : await fn((await this.forLocator(locator, id, scope)) as never)
    )
  }

  private async onMaintenancePool<T>(
    tenant: Pick<Tenant, 'id' | 'locator'> | null,
    ordinary: PostgresHandle | null,
    fn: (handle: ControlHandle | TenantHandle) => Promise<T>
  ): Promise<T> {
    if (!this.ownsPool) return await fn(ordinary as never)
    const server = this.serverUrl('Maintenance')
    const apart = tenant && this.strategy === 'container'
    const pool = this.openMaintenancePool(
      apart ? databaseUrl(server, tenant.locator) : server,
      `the maintenance of ${tenant?.locator ?? 'the control plane'}`,
      apart ? undefined : this.pinnedToControl()
    )
    try {
      const db = drizzleOnPool(pool)
      if (apart) return await fn(this.buildContainerHandle({ pool, db, tables: appTables('public') }, tenant.id) as never)
      const handle = tenant
        ? this.buildHandle('tenant', appTables(tenant.locator), tenant.id, tenant.locator, { pool, db })
        : this.buildHandle('control', appTables(this.controlSchema), undefined, this.controlSchema, { pool, db })
      return await fn(handle as never)
    } finally {
      await pool.end().catch(() => undefined)
    }
  }

  /**
   * One database per tenant: its own pool, opened on demand and closed when idle.
   *
   * The tables are UNQUALIFIED here, deliberately. Under `schema` the container is a schema
   * name printed into the SQL; under `container` the container is the database the connection
   * is attached to, so qualifying would name a schema that does not exist. That is also why
   * this handle carries no locator: there is no `SET LOCAL search_path` to do, because raw SQL
   * is already inside the right database.
   */
  private async openContainer_(locator: string, tenantId: string): Promise<PostgresHandle> {
    if (this.closed) throw closedLayer()
    const live = this.openContainers.get(locator)
    if (live) this.touch(locator, live)
    return this.buildContainerHandle(live ?? (await this.placeFor(locator)), tenantId)
  }

  /** The container `locator`, opened as soon as there is a place for it and nobody came before. */
  private async placeFor(locator: string): Promise<OpenContainer> {
    return await new Promise<OpenContainer>((resolve, reject) => {
      const waiters = this.waitingForRoom.get(locator) ?? new Set<Waiter>()
      this.waitingForRoom.set(locator, waiters)
      const timer = setTimeout(() => {
        // A place is on its way for each container that is closing: the first in the queue are to have it.
        if ([...this.waitingForRoom.keys()].indexOf(locator) < this.leaving) return
        waiters.delete(waiter)
        if (!waiters.size) this.waitingForRoom.delete(locator)
        this.warnBusy()
        reject(new ContainersBusyError(this.maxOpenContainers, this.containerWaitMs))
      }, this.containerWaitMs)
      const waiter: Waiter = {
        serve: (entry) => (clearTimeout(timer), resolve(entry)),
        refuse: (error) => (clearTimeout(timer), reject(error))
      }
      waiters.add(waiter)
      this.serveWaiting()
    })
  }

  /**
   * Gives the free places to the queue, from its head, then closes the oldest containers nobody
   * holds until one is leaving for each that still waits. A container in use is never closed: that
   * would cost the request its query. One that leaves keeps its place until its pool has ended,
   * because until then its connections are still open on the server.
   */
  private serveWaiting(): void {
    for (const [locator, waiters] of this.waitingForRoom) {
      if (this.openContainers.size + this.leaving >= this.maxOpenContainers) break
      this.waitingForRoom.delete(locator)
      try {
        const entry = this.openNow(locator)
        for (const waiter of waiters) waiter.serve(entry)
      } catch (error) {
        for (const waiter of waiters) waiter.refuse(error as Error)
      }
    }
    for (const locator of this.openContainers.keys()) {
      if (this.leaving >= this.waitingForRoom.size) return
      if (!this.leases.inUse(locator)) void this.closeContainer_(locator)
    }
  }

  private openNow(locator: string): OpenContainer {
    const pool = this.openPool(databaseUrl(this.serverUrl('A database per tenant'), locator), `the container ${locator}`)
    const entry = { pool, db: drizzleOnPool(pool), tables: appTables('public'), usedAt: Date.now() }
    this.openContainers.set(locator, entry)
    this.startSweeper()
    return entry
  }

  /** Once a minute: under a bound too low for its tenants this happens at every request. */
  private warnBusy(): void {
    const now = Date.now()
    if (now - this.warnedBusyAt < 60_000 || !globalThis.log?.w) return
    this.warnedBusyAt = now
    globalThis.log.warn(
      `Postgres: all the ${this.maxOpenContainers} tenant containers this process may keep open are in use, and a request for ` +
        'another one is refused with TENANT_CONTAINERS_BUSY. If it goes on, raise tenants.containers.maxOpen (TENANT_CONTAINERS_MAX_OPEN).'
    )
  }

  /** The most recently used is last, and the time of its last use is now. */
  private touch(locator: string, entry: OpenContainer): void {
    entry.usedAt = Date.now()
    this.openContainers.delete(locator)
    this.openContainers.set(locator, entry)
  }

  /** The connections of ONE database that is not the control one. */
  private openPool(connectionString: string, what: string): pg.Pool {
    const config = { ...this.connectionConfig(connectionString), max: this.containerPoolMax, idleTimeoutMillis: 10000 }
    return guardPool(reportIdleErrors(new pg.Pool(config), what))
  }

  /** The same, for work whose statements take longer than a request may. */
  private openMaintenancePool(connectionString: string, what: string, options?: string): pg.Pool {
    const limits = this.connectionConfig(connectionString, this.maintenanceTimeoutMs, this.maintenanceTimeoutMs)
    return guardPool(reportIdleErrors(new pg.Pool({ ...limits, max: this.containerPoolMax, idleTimeoutMillis: 10000, options }), what))
  }

  private buildContainerHandle(
    { pool, db, tables }: { pool: pg.Pool; db: NodePgDatabase; tables: AppTables },
    tenantId: string
  ): PostgresHandle {
    return {
      kind: 'tenant',
      tenantId,
      db,
      tables,
      registry: undefined,
      execute: (query) => db.execute(query as never) as never,
      transaction: (fn) => db.transaction(fn as never) as never,
      raw: poolRawSql(pool)
    }
  }

  /** The server's connection string. PGlite has none, so whatever needs a server is refused by name. */
  private serverUrl(what: string): string {
    if (this.url === null) {
      throw new Error(`${what} needs a Postgres server: PGlite runs inside this process and has none`)
    }
    return this.url
  }

  private closeContainer_(locator: string): Promise<void> {
    const entry = this.openContainers.get(locator)
    if (!entry) return Promise.resolve()
    this.openContainers.delete(locator)
    this.leaving++
    let gone = false
    const free = () => {
      clearTimeout(limit)
      if (gone) return
      gone = true
      this.leaving--
      this.serveWaiting()
    }
    // A pool that does not end must not keep the place for ever.
    const limit = setTimeout(free, LEAVING_MS)
    const closing = entry.pool
      .end()
      .catch((e: Error) => {
        if (globalThis.log?.w) globalThis.log.warn(`Postgres: could not close the container ${locator}: ${e?.message}`)
      })
      .finally(() => {
        this.closing.delete(closing)
        free()
      })
    this.closing.add(closing)
    return closing
  }

  /** Closes what nobody has touched for a while: an idle pool is connections held for nothing. */
  private startSweeper(): void {
    if (this.sweeper || this.containerIdleMs <= 0) return
    this.sweeper = setInterval(() => void this.closeIdleContainers(), Math.max(30000, Math.floor(this.containerIdleMs / 4)))
    // Never keep the process alive just to close idle pools.
    this.sweeper.unref?.()
  }

  /**
   * The sweep itself, separate from the timer that calls it, so it can be asked for directly.
   * A test of "an idle container is closed" that waits for a thirty-second interval is a test
   * nobody runs, and one that checks the timer was scheduled proves the schedule.
   */
  async closeIdleContainers(now = Date.now()): Promise<string[]> {
    const closed: string[] = []
    if (this.containerIdleMs <= 0) return closed

    const cutoff = now - this.containerIdleMs
    for (const [locator, entry] of [...this.openContainers.entries()]) {
      if (entry.usedAt >= cutoff || this.leases.inUse(locator)) continue
      await this.closeContainer_(locator)
      closed.push(locator)
    }
    return closed
  }

  /** Trims the cache to its bound, never dropping a container a live request is holding. */
  private evictContainers(): void {
    if (this.containers.size <= this.maxOpenContainers) return
    for (const locator of [...this.containers.keys()]) {
      if (this.containers.size <= this.maxOpenContainers) break
      if (this.leases.inUse(locator)) continue
      this.containers.delete(locator)
    }
  }

  /**
   * The single release point.
   *
   * On this adapter it gives back bookkeeping and nothing else, by design rather than by
   * omission: a container is a set of qualified table objects, so a request never holds a
   * connection between statements: each one is checked out and returned by the driver,
   * unchanged. There is no session state to undo, so no ordering to get right. A container nobody
   * holds any more may give its place to a request that is waiting for one.
   *
   * `error` is accepted, and ignored here, for the day a container gets its own pool:
   * a connection handed back after the client went away must be destroyed, not reused, and
   * this is the method that will do it. Nothing else may.
   *
   * `scope.released` belongs to the caller, which sets it before it calls: read here, it would
   * make every release look like a second one. A second release finds no lease and changes nothing.
   */
  async releaseRequestScope(scope: DataRequestScope, _error?: Error): Promise<void> {
    const free = this.leases.release(scope)
    if (this.strategy !== 'container') return this.evictContainers()
    // The idle time of a container counts from the end of its last work, however long that was.
    for (const locator of free) {
      const entry = this.openContainers.get(locator)
      if (entry) this.touch(locator, entry)
    }
    if (free.length) this.serveWaiting()
  }

  /** Runs `fn` with no request of this process on the container, or answers null after `timeoutMs` (lib/database/leases.ts). */
  async whenIdle<T>(locator: string, timeoutMs: number, fn: () => Promise<T>): Promise<T | null> {
    return await this.leases.whenIdle(locator, timeoutMs, fn)
  }

  /**
   * Writes the dump of a package at `request.target`: a customer's data, with no credential and no
   * name of this platform in it.
   *
   * The raw dump never reaches a disk. It is loaded into a scratch database, the credentials are
   * emptied there, `request.pack` treats the application's data on it, and the scratch database is
   * dumped to the target; under `schema` the copy is renamed `PACKAGE_SCHEMA` by the server as it
   * arrives, so the dump never names the locator. The rows are counted after `pack`, which may
   * remove some. The target is then loaded into a second scratch database and its rows counted
   * against the first: a file that exists is not yet a file that restores. Both scratch databases
   * are dropped, whatever happens.
   *
   * The connection string is the provider's, not the caller's: an export route reachable over HTTP
   * must not decide which database it reads from. On PGlite there is no server for `pg_dump` to
   * reach, so the export is refused.
   */
  async exportContainer(
    tenant: Tenant,
    request: { target: string; schemaVersion: string | null; pack?: (handle: TenantHandle) => Promise<void> }
  ): Promise<PackagedDump> {
    // Held while the tools read it, though they have connections of their own: a container that is
    // being copied is in use, and a destruction waits for it.
    return await this.holding(tenant.locator, 'export', () => this.exportHeld(assertLocator(tenant.locator), request))
  }

  private async exportHeld(
    locator: string,
    request: { target: string; schemaVersion: string | null; pack?: (handle: TenantHandle) => Promise<void> }
  ): Promise<PackagedDump> {
    const server = this.serverUrl('Export (pg_dump)')
    await requireTools('pg_dump', 'psql')
    const schema = this.packageSchema()
    const inner = this.innerSchema(PACKAGE_SCHEMA)
    // Read where they run, before the copy is renamed. A database of its own has no name to follow:
    // its tables sit in `public` whatever the database is called.
    const boundFunctions = schema ? await functionsNaming(this.controlHandle, locator) : []

    const rowCounts = await this.withScratch(server, async (url, handle) => {
      if (schema) await copyContainer(server, locator, url, renameSchema(locator, schema))
      else await copyContainer(databaseUrl(server, locator), null, url)
      await scrubCredentials(handle, inner)
      await request.pack?.(handle as unknown as TenantHandle)
      const counts = await countRows(handle, inner)
      await dumpInto(url, schema, fs.createWriteStream(request.target, { flags: 'wx', mode: 0o600 }))
      return counts
    })

    await this.withScratch(server, async (url, handle) => {
      await loadFrom(url, fs.createReadStream(request.target))
      const differs = countsDiffer(rowCounts, await countRows(handle, inner))
      if (differs) throw new ExportFailedError(`the dump does not load back to the rows it was made from (${differs})`)
    })

    const { size: bytes } = fs.statSync(request.target)
    return { path: request.target, bytes, schemaVersion: request.schemaVersion, schema, rowCounts, boundFunctions }
  }

  /**
   * Creates the container `locator` from a package's dump, and answers `false`, having touched
   * nothing, when a container with that name is already there.
   *
   * The dump goes through the same reader as an export, so a meta-command at the start of a line
   * is refused before `psql` runs; its SQL then runs with this provider's role, which is why the
   * caller restores only a package whose signature it verified. Under `schema` the dump arrives as
   * `PACKAGE_SCHEMA` and takes the locator's name in the same transaction. The credentials are
   * emptied again, the rows are counted against the manifest's, and on any failure the container is
   * dropped. Answers what the caller renews next: the integration tokens, whose `external_id`
   * changes, and the founder, whose password it sets, since after the scrub no password of the
   * container matches anything.
   */
  async restoreContainer(locator: string, source: { dump: string; schema: string | null; rowCounts: Record<string, number> }) {
    const server = this.serverUrl('Restore (psql)')
    const schema = this.packageSchema()
    // The dump of the other strategy would load beside the tenant instead of inside it.
    if (source.schema !== schema) {
      throw new RestoreIntegrityError(`the dump names the schema '${source.schema}', and this deployment restores '${schema}'`)
    }
    await requireTools('psql')
    if (!(await this.createContainer({ locator } as Tenant))) return null

    try {
      const dump = fs.createReadStream(source.dump)
      if (schema) await loadFrom(server, dump, replaceSchema(schema, locator))
      else await loadFrom(databaseUrl(server, locator), dump)
      return await this.maintain({ id: locator, locator }, async (opened) => {
        const handle = opened as unknown as PostgresHandle
        await scrubCredentials(handle, this.innerSchema(locator))
        const differs = countsDiffer(source.rowCounts, await countRows(handle, this.innerSchema(locator)))
        if (differs) throw new RestoreIntegrityError(differs)

        const tokens = await handle.execute<{ id: string }>(sql.raw(`select id from "token" order by id`))
        const founder = await handle.execute<{ id: string }>(
          sql.raw(`select id from "user" where is_founder and deleted_at is null order by created_at limit 1`)
        )
        return { tokenIds: (tokens.rows ?? []).map((r) => r.id), founderId: founder.rows?.[0]?.id ?? null }
      })
    } catch (error) {
      await this.dropContainer(locator)
      throw error
    }
  }

  /** Where a container's tables sit, as `information_schema` names it: under `container` the database's own `public`. */
  private innerSchema(locator: string): string {
    return this.strategy === 'container' ? 'public' : locator
  }

  /** The schema the dump of a package names: a database of its own needs none. */
  private packageSchema(): string | null {
    return this.strategy === 'schema' ? PACKAGE_SCHEMA : null
  }

  /** Why `locator` cannot name a container of this deployment, or null. */
  locatorRefusal(locator: string): string | null {
    return locatorRefusal(locator, this.url === null ? [this.controlSchema] : [this.controlSchema, databaseOf(this.url)])
  }

  /**
   * Runs `fn` on a database nobody else knows the name of, and drops it after, whatever happened.
   *
   * A database under both strategies: under `schema` a second copy of a tenant beside the first
   * would need another name before it is loaded, and only the server renames a schema safely, after
   * it is loaded. The role of this provider needs `CREATEDB` for it. The handle reads the copy as a
   * tenant's: `PACKAGE_SCHEMA` under `schema`, the database itself under `container`.
   */
  private async withScratch<T>(server: string, fn: (url: string, handle: PostgresHandle) => Promise<T>): Promise<T> {
    const scratch = `${SCRATCH_PREFIX}${crypto.randomBytes(8).toString('hex')}`
    const url = databaseUrl(server, scratch)
    await this.db.execute(sql.raw(`create database ${escapeIdentifier(scratch)}`))
    const pool = this.openMaintenancePool(url, `the scratch database ${scratch}`)
    try {
      const db = drizzleOnPool(pool)
      if (this.strategy === 'container') return await fn(url, this.buildContainerHandle({ pool, db, tables: appTables('public') }, scratch))

      const missing = await this.copyExtensions(pool)
      const handle = this.buildHandle('tenant', appTables(PACKAGE_SCHEMA), scratch, PACKAGE_SCHEMA, { pool, db })
      try {
        return await fn(url, handle)
      } catch (error) {
        if (missing.length && error instanceof ExportFailedError) error.message += `; extensions the scratch database could not get: ${missing.join(', ')}`
        throw error
      }
    } finally {
      await pool.end().catch(() => undefined)
      await this.db.execute(sql.raw(`drop database if exists ${escapeIdentifier(scratch)} with (force)`))
    }
  }

  /**
   * Gives the database of `pool` the extensions of the control one, in the same schemas: the dump of
   * a schema uses their types and never creates them. Answers the ones it could not create, which
   * matter only when a table of the tenant uses them. An extension installed in `template1` is in
   * every new database already, and asks no permission of this role.
   */
  private async copyExtensions(pool: pg.Pool): Promise<string[]> {
    const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`
    const { rows } = await this.controlHandle.execute<{ name: string; schema: string }>(
      sql.raw(
        `select e.extname as name, n.nspname as schema from pg_extension e join pg_namespace n on n.oid = e.extnamespace ` +
          `where e.extname <> 'plpgsql' order by e.oid`
      )
    )
    const missing: string[] = []
    for (const { name, schema } of rows ?? []) {
      try {
        // `public` is in every database, and the server refuses to create a `pg_` schema.
        if (schema !== 'public' && !schema.startsWith('pg_')) await pool.query(`create schema if not exists ${quoted(schema)}`)
        await pool.query(`create extension if not exists ${quoted(name)} with schema ${quoted(schema)}`)
      } catch (error) {
        missing.push(`${name} (${(error as Error).message})`)
      }
    }
    return missing
  }

  /**
   * What is in a container, for the preview of a destruction's first phase.
   *
   * Exact row counts, not estimates from the planner statistics: an operator is about to type
   * a slug by hand to destroy this, and "about 40,000 rows" is not a number to make that
   * decision on. It costs a sequential scan per table, and this runs once per destruction.
   */
  async inspectContainer(tenant: Tenant) {
    assertLocator(tenant.locator)
    const rowCounts = await this.maintain(tenant, (handle) => countRows(handle as unknown as PostgresHandle, this.innerSchema(tenant.locator)))

    const size = await this.controlHandle.execute<{ bytes: string | number }>(
      sql.raw(
        this.strategy === 'container'
          ? `select pg_database_size('${tenant.locator}')::bigint as bytes`
          : `select coalesce(sum(pg_total_relation_size(quote_ident(schemaname) || '.' || quote_ident(tablename))), 0)::bigint as bytes ` +
              `from pg_tables where schemaname = '${tenant.locator}'`
      )
    )

    return {
      locator: tenant.locator,
      sizeBytes: Number(size.rows?.[0]?.bytes ?? 0),
      rowCounts,
      schemaVersion: tenant.schemaVersion ?? null
    }
  }

  /**
   * Opens a tenant's container by id, reading its registry row. The name the manager port uses. The
   * container is held until `closeContainer(handle)`: a handle never closed keeps its place for good.
   */
  async openContainer(tenantId: string): Promise<TenantHandle> {
    const row = await firstBy<Tenant>(this.db, this.registry.tenant, 'id', tenantId)
    if (!row) throw new Error(`Tenant '${tenantId}' is not in the registry`)
    const scope: DataRequestScope = { requestId: `open:${tenantId}:${crypto.randomUUID()}` }
    try {
      const handle = await this.tenant(row, scope)
      this.handedOut.set(handle, scope)
      return handle
    } catch (error) {
      await this.releaseRequestScope(scope)
      throw error
    }
  }

  /** Gives back a handle of `openContainer`. A second call, or a handle from elsewhere, changes nothing. */
  async closeContainer(handle: TenantHandle): Promise<void> {
    const scope = this.handedOut.get(handle)
    if (!scope) return
    this.handedOut.delete(handle)
    await this.releaseRequestScope(scope)
  }

  /**
   * Creates the container of a tenant that is being provisioned: a schema, or under the
   * `container` strategy a database. Answers `false`, having touched nothing, when one with that
   * name is already there, under either strategy: it is never adopted. What is inside it is not
   * known, it may be another tenant's, and a provisioning that fails later drops the container
   * it was given.
   */
  async createContainer(tenant: Tenant): Promise<boolean> {
    const name = escapeIdentifier(tenant.locator)
    try {
      // Outside any transaction, which `CREATE DATABASE` refuses: a pooled query runs alone.
      await this.db.execute(sql.raw(this.strategy === 'container' ? `create database ${name}` : `create schema ${name}`))
      return true
    } catch (error) {
      if (sqlStateOf(error) === (this.strategy === 'container' ? DUPLICATE_DATABASE : DUPLICATE_SCHEMA)) return false
      throw error
    }
  }

  /**
   * Whether a container with this name is there. The catalogue answers, so nothing is opened, and a
   * question that fails throws: it is not a `false`.
   *
   * A database whose `DROP DATABASE` was interrupted is still in the catalogue with a connection
   * limit of -2, and the server lets nobody into it and allows only another drop: it is gone.
   */
  async containerExists(locator: string): Promise<boolean> {
    assertLocator(locator)
    const { rows } = await this.controlHandle.execute<{ found: number }>(
      this.strategy === 'container'
        ? sql`select 1 as found from pg_database where datname = ${locator} and datconnlimit <> -2`
        : sql`select 1 as found from pg_namespace where nspname = ${locator}`
    )
    return (rows ?? []).length > 0
  }

  /**
   * Drops a container: the undo of a provisioning that failed before its registry row, and the
   * step of a destruction that follows its export. Idempotent. Under `container` the
   * pool this process holds on the database goes first, and `FORCE` ends the sessions other
   * processes hold, which would otherwise make the drop fail.
   */
  async dropContainer(locator: string): Promise<void> {
    if (this.strategy === 'container') {
      assertLocator(locator)
      await this.closeContainer_(locator)
      await this.db.execute(sql.raw(`drop database if exists ${escapeIdentifier(locator)} with (force)`))
      return
    }
    await this.dropSchema(locator)
    this.containers.delete(locator)
  }

  /**
   * Creates a tenant's schema. Used by provisioning and by the test harness.
   * The name is quoted through the driver's identifier escaping, never concatenated raw.
   */
  async createSchema(locator: string): Promise<void> {
    await this.db.execute(sql.raw(`create schema if not exists ${escapeIdentifier(locator)}`))
  }

  async dropSchema(locator: string): Promise<void> {
    await this.db.execute(sql.raw(`drop schema if exists ${escapeIdentifier(locator)} cascade`))
  }

  /**
   * Runs `fn` while holding an advisory lock on a container, or answers `null` when someone
   * else already holds it.
   *
   * A DEDICATED connection, opened for the lock and closed after it, outside the pool: a Postgres
   * advisory lock belongs to the session that took it, so it has to stay on one connection for
   * the whole of `fn`, and `fn` runs its own queries through the pool. A lock holding a pooled
   * connection starves the work it guards: with a pool of one it waits for itself forever, and
   * with ten, ten exports at once stop the control plane. A connection that drops takes its lock
   * with it, on the server's side.
   *
   * `pg_try_advisory_lock` and not `pg_advisory_lock`: a fleet migrator that BLOCKS on a
   * container someone else is migrating turns two operators into a deadlock with a queue.
   * Not acquiring is an outcome to report, not a reason to wait.
   *
   * On PGlite the lock is a set in this process. Its one session takes an advisory lock it
   * already holds again (they are re-entrant), so it cannot tell two callers apart; and only
   * one process may open a PGlite database, so this process is the whole truth.
   */
  async withContainerLock<T>(locator: string, fn: () => Promise<T>): Promise<T | null> {
    assertLocator(locator)
    return this.withLock(locator, fn)
  }

  /**
   * The lock of `withContainerLock` on any name, for work that is not a migration: the export of
   * a tenant takes `export:<tenant id>:<slot>`. A locator never holds a colon, so a name with one
   * never collides with a container's lock.
   */
  async withLock<T>(name: string, fn: () => Promise<T>): Promise<T | null> {
    if (!this.pool) {
      if (this.heldLocks.has(name)) return null
      this.heldLocks.add(name)
      try {
        return await fn()
      } finally {
        this.heldLocks.delete(name)
      }
    }

    // A lock may be held for hours by work that never uses this connection: without the keep-alive
    // a firewall that drops idle connections would take the lock away unseen.
    const client = new pg.Client({ ...this.connectionConfig(this.serverUrl('A lock')), keepAlive: true })
    // An `error` event nobody listens to ends the process; the lock is gone with the connection.
    client.on('error', (e) => {
      if (globalThis.log?.w) globalThis.log.warn(`Postgres: the connection holding the lock '${name}' was closed: ${e?.message}`)
    })
    await client.connect().catch((error: unknown) => {
      throw new DatabaseUnavailableError(error)
    })
    try {
      const key = advisoryKey(name)
      const taken = await client.query('select pg_try_advisory_lock($1) as ok', [key])
      if (!taken.rows[0]?.ok) return null
      try {
        return await fn()
      } finally {
        // Refused only by a connection already closed, which has released the lock (the listener
        // above has said so): that is no reason to report the work as failed.
        await client.query('select pg_advisory_unlock($1)', [key]).catch(() => undefined)
      }
    } finally {
      await client.end()
    }
  }

  /**
   * Whether the control database answers a trivial query within `timeoutMs`: what
   * `GET /health/ready` asks. The driver destroys a connection whose query runs out of time, so a
   * stuck one never goes back to the pool.
   */
  async ping(timeoutMs: number): Promise<void> {
    if (!this.pool) {
      await this.pglite!.query('select 1')
      return
    }
    await this.pool.query({ text: 'select 1', query_timeout: timeoutMs } as pg.QueryConfig)
  }

  /**
   * Closes every pool, once: the server closes the data layer it was given, and a caller that
   * closes it as well gets the same promise.
   */
  shutdown(): Promise<void> {
    this.closed ??= this.closeAll()
    return this.closed
  }

  private async closeAll(): Promise<void> {
    if (this.sweeper) clearInterval(this.sweeper)
    this.sweeper = null
    // Refused first: a container that closes would otherwise make a place for one of them.
    for (const waiters of this.waitingForRoom.values()) for (const waiter of waiters) waiter.refuse(closedLayer())
    this.waitingForRoom.clear()
    for (const locator of [...this.openContainers.keys()]) void this.closeContainer_(locator)
    await Promise.all(this.closing)
    if (this.pglite) await this.pglite.close()
    else await this.pool?.end()
  }
}

const DUPLICATE_DATABASE = '42P04'
const DUPLICATE_SCHEMA = '42P06'

/**
 * Keeps the process alive when the server ends an idle connection: a restart, or
 * `DROP DATABASE ... WITH (FORCE)` run by another instance on a tenant this one has open. The
 * pool reports it as an `error` event, and an `error` event nobody listens to ends the process.
 * The pool has already discarded the connection; the next query opens a new one.
 */
function reportIdleErrors<T extends pg.Pool>(pool: T, what: string): T {
  pool.on('error', (e) => {
    if (globalThis.log?.w) globalThis.log.warn(`Postgres: an idle connection of ${what} was closed: ${e?.message}`)
  })
  return pool
}

/** What keeps raw SQL inside a tenant's schema, for one transaction and no longer. */
const enterSchema = (locator: string) => `set local search_path to ${escapeIdentifier(locator)}`

/**
 * `RawSql` on a `pg` pool. With a `locator` every statement runs in a transaction that entered
 * that schema; without one a single statement runs on its own.
 */
function poolRawSql(pool: pg.Pool, locator?: string): RawSql {
  const transaction: RawSql['transaction'] = (run) =>
    lend(pool, async (loan) => {
      const { client } = loan
      loan.handWritten = true
      try {
        await client.query('begin')
        if (locator) await client.query(enterSchema(locator))
        const result = await run(oneStatement((text, params) => client.query(text, params) as never))
        await client.query('commit')
        return result
      } catch (error) {
        // A connection that cannot even roll back is in an unknown state: it leaves the pool
        // instead of carrying half a transaction to the next borrower.
        await client.query('rollback').catch((rollback: Error) => {
          loan.broken ??= rollback
        })
        throw error
      }
    })
  const alone: RawQuery = (text, params) =>
    lend(pool, async (loan) => {
      loan.handWritten = true
      return (await loan.client.query(text, params)) as never
    })
  return { query: oneStatement(locator ? (text, params) => transaction((query) => query(text, params)) : alone), transaction }
}

/** `send`, for a statement that opens and ends no transaction: `RawSql.transaction` does both. */
const oneStatement =
  (send: RawQuery): RawQuery =>
  async (text, params) => {
    assertNoTransactionControl(text)
    return await send(text, params)
  }

/** `RawSql` on PGlite: the same rule, on the one session it has. */
function pgliteRawSql(pglite: PGlite, locator?: string): RawSql {
  // Asked for in the same breath as the work before it: the session serves in order, so nothing
  // else runs in between.
  const thenReset = <T>(work: Promise<T>): Promise<T> => {
    const reset = pglite.exec(RESET_SETTINGS).catch(() => undefined)
    return work.finally(() => reset)
  }
  const transaction: RawSql['transaction'] = (run) =>
    thenReset(
      pglite.transaction(async (tx) => {
        if (locator) await tx.query(enterSchema(locator))
        return await run(oneStatement((text, params) => tx.query(text, params) as never))
      })
    )
  const alone: RawQuery = (text, params) => thenReset(pglite.query(text, params) as never)
  return { query: oneStatement(locator ? (text, params) => transaction((query) => query(text, params)) : alone), transaction }
}

/**
 * A stable 64-bit key for a container name.
 *
 * Computed here rather than with `hashtext()` so the value does not depend on a Postgres
 * internal that is explicitly documented as not stable across versions: an advisory lock
 * whose key changes with a server upgrade is a lock that stops locking on the day of the
 * upgrade, silently.
 */
export function advisoryKey(locator: string): string {
  let hash = 0n
  for (const char of locator) {
    hash = (hash * 131n + BigInt(char.charCodeAt(0))) % 9223372036854775783n
  }
  // Postgres advisory keys are signed 64-bit; the modulus above keeps it in range.
  return hash.toString()
}

/** Postgres identifiers cannot be parameterized: they are validated, then quoted. */
export function escapeIdentifier(name: string): string {
  assertLocator(name)
  return `"${name}"`
}

/**
 * The one gate a schema name goes through. The name is also a cache key, and a key is a name
 * that outlives the request that brought it.
 */
export function assertLocator(name: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/i.test(name)) {
    throw new Error(`Invalid identifier '${name}': it must match [a-z_][a-z0-9_]{0,62}`)
  }
  return name
}

/**
 * Opens Drizzle on PGlite, in memory or on `dataDir`.
 *
 * Both packages are optional peers, imported here and only here: a deployment on a Postgres
 * server never needs them installed. The control schema is pinned at start, as the pool pins
 * it at connect: configuration for the life of the only session, never a `SET` the guard
 * would have to let through.
 */
export async function openPglite(options: { dataDir?: string; schema?: string } = {}): Promise<PgliteDb> {
  const schema = assertLocator(options.schema || DEFAULT_SCHEMA)
  const [{ PGlite }, { drizzle: drizzlePglite }] = await Promise.all([
    import('@electric-sql/pglite'),
    import('drizzle-orm/pglite')
  ])
  // One options object: `create()` reads its second argument only when the first is a string,
  // and a database in memory has no directory to put there.
  const client = await PGlite.create({
    dataDir: options.dataDir,
    startParams: [...PGlite.defaultStartParams, '-c', `search_path=${schema}`]
  })
  return drizzlePglite(client)
}

/**
 * A database per tenant needs a server to create it on: refused by name, and not at the first
 * tenant as a connection to a URL nobody configured.
 */
function refuseContainersOnPglite(strategy: string): void {
  if (strategy === 'container') {
    throw new Error('PGlite cannot run the container strategy: a database per tenant needs a Postgres server')
  }
}

export async function createPostgresProvider(options: GeneralConfig['options']): Promise<PostgresProvider> {
  const control = options?.control
  const tenants = options?.tenants
  const containers = tenants?.containers
  // One database per tenant only where the configuration says so: `schema` stays the
  // default and the shape everything else in the framework was built around.
  const strategy = tenants?.strategy === 'container' ? 'container' : 'schema'

  if (control?.engine === 'pglite') {
    // Tenants declared next to PGlite live in the same instance, as schemas, on its one
    // session: usable in development, refused in production by the capability check. The
    // strategy is checked before the instance opens, which takes about a second.
    refuseContainersOnPglite(strategy)
    const pglite = await openPglite({ dataDir: control.dataDir, schema: control.schema })
    return new PostgresProvider({ schema: control.schema, pglite, strategy })
  }

  return new PostgresProvider({
    url: control?.url,
    schema: control?.schema,
    poolMax: control?.pool?.max,
    idleTimeoutMs: control?.pool?.idleTimeoutMs,
    connectionTimeoutMs: control?.pool?.connectionTimeoutMs ?? envInt('DB_CONNECTION_TIMEOUT_MS', 5000, { min: 100, max: 600_000 }),
    statementTimeoutMs: control?.pool?.statementTimeoutMs ?? envInt('DB_STATEMENT_TIMEOUT_MS', 60_000, { min: 0, max: MAX_TIMEOUT_MS }),
    idleInTransactionTimeoutMs:
      control?.pool?.idleInTransactionTimeoutMs ?? envInt('DB_IDLE_IN_TRANSACTION_TIMEOUT_MS', 60_000, { min: 0, max: MAX_TIMEOUT_MS }),
    maintenanceTimeoutMs: control?.pool?.maintenanceTimeoutMs ?? envInt('DB_MAINTENANCE_TIMEOUT_MS', 1_800_000, { min: 0, max: MAX_TIMEOUT_MS }),
    // The environment is the fallback, not the override: a deployment that declared the
    // number in its configuration meant that number. The variable exists for the deployments
    // that tune from outside the repository.
    maxOpenContainers: containers?.maxOpen ?? envInt('TENANT_CONTAINERS_MAX_OPEN', 20, { min: 1, max: 10_000 }),
    containerWaitMs: containers?.waitTimeoutMs ?? envInt('TENANT_CONTAINERS_WAIT_MS', 5000, { min: 0, max: 60_000 }),
    strategy,
    containerPoolMax: containers?.poolMax,
    containerIdleMs: containers?.idleTimeoutMs
  })
}
