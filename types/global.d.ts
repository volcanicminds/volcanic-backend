/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable @typescript-eslint/no-empty-object-type */
import { FastifyRequest } from 'fastify'
export { FastifyInstance, FastifyReply } from 'fastify'
import { MfaPolicy } from '../lib/config/constants.js'
import { VQuery, VFindResult, VHeaders } from './orm.js'

export { MfaPolicy, VQuery, VFindResult, VHeaders }

/**
 * `req.user`: the row its manager answered, as it is. The identifier is the field `id` and the roles
 * are codes; `req.roles()` gives the ones this request runs with.
 */
export type AuthenticatedUser = UserRecord

/** `req.token`, the machine credential of the request. */
export type AuthenticatedToken = TokenRecord

export interface Role {
  code: string
  name: string
  description: string
  // Capabilities granted to this role (see docs/AUTHORIZATION_MODEL.md §3). Named only
  // in config, resolved at boot, never at runtime. `admin`/`public` are protected
  // built-ins and never carry capabilities (locked by the roles loader).
  capabilities?: string[]
}

export interface Roles {
  [option: string]: Role
}

// ---------------------------------------------------------------------------------------
// System identity (docs/AUTHORIZATION_V5.md §2-§4)
//
// Who administers the PLATFORM is a different thing from who administers a tenant, and it is
// a different type: if the only thing separating a super-admin from a tenant admin were which
// schema resolved the `user` table, every administrative operation would be one defect away
// from a privilege escalation.
//
// What the compiler can enforce, it does: a system role's code must start with `system:`.
// Its capabilities come from the control catalogue, the framework's plus those a project or a
// package declares in its `config/systemRoles.ts`, so the compiler suggests the framework's and
// the boot refuses the rest: a role naming a capability nobody declared is dropped, and a
// control route asking for one does not start (docs/AUTHORIZATION_V5.md §4). Nor can the
// compiler enforce the other direction, because TypeScript has no way to subtract a literal
// union from `string`: nothing stops a tenant role from writing
// `capabilities: ['tenants:destroy']`. That gap is closed at boot instead, by the router's
// integrity check (docs/AUTHORIZATION_V5.md §2.1), which refuses to start rather than warn.
// ---------------------------------------------------------------------------------------

/** The control capabilities of the framework, reserved: a project declares its own beside them. */
export type FrameworkSystemCapability =
  | 'tenants:read'
  | 'tenants'
  | 'tenants:impersonate'
  | 'tenants:destroy'
  | 'migrations'
  | 'manifest'
  | 'system-users'
  | 'access-log'
  | 'governance-log'
  | 'notices'

/** A control capability: the framework's, or one declared in a `config/systemRoles.ts`. */
export type SystemCapability = FrameworkSystemCapability | (string & {})

export interface SystemRole {
  /** Always namespaced: the prefix is what keeps the two catalogues from ever merging. */
  code: `system:${string}`
  name: string
  description: string
  capabilities?: SystemCapability[]
}

export interface SystemRoles {
  [option: string]: SystemRole
}

export interface Data {
  [option: string]: any
}

// Structural hints (manifest L1) — domain-only, optional, additive. Usually declared
// at the file-level `config` of a routes.ts (one file ≈ one resource), overridable per-route.
export interface ResourceHints {
  name?: string // canonical resource name; maps schemas → resource without heuristics
  /**
   * The path the resource lives under, when it is not the first segment of the route.
   *
   * `/system/users` is a CRUD on the platform's operators, but its first segment is `system`,
   * which it shares with the platform login and the console manifest: grouped there, its six
   * methods never take the shape of a resource and the console has no operators screen. Declared
   * per route rather than per file, because one routes.ts can serve a resource and a handful of
   * paths that are not it.
   */
  prefix?: string
  titleField?: string | string[]
  subtitleField?: string | string[]
  globalSearch?: string[] // omni-search fields (OR)
  /**
   * The fields the list sorts by, for a list that is not a Magic Query collection: every other
   * field goes out `sortable: false`, and `[]` says it sorts by none. A console offers to sort by
   * any field not marked so and sends `_sort` for it, which such a list ignores or refuses.
   */
  sort?: string[]
}

// Structural hints (manifest L1) authored in routes.ts, grouped under `config.manifest`
// to keep them separate from the operational route config (Fastify schema, controller, …).
export interface ManifestHints {
  group?: string // sidebar group hint
  resource?: ResourceHints // resource-level hints (name, titleField, …)
  input?: ActionInputHints // per route: what the body schema of a custom action cannot say
  /**
   * The route stays out of the manifest: no resource, no capability, no menu entry. For a route a
   * console serves with a page of its own, or one no generic screen can draw (a response that is
   * not a list of rows). It only hides the route from the description: the route is still served
   * and still guarded by its roles. Set on a file's `config.manifest` it covers every route of the
   * file, and a route can set `false` to come back.
   */
  exclude?: boolean
}

/**
 * What a console's action dialog needs beyond the route's body schema.
 *
 * The fields, their types and the schema's `required` come from the schema itself; this adds only
 * presentation, and `required` for a field whose absence the controller refuses with its own code
 * (a schema `required` would answer first with a generic FST_ERR_VALIDATION).
 */
export interface ActionInputHints {
  /** Body properties the dialog does not ask for: filled by the console, or optional and noise. */
  exclude?: string[]
  fields?: Record<string, { widget?: string; label?: string; placeholder?: string; required?: boolean }>
  submitLabel?: string
}

export interface RouteConfig {
  title: string
  description: string
  enable: boolean
  deprecated: boolean
  /**
   * Which plane the route acts on: 'tenant' (the default) or 'control'.
   *
   * The v4 spelling `tenantContext` is not accepted, and not translated either: the router
   * refuses to start on a route that still uses it. The conversion is
   * one line and it is in docs/MIGRATION_V4_V5.md.
   */
  scope?: 'tenant' | 'control'
  /** Reserved to the framework: a consumer's route that declares it stops the boot. */
  tenantFrom?: 'flow-state'
  /**
   * Audit trail behaviour for this route. WHAT is tracked is declared in
   * `config/tracking.ts`; this says what happens when the change cannot be written.
   *
   * `strict` defaults to true: the request fails with `TRACKING_FAILED`. Declare
   * `tracking: { strict: false }` where the trail is accessory, and the failure becomes a
   * log line. The deployment-wide default can be moved with `config.strict` in
   * `config/tracking.ts`.
   */
  tracking?: { strict?: boolean }
  tags?: string[]
  version: string
  security?: any
  params?: any
  query?: any
  body?: any
  response?: any
  consumes?: any
  rawBody?: boolean
  manifest?: ManifestHints // structural hints for the generated manifest (group + resource)
  cache?: boolean | number | RouteCache // file-level cache default (inherited by every route; per-route `cache` overrides)
}

// Per-route caching (opt-in). Authored on the route: `true` (default TTL), a number
// (TTL in seconds), or the full object. Only GET responses with a 2xx status are
// cached; `invalidates` works on any method (typically mutations).
export interface RouteCache {
  enabled?: boolean // default true when the object is present
  ttl?: number // seconds; default from global config (options.cache.ttl)
  keyGroup?: string // logical key-group for invalidation; default = the api folder (area)
  invalidates?: string | string[] // key-groups to flush after a successful (2xx) response
}

// The normalized form threaded onto a ConfiguredRoute (keyGroup always resolved).
export interface NormalizedRouteCache {
  enabled: boolean
  ttl?: number
  keyGroup: string
  invalidates?: string[]
}

export interface Route {
  method: string
  path: string
  handler: string
  /**
   * Which plane the route acts on: 'tenant' (the default) or 'control'.
   * Also accepted inside `config`, and on the file-level config as the default for the file.
   */
  scope?: 'tenant' | 'control'
  // Role objects (from the global `roles` catalog) or bare string codes; string codes
  // are resolved and validated against the catalog at load (unknown code → fail-fast).
  roles: (Role | string)[]
  // Gate on a capability: the allowed set becomes admin + every role that declares it.
  // A capability held by no role leaves the route admin-only. See docs/AUTHORIZATION_MODEL.md §3.
  requireCapability?: string
  /**
   * Answers only to a session whose person proved to be there within `STEP_UP_MAX_AGE` seconds;
   * otherwise 403 `STEP_UP_REQUIRED`. Refused at boot on a route open to `public`.
   */
  freshAuth?: boolean
  middlewares: string[]
  config?: RouteConfig
  rateLimit?: any
  cache?: boolean | number | RouteCache
}

export type Engine = 'postgres' | 'pglite'
export type TenantStrategy = 'schema' | 'container'
export type TenantResolver = 'header' | 'subdomain'

export interface PoolConfig {
  max?: number
  idleTimeoutMs?: number
  // The limits below hold on every pool, the ones of the tenants included. Each has a variable of
  // its own, read when the option is absent (docs/CONFIGURATION_V5.md §1).
  /** How long a query waits for a connection. Default 5000. */
  connectionTimeoutMs?: number
  /** How long one statement may run. Default 60000; 0 leaves the server's own limit. */
  statementTimeoutMs?: number
  /** How long a transaction may stay open with nothing to run. Default 60000; 0 leaves the server's own limit. */
  idleInTransactionTimeoutMs?: number
  /** Both limits above for an export, a restore, a purge and whatever runs in `maintain`. Default 1800000. */
  maintenanceTimeoutMs?: number
}

export interface ControlConfig {
  engine: Engine
  /** Connection string; wins over the discrete DB_* variables. */
  url?: string
  /** Postgres only: the schema the control plane lives in. Explicit, never inferred. */
  schema?: string
  pool?: PoolConfig
  /** `pglite` only: the directory of the database. Omitted, it lives in memory and ends with the process. */
  dataDir?: string
  [option: string]: unknown
}

export interface ContainersConfig {
  /** How many tenant containers are open at once, never more (docs/CONFIGURATION_V5.md §1). */
  maxOpen?: number
  idleTimeoutMs?: number
  poolMax?: number
  /** How long a request waits for one when all of them are in use, before a 503. Default 5000. */
  waitTimeoutMs?: number
}

export interface TenantsConfig {
  strategy: TenantStrategy
  engine: Engine
  /** How the tenant is resolved for requests that carry no token. Never `query`. */
  resolver?: TenantResolver
  headerKey?: string
  /** Which label of the hostname carries the tenant, when resolver is `subdomain`. */
  subdomainLevel?: number
  containers?: ContainersConfig
  migrations?: {
    checkOnResolve?: boolean
    refuseStartIfControlBehind?: boolean
  }
  [option: string]: unknown
}

// ---------------------------------------------------------------------------------------
// Data handles (docs/MANAGERS_V5.md §1)
//
// Two nominal types, so the compiler forbids passing a tenant connection where a control
// one is required. The brands are phantom: nothing exists at runtime. The core declares
// them WITHOUT naming an ORM: naming one would tie files outside the data layer to it. The
// data layer re-exports them widened to its own
// client and offers an accessor for the rare hand-written query.
// ---------------------------------------------------------------------------------------
declare const controlBrand: unique symbol
declare const tenantBrand: unique symbol

/** A connection bound to the control plane: the tenant registry and the system users. */
export type ControlHandle = { readonly [controlBrand]: true }

/** A connection bound to one tenant container: a schema, a database, or a file. */
export type TenantHandle = { readonly [tenantBrand]: true; readonly tenantId: string }

/** Application data: the tenant container when tenancy is on, the control plane when it is not. */
export type DataHandle = ControlHandle | TenantHandle

/**
 * What one request borrows from the data layer.
 *
 * It exists so that giving it back has ONE address: a release written twice, an `onResponse`
 * hook and a listener on `reply.raw`, can run in the wrong order and put a tenant's
 * `search_path` back into the pool. One scope, one release, and a second call is a no-op
 * rather than a double free.
 *
 * The borrower is the object, not `requestId`: whoever borrows makes its own scope, and gives back
 * that same one.
 */
export interface DataRequestScope {
  /** A name for the logs. Two scopes may carry the same one. */
  readonly requestId: string
  tenantId?: string
  /** The core's own mark that it has given the scope back. A provider neither reads nor sets it. */
  released?: boolean
}

/**
 * The data layer seam the core is allowed to know about. No ORM, no connection type, no
 * import from `lib/database` (dependency-cruiser forbids it): the core receives this shape
 * as a decorator and calls it.
 */
export interface DataProvider {
  control(): ControlHandle | Promise<ControlHandle>
  /**
   * Opens the container a registry row points at. The row is one the caller has just read
   * through the tenant manager, never one built from the request: the provider trusts its
   * locator and status and does not read the registry again. `scope` says who is holding the
   * container, which stays open until `releaseRequestScope(scope)`: a handle nobody holds could be
   * closed under the query it is running.
   */
  tenant(tenant: Tenant, scope: DataRequestScope): Promise<TenantHandle>
  /**
   * Returns whatever the scope borrowed, every time it is called: a scope that holds nothing
   * changes nothing. A request calls it once its response and its handler are both over. `error` is
   * passed when the client went away mid-flight: a connection given back after an abort must be
   * destroyed, not reused.
   */
  releaseRequestScope(scope: DataRequestScope, error?: Error): Promise<void>
  /**
   * Runs `fn` holding a lock named `name` on the control database, or answers `null` at once when
   * another holder has it. What keeps a scheduled job on one instance; a provider without it runs
   * every job on every instance.
   */
  withLock?<T>(name: string, fn: () => Promise<T>): Promise<T | null>
  /**
   * Runs `fn` on connections of its own, whose statements may take longer than a request's: a purge,
   * a count of every row. On the container of `tenant`, held meanwhile, or on the control plane when
   * it is null. A provider without it runs such work on the ordinary handles.
   */
  maintain?<T>(tenant: Pick<Tenant, 'id' | 'locator'> | null, fn: (handle: DataHandle) => Promise<T>): Promise<T>
  /** Resolves when the control database answers a trivial query within `timeoutMs` (`GET /health/ready`). */
  ping?(timeoutMs: number): Promise<void>
  /** Closes the pools. Called by the server when it closes; a second call changes nothing. */
  shutdown(): Promise<void>
}

/** A row of the tenant registry (docs/SCHEMA_V5.md §3.1). Never a connection: see `TenantHandle`. */
export interface Tenant {
  id: string
  name: string
  slug: string
  strategy: TenantStrategy
  engine: Engine
  /** Where the data is: schema name, database name, or file path. */
  locator: string
  /**
   * `destroyed` is final: the container is gone and no registry method moves the row out of it.
   * `moved` serves nothing, like `suspended`, and says where the tenant went in `movedTo`.
   * `moving` and `destroying` serve nothing either: the last export of the container is running, or
   * ended in a package that no request can make out of date. Only `active` is served.
   */
  status: 'active' | 'suspended' | 'archived' | 'moving' | 'moved' | 'destroying' | 'destroyed'
  movedTo?: string | null
  schemaVersion?: string | null
  config?: Record<string, unknown>
  updatedAt?: Date | string
}

/**
 * What a package may rely on of a tenant at every moment of its life. The creation included,
 * which is why there is no id: the registry assigns it when the row is written, and that is last.
 * The locator is final from the start and unique, so it is what a package keys its own data by.
 */
export type TenantPlace = Pick<Tenant, 'slug' | 'locator' | 'strategy'>

/**
 * Who a package is for, chosen at the export and written in its manifest: `client` goes to the
 * customer, without the envelope; `operator` carries it, and is the only one a restore accepts.
 */
export type PackageProfile = 'client' | 'operator'

/**
 * Where a `user` row came from:
 * - `register`: the self-registration, `POST /auth/register`;
 * - `admin`: an administrator, `POST /users`;
 * - `provider`: the first login through an identity provider, provisioned just in time;
 * - `genesis`: the first administrator, created at boot from `ADMIN_EMAIL`;
 * - `tenant`: the founder of a tenant, created with it by `POST /tenants`.
 */
export type UserOrigin = 'register' | 'admin' | 'provider' | 'genesis' | 'tenant'

/**
 * A project's part in the creation of every user, passed to `start({ onUserCreated })`.
 *
 * Runs in the transaction that creates the user, before it commits, whatever the origin: every
 * write goes through `tx`, and a throw undoes the account (a failed registration, a failed first
 * login, a refused boot). `fields` holds the body's values for the properties the project added
 * to the schema of that request: `authRegisterBodySchema` for `register`, `userBodySchema` for
 * `admin`; never the framework's own, and empty for the other origins. Meant for a table of the
 * project keyed by `user.id`, such as a profile: it should only write, since the transaction stays
 * open and the response waits for it.
 */
export type OnUserCreated = (tx: DataHandle, user: UserRecord, context: { origin: UserOrigin; fields: Record<string, unknown> }) => Promise<void>

/**
 * A package's part in the life of a tenant, passed to `start({ tenantLifecycles })`.
 *
 * What a package keeps for a tenant inside the container goes with the container. What it keeps
 * outside, files on a disk or an index of its own, is invisible to the framework: without this
 * port an export would leave it out and a destruction would leave it behind. Every method is
 * optional, and each one runs inside the route that drives that moment, so its failure is the
 * route's failure.
 */
export interface TenantLifecycle {
  /** Names the package in logs, in the governance log and in the export: letters, digits, `-` and `_`. */
  readonly name: string
  /**
   * After the container is created and migrated, before the registry row. `handle` is the new
   * container. A throw undoes the creation: `destroy` runs for every package that was created,
   * the failing one included, and the container is dropped.
   */
  create?(tenant: TenantPlace, handle: TenantHandle): Promise<void>
  /**
   * Writes what the package keeps for the tenant outside the container at `target`, a path next
   * to the dump that does not exist yet, as a file or a folder. Returns the bytes written. A throw
   * fails the export, and with it the destruction that needed it.
   */
  export?(tenant: Tenant, target: string): Promise<number>
  /**
   * What the package declares of itself in the manifest of an export, for whoever opens it without
   * the platform: an engine, a model, a format. JSON, no secret: the manifest goes to the customer.
   */
  describe?(tenant: Tenant): Promise<Record<string, unknown>>
  /**
   * Treats the package's own data for the export, on `handle`, a scratch copy of the container: the
   * framework's credentials are already emptied there, and the rows are counted and dumped after.
   * Under `schema` the copy is not at `tenant.locator`: work through `handle`, never by name. For
   * each column the package decides whether to keep it, write it in clear or empty it, and may do
   * it differently for each `profile`. Answers true when it wrote values that `unpack` has to
   * encrypt again: the manifest records it, and a build without `unpack` refuses the restore. A
   * throw fails the export; the live container is never touched.
   */
  pack?(tenant: Tenant, handle: TenantHandle, profile: PackageProfile): Promise<boolean>
  /**
   * Encrypts again, with this machine's key, what `pack` wrote in clear. Runs on a restore after the
   * dump is loaded and migrated, before `restore` and `create`, and only for a package whose `pack`
   * answered true; a throw is undone like theirs.
   */
  unpack?(tenant: TenantPlace, handle: TenantHandle): Promise<void>
  /**
   * Rebuilds what `export` wrote, from `source`, for a tenant restored from a package. Runs after
   * the dump is loaded and migrated, before the registry row, where `create` runs on a creation,
   * and a throw is undone the same way. A package whose export holds a part for a package without
   * `restore` is refused before anything is built; a package the export holds nothing for gets
   * `create` instead.
   */
  restore?(tenant: TenantPlace, handle: TenantHandle, source: string): Promise<void>
  /**
   * Removes what the package keeps for the tenant outside the container. On a destruction it runs
   * once the container is gone, so nothing of it can be read there. It must be idempotent and may
   * run again: a throw leaves the tenant out of service, the other packages still run, and the
   * next destruction calls every `destroy` once more. It also undoes a creation or a restore that
   * failed, and there it may find only part of what `create` or `restore` writes.
   */
  destroy?(tenant: TenantPlace): Promise<void>
}

/** What `export` produced, one per package, recorded with the dump. */
export interface ExportedArtifact {
  name: string
  path: string
  bytes: number
}

/** Where a notice source is asked: `/notices` on the tenant plane, `/system/notices` on the control one. */
export type NoticePlane = 'tenant' | 'control'

/**
 * Something a package tells the administrators, as data and never as text: the console composes the
 * sentence from its dictionary key `notice.<source>.<kind>`, interpolating `data`.
 */
export interface Notice {
  /** Stable for one occurrence and unique within its source; a new occurrence gets a new id. */
  id: string
  kind: string
  level: 'info' | 'warning'
  /** The full ISO instant of the occurrence, when it has one. */
  at?: string
  /** JSON values the sentence interpolates; an instant as a full ISO string. */
  data?: Record<string, unknown>
}

/**
 * A package that has notices for the administrators, passed to `start({ noticeSources })`. Asked
 * on every read of the notices of a plane it declares, so `notices` should be cheap.
 */
export interface NoticeSource {
  /** Prefixes the ids of its notices (`<name>:<id>`): letters, digits, `-` and `_`, unique. */
  readonly name: string
  /** The planes it is asked on. */
  readonly planes: readonly NoticePlane[]
  /**
   * The notices current now, already filtered for the reader of `req` (`req.user` on the tenant
   * plane, `req.systemUser` on the control one). A throw is logged and the source named in
   * `failed`; the other sources still answer.
   */
  notices(req: FastifyRequest, plane: NoticePlane): Promise<Notice[]>
}

/** A notice as `GET /notices` and `GET /system/notices` serve it: `id` is `<source>:<id>`. */
export interface ServedNotice extends Notice {
  source: string
  seen: boolean
}

/**
 * Whose seen marks, by the reader's `id`: a `user` (`tenant`) or a `system_user` (`system`). Both
 * read in the control container of a deployment without tenants, where the control plane is read
 * by the application's own users.
 */
export interface NoticeReader {
  id: string
  scope: 'tenant' | 'system'
}

/**
 * Which notices each reader has seen, in the container of the reader. A notice is named
 * `<source>:<id>`; the control container of a deployment without tenants holds both scopes.
 */
export interface NoticeManagement {
  isImplemented(): boolean
  /** The ones among `notices` the reader has marked seen. */
  seenOf(ctx: DataHandle, reader: NoticeReader, notices: readonly string[]): Promise<string[]>
  /** Marks them seen; one already marked keeps its first mark. */
  markSeen(ctx: DataHandle, reader: NoticeReader, notices: readonly string[]): Promise<void>
  /**
   * Deletes the reader's marks of `sources` whose notice is not in `current`, so a notice that
   * clears and comes back is unseen again. Answers how many were deleted.
   */
  forgetCleared(ctx: DataHandle, reader: NoticeReader, sources: readonly string[], current: readonly string[]): Promise<number>
}

export interface GeneralConfig {
  name: string
  options: {
    allow_multiple_admin: boolean
    allow_admin_change_password_users: boolean
    // Opt-in: users created by an admin (POST /users) start confirmed (login-ready),
    // unless the payload explicitly sends confirmed:false.
    allow_admin_create_confirmed_users?: boolean
    reset_external_id_on_login: boolean
    scheduler: boolean
    embedded_auth: boolean
    // MFA Configs. The emergency reset of the admin's MFA is environment-only
    // (`MFA_ADMIN_FORCED_RESET_EMAIL`/`_UNTIL`).
    mfa_policy?: MfaPolicy | string
    /**
     * The control plane's own policy, never weaker than `mfa_policy`. Absent means the
     * deployment value. A tenant declares its own in the `config` of its registry row.
     */
    system_mfa_policy?: MfaPolicy | string
    // Lifetime of a /auth/forgot-password reset token, in seconds (default 3600).
    reset_password_token_ttl?: number
    // Lifetime of the token that confirms the address of a new account, in seconds (default 86400).
    confirmation_token_ttl?: number
    /** Seconds an impersonation session lasts. Default 1800, hard maximum 14400. */
    impersonation_ttl?: number
    /**
     * Who may create an account in a tenant: `invite`, `approval`, `open`. `allowed` is a list
     * or a comma-separated string; `default` must be one of them. Refused at boot when it is not.
     */
    accountCreation?: { allowed: string[] | string; default: string }
    /** Where container exports are written. Configuration, never a request field. */
    export_directory?: string
    // Where the platform's own data lives: the tenant registry, the system users, and
    // the application data itself when there are no tenants (docs/CONFIGURATION_V5.md §1).
    control?: ControlConfig
    // Absent = single tenant. Declaring the block is what enables tenancy: there is no
    // separate `enabled` flag that could contradict the strategy.
    tenants?: TenantsConfig | null
    // Admin manifest capability (opt-in): exposes GET /admin/manifest
    manifest?: {
      enabled: boolean
    }
    /**
     * The session registry and the rotation of refresh tokens.
     *
     * `enabled: false` gives a stateless renewal, where a refresh token cannot be
     * consumed and a logout only clears cookies. It is a decision a deployment can take, not a
     * default: without the block the registry is on wherever a data layer is injected.
     */
    sessions?: {
      enabled?: boolean
      /** Seconds without a renewal before the session ends. Default 2592000 (30 days). */
      idleTtl?: number
      /** Seconds a session may live however often it renews. Default 15552000 (180 days). */
      absoluteTtl?: number
      /** Seconds the just-rotated secret stays acceptable, for tabs renewing together. Default 10. */
      graceSeconds?: number
    }
    /**
     * The access log. Each key has an environment variable that wins over it, so a
     * deployment can tighten retention or drop addresses without a release.
     */
    accessLog?: {
      /** `truncate` keeps an IPv4 /24 or an IPv6 /48, `none` stores no address. `ACCESS_LOG_IP`. */
      ip?: 'truncate' | 'none'
      /** Days a tenant-plane row is kept. Default 90. `ACCESS_LOG_RETENTION_DAYS`. */
      retentionDays?: number
      /** Days a control-plane row is kept. Default 180. `ACCESS_LOG_CONTROL_RETENTION_DAYS`. */
      controlRetentionDays?: number
    }
    // In-memory per-route response cache (opt-in per route via `cache`).
    cache?: {
      enabled?: boolean // master switch, opt-in: off unless exactly `true` (lib/util/cache.ts)
      ttl?: number // default TTL in seconds for routes without an explicit ttl
      maxEntries?: number // LRU cap (slots) before least-recently-used eviction
    }
    // An integration token's bearer handed over as a pairing code (lib/util/tokenPairing.ts).
    tokenPairing?: {
      enabled?: boolean // opt-in: off unless exactly `true`, and then neither route is mounted
    }
    /**
     * Who may upload to the transfer endpoint. Required when a transfer manager is mounted, refused
     * at boot when missing or naming a role the project does not have. `public` lets every
     * authenticated subject in; `[]` leaves only the anonymous requests `isValid` vouches for.
     */
    transfer?: { roles: string[] }
  }
}

/**
 * Where a scheduled job runs.
 *
 * `control` is the default because a job that says nothing must not touch a customer's
 * data: a job with no context at all runs on whatever connection the pool hands over, i.e.
 * inside an arbitrary tenant.
 */
export type JobScope = 'control' | 'tenant' | 'every-tenant'

/** What the framework hands a job besides its data handle. */
export interface JobRun {
  jobName: string
  /** The registry row, on `tenant` and `every-tenant` runs. Never a connection. */
  tenant?: Tenant
  /** Aborted when the server closes: a fan-out over every tenant must be interruptible. */
  signal: AbortSignal
}

/** `ctx` is `undefined` at runtime in one case: a job of scope 'control' on a server with no data layer. */
export type JobFunction = (ctx: DataHandle, run: JobRun) => unknown | Promise<unknown>

export interface JobSchedule {
  active: boolean // boolean (required)
  type?: string // cron|interval, default: interval
  preventOverrun?: boolean // boolean, default: true. A run still going skips the next tick of its own instance
  /**
   * Default true: of all the instances on one control database, one runs each tick. `false` for
   * work every instance has to do for itself (its own memory, its own disk). Without a data layer
   * there is no lock to share, and every instance runs the job.
   */
  singleton?: boolean

  /** Which plane the job runs on. Default 'control'. */
  scope?: JobScope
  /** Required with scope 'tenant': the slug of the tenant the job runs inside. */
  tenant?: string
  /** Scope 'every-tenant' only: how many containers are worked at a time. Default 1, max 16. */
  concurrency?: number

  cron?: {
    expression?: string // required if type = 'cron', use cron syntax (if not specified cron will be disabled)
    timezone?: string // optional, like "Europe/Rome" (to test)
  }

  interval?: {
    days?: number // number, default 0
    hours?: number // number, default 0
    minutes?: number // number, default 0
    seconds?: number // number, default 0
    milliseconds?: number // number, default 0
    runImmediately?: boolean // boolean, default: false
  }
}

/**
 * One job of a file that carries several: `export const jobs = { <name>: { job, schedule } }`,
 * each named `<file>:<name>` and checked as a file of its own would be. A file exports either
 * `jobs` or `job` with `schedule`, never both.
 */
export interface ScheduledJob {
  job: JobFunction
  schedule: JobSchedule
}

export interface ConfiguredRoute {
  enable: boolean
  /**
   * `false` when the route declared `scope: 'control'`, `true` otherwise. Derived by the router,
   * never authored.
   *
   * The name is the v4 spelling that the router REFUSES in an author's config
   * (lib/loader/router.ts), and it is kept here on purpose: this is the resolved boolean the
   * hooks, the cache and `dataContext` read from `routeOptions.config`, not the field a route
   * writes. Renaming it touches 46 places for no change in behaviour; confusing the two is the
   * only risk, and this comment is where that confusion ends.
   */
  tenantContext: boolean
  tenantFrom?: 'flow-state'
  freshAuth?: boolean
  tracking?: { strict?: boolean }
  method: any
  path: string
  handler: any
  rawBody: boolean
  rateLimit: any
  file: string
  func: any
  base: string
  middlewares: string[]
  roles: Role[]
  doc: {
    summary?: string
    description?: string
    deprecated?: boolean
    tags?: string[]
    version?: string
    security?: any
    params?: any
    querystring?: any
    body?: any
    response?: any
    consumes?: any
  }
  group?: string // structural hint (manifest)
  resource?: ResourceHints // structural hints (manifest)
  input?: ActionInputHints // action input hint (manifest), per route only
  exclude?: boolean // structural hint (manifest): served, never described (ManifestHints.exclude)
  cache?: NormalizedRouteCache // per-route caching (normalized)
}

export interface TrackChanges {
  enable: boolean
  method: string
  path: string
  /**
   * The tracked entity. When it names a table the framework knows (`user`, `token`), the
   * previous state is read automatically to build the diff; for a consumer's own entity the
   * framework cannot reach the table, so the consumer sets `req.trackingData` itself and the
   * change is otherwise recorded without the previous values.
   */
  entity: string
  fields?: {
    includes?: string[] | null
    excludes?: string[] | null
  } | null
  primaryKey?: string | null
}

export interface TrackChangesList {
  [option: string]: TrackChanges
}

// ---------------------------------------------------------------------------------------
// What the managers of the accounts, the operators and the machine credentials exchange.
// ---------------------------------------------------------------------------------------

/**
 * An account as a user manager answers it: the fields the framework reads, and whatever else the
 * row holds. The required ones are those it cannot do without: an account with no `confirmed`
 * could never sign in, and one with no `blocked` always could.
 */
export interface UserRecord {
  id: string
  /** The public identifier, and the subject of every token of the account. */
  externalId: string
  email: string
  roles: string[]
  confirmed: boolean
  blocked: boolean
  username?: string | null
  /** False while the account waits for an administrator. */
  approved?: boolean
  /** Facts about the person a policy reads, always a list per name (`{ department: ['sales'] }`). */
  attributes?: Record<string, string[]>
  isFounder?: boolean
  mfaEnabled?: boolean
  passwordChangedAt?: Date | string | null
  deletedAt?: Date | string | null
  version?: number
  [field: string]: unknown
}

/** What `createUser` takes. Without a password the account gets one nobody knows. */
export interface NewUser {
  email: string
  username?: string | null
  password?: string
  roles?: string[]
  attributes?: Record<string, string[]>
  confirmed?: boolean
  approved?: boolean
  isFounder?: boolean
  /** Seconds the confirmation token of an unconfirmed account stays good, a day by default. */
  confirmationTokenTtl?: number
  /** A taken username leaves the account without one, where it would refuse it. */
  usernameOptional?: boolean
  [field: string]: unknown
}

/** An operator of the platform as its manager answers it. */
export interface SystemUserRecord {
  id: string
  externalId: string
  email: string
  /** System role codes, all prefixed `system:`. */
  roles: string[]
  blocked: boolean
  mfaEnabled?: boolean
  deletedAt?: Date | string | null
  version?: number
  [field: string]: unknown
}

export interface NewSystemUser {
  email: string
  password: string
  roles?: string[]
  mfaEnabled?: boolean
  [field: string]: unknown
}

/** A machine credential as its manager answers it; the bearer itself is on no row. */
export interface TokenRecord {
  id: string
  externalId: string
  name: string
  roles: string[]
  blocked: boolean
  description?: string | null
  expiresAt?: Date | string | null
  deletedAt?: Date | string | null
  version?: number
  [field: string]: unknown
}

export interface NewToken {
  name: string
  description?: string | null
  roles?: string[]
  expiresAt?: Date | string | number | null
  [field: string]: unknown
}

// ---------------------------------------------------------------------------------------
// Managers: the integration surface a consumer injects through start(decorators).
// Contract: docs/MANAGERS_V5.md. Three rules hold everywhere:
//   - the handle is the FIRST argument, always named ctx: a call without a context does
//     not compile, and it is greppable;
//   - every method is async;
//   - a missing row returns null, anything else throws. No method reads global state.
// ---------------------------------------------------------------------------------------
export interface UserManagement {
  isImplemented(): boolean
  isValidUser(data: UserRecord | null | undefined): boolean
  /** Whether the password has aged past `PASSWORD_EXPIRATION_DAYS`. Reads the row, asks nothing. */
  isPasswordToBeChanged(user: UserRecord | null | undefined): boolean

  /**
   * With `created`, the insert and `created` run in one transaction, `created` on the handle bound
   * to it: a throw from `created` leaves no user. A taken address throws `EMAIL_ALREADY_REGISTERED`
   * either way, and `created` does not run; the error carries `id` and `externalId`, minted by the
   * same generator as an account's and stored nowhere, for the registration that answers a taken
   * address as a free one. An account created unconfirmed comes back with the
   * `confirmationToken` to mail, good for `data.confirmationTokenTtl` seconds (a day by default):
   * the row keeps its deadline and its SHA-256, so no later read has it.
   *
   * A taken username throws `USERNAME_ALREADY_REGISTERED`, unless `data.usernameOptional` is true:
   * the account is then created without one. A taken address is told before a taken username.
   */
  createUser(
    ctx: DataHandle,
    data: NewUser,
    created?: (tx: DataHandle, user: UserRecord) => Promise<void>
  ): Promise<UserRecord>
  /**
   * An address held by another account throws `EMAIL_ALREADY_REGISTERED`, a username
   * `USERNAME_ALREADY_REGISTERED`, and nothing is written. An address that really changes, compared
   * normalized in the `UPDATE` itself, clears the pending reset code and confirmation token, both
   * mailed to the old one. `confirmed` stays as it is.
   *
   * `data.version`, when given, is a condition and never a value: on a row whose version is another
   * one the update throws `VERSION_CONFLICT`. `confirmedAt` follows `confirmed` and is not taken
   * from `data`.
   */
  updateUserById(ctx: DataHandle, id: string, data: Record<string, unknown>): Promise<UserRecord | null>
  deleteUser(ctx: DataHandle, id: string): Promise<boolean>
  /**
   * Rotates the public identifier, which invalidates every token of that user and ends their logins
   * and step-ups in progress, and the reset code already mailed. The identities at a provider linked
   * to the account follow it to the new identifier. Null when no account has this `id`, or with
   * `from` when it holds another identifier than that one, and then nothing is written.
   */
  resetExternalId(ctx: DataHandle, id: string, options?: { from?: string | null }): Promise<string | null>

  retrieveUserById(ctx: DataHandle, id: string): Promise<UserRecord | null>
  retrieveUserByExternalId(ctx: DataHandle, externalId: string): Promise<UserRecord | null>
  retrieveUserByEmail(ctx: DataHandle, email: string): Promise<UserRecord | null>
  retrieveUserByUsername(ctx: DataHandle, username: string): Promise<UserRecord | null>
  retrieveUserByResetPasswordToken(ctx: DataHandle, token: string): Promise<UserRecord | null>
  retrieveUserByConfirmationToken(ctx: DataHandle, token: string): Promise<UserRecord | null>
  /** Constant-time comparison, also for an email that does not exist. */
  retrieveUserByPassword(ctx: DataHandle, email: string, password: string): Promise<UserRecord | null>

  /**
   * False when the old password is not the account's, also when another one, a block or a removal
   * lands while the new one is being hashed: the write names the hash that was checked.
   */
  changePassword(ctx: DataHandle, email: string, password: string, oldPassword: string): Promise<boolean>
  /**
   * Mints a reset token carrying its own `<epochSeconds>.` expiry prefix, for whoever mails it: the
   * row keeps its SHA-256, and `retrieveUserByResetPasswordToken` takes the token. Null when nothing
   * was written: nobody has the address, the account is blocked, or with `spaced`, for a request
   * anybody can make, a token was minted less than a minute ago or five are good already. A new
   * token ends none of those before: each lasts until its deadline, and the first one spent ends all.
   */
  forgotPassword(ctx: DataHandle, email: string, ttlSeconds?: number, options?: { spaced?: boolean }): Promise<string | null>
  /**
   * With `token`, the reset that token allows: one conditional `UPDATE` that spends it, false when the
   * account holds another token or none. Without, the act of an administrator.
   */
  resetPassword(ctx: DataHandle, user: { id: string }, password: string, token?: string): Promise<boolean>
  /**
   * Another confirmation token for an account that still waits for one, minted and kept as
   * `createUser` does; those before stay good until their deadline. Null, and nothing written, for an
   * address without an account, a confirmed, blocked or removed account, one whose last token is less
   * than a minute old, also when two calls arrive together, and one with five good tokens.
   */
  renewConfirmationToken(ctx: DataHandle, email: string, ttlSeconds?: number): Promise<string | null>
  /** `token` as in `resetPassword`: with it the confirmation spends the mailed token. */
  userConfirmation(ctx: DataHandle, user: { id: string }, token?: string): Promise<boolean>

  blockUserById(ctx: DataHandle, id: string, reason: string): Promise<boolean>
  unblockUserById(ctx: DataHandle, id: string): Promise<boolean>
  /** Ends the wait of an account under `approval`; false when it was not waiting. */
  approveUserById(ctx: DataHandle, id: string): Promise<boolean>
  /**
   * Runs `change` on the account `id` and undoes it, throwing `LAST_ROLE_HOLDER`, when it leaves
   * the container with nobody who holds `role` and can sign in. `change` works on `tx` alone.
   * Calls on one container wait for each other, so two of them cannot remove the last two holders.
   */
  keepingLastHolder<T>(ctx: DataHandle, id: string, role: string, change: (tx: DataHandle) => Promise<T>): Promise<T>
  /**
   * Runs `change` in one transaction of the container, on a handle bound to it that the session
   * manager takes too: a new password and the end of the sessions commit together or not at all.
   * Leave it out where there is no transaction to offer, and the sessions end before the password
   * is written, so a failure in between signs everybody out.
   */
  within?<H extends DataHandle, T>(ctx: H, change: (tx: H) => Promise<T>): Promise<T>

  countQuery(ctx: DataHandle, data: VQuery): Promise<number>
  /** `_fields` narrows the rows, so any field may be missing from them. */
  findQuery(ctx: DataHandle, data: VQuery): Promise<VFindResult<Partial<UserRecord>>>

  /** Keeps the secret of a setup, encrypted, until `expiresAt`; a second setup replaces it. */
  saveMfaEnrolment(ctx: DataHandle, userId: string, secret: string, expiresAt: Date): Promise<boolean>
  /** The secret of a setup still waiting for its first code, or null. */
  retrieveMfaEnrolment(ctx: DataHandle, userId: string): Promise<string | null>
  /**
   * Stores the final secret and closes the setup it came from. False, and nothing written, when a
   * factor is already on, or when the account no longer has the identifier `from`: what ended the
   * sessions of the account ended the enrolment too.
   */
  saveMfaSecret(ctx: DataHandle, userId: string, secret: string, options?: { from?: string | null }): Promise<boolean>
  retrieveMfaSecret(ctx: DataHandle, userId: string): Promise<string | null>
  enableMfa(ctx: DataHandle, userId: string): Promise<boolean>
  disableMfa(ctx: DataHandle, userId: string): Promise<boolean>
  /**
   * Spends the TOTP step `counter`: writes it only over a null or a lower one, in one statement, and
   * answers whether it wrote. False is a code already used, and the caller refuses it.
   */
  recordMfaCounter(ctx: DataHandle, userId: string, counter: number): Promise<boolean>
  /** Emergency reset performed by an administrator, by id — never by email (enumeration). */
  forceDisableMfa(ctx: DataHandle, userId: string): Promise<boolean>
}

export interface TokenManagement {
  isImplemented(): boolean
  isValidToken(data: TokenRecord | null | undefined): boolean

  createToken(ctx: DataHandle, data: NewToken): Promise<TokenRecord>
  /** `token.version` is a condition, as in `UserManagement.updateUserById`. */
  updateTokenById(ctx: DataHandle, id: string, token: Record<string, unknown>): Promise<TokenRecord | null>
  removeTokenById(ctx: DataHandle, id: string): Promise<boolean>
  resetExternalId(ctx: DataHandle, id: string): Promise<string>
  /** Keeps the code's hash and end on the row, replacing any previous code. */
  setPairingCode(ctx: DataHandle, id: string, code: string, expiresAt: Date): Promise<void>
  /** Spends a live code of a live token and returns that token's row, or null. */
  claimPairingCode(ctx: DataHandle, code: string): Promise<TokenRecord | null>

  retrieveTokenById(ctx: DataHandle, id: string): Promise<TokenRecord | null>
  retrieveTokenByExternalId(ctx: DataHandle, externalId: string): Promise<TokenRecord | null>

  blockTokenById(ctx: DataHandle, id: string, reason: string): Promise<boolean>
  unblockTokenById(ctx: DataHandle, id: string): Promise<boolean>

  countQuery(ctx: DataHandle, data: VQuery): Promise<number>
  findQuery(ctx: DataHandle, data: VQuery): Promise<VFindResult<Partial<TokenRecord>>>
}

/**
 * The audit trail: it writes changes and manages no database. There is no
 * `synchronizeSchemas()`, because a schema rebuilt from metadata cannot coexist with versioned
 * migrations.
 */
export interface TrackingManagement {
  isImplemented(): boolean
  /**
   * The tracked row as it stands, for the baseline of the diff. `null` when the row does
   * not exist or when the table is not one this handle knows (docs/MANAGERS_V5.md §7).
   */
  retrieveBy(ctx: DataHandle, entityName: string, entityId: string): Promise<any | null>
  /**
   * The fields of the entity whose value never reaches the change log. For an entity this
   * handle does not know, and without a name, every field any table declares sensitive: what a
   * field carries inside may be a row of any of them.
   */
  sensitiveFields(ctx: DataHandle, entityName?: string): Promise<string[]>
  addChange(ctx: DataHandle, change: NewChange): Promise<any>
  /** The recorded changes a Magic Query asks for, each with the name of its author. */
  findQuery(ctx: DataHandle, query: VQuery): Promise<VFindResult<ChangeRecord>>
  countQuery(ctx: DataHandle, query: VQuery): Promise<number>
}

/** A row of the change log as it is read. */
export interface ChangeRecord extends NewChange {
  id: string
  createdAt: Date
  /**
   * The email of the user or the name of the integration token that wrote, read when the log is:
   * `null` when nobody was authenticated or the account is no longer in the container.
   */
  actor: string | null
}

/** What the tracker asks to be recorded. Append-only: a change is never updated. */
export interface NewChange {
  entityName: string
  entityId: string
  status: 'create' | 'update' | 'delete'
  userId?: string | null
  tokenId?: string | null
  /** The impersonation session behind the write, when there was one. */
  impersonationId?: string | null
  contents: ChangedField[]
}

/** One field of a recorded change. A sensitive one says only that it changed: `redacted`, and no value. */
export type ChangedField = { key: string; old?: unknown; new?: unknown } | { key: string; redacted: true }

/**
 * A system user acting as a tenant user, recorded before it can happen.
 *
 * Without the row an impersonation is a claim in a token and nothing else: no record and no
 * way to revoke it. The row is the difference between an audited capability and a back door
 * with a comment.
 */
export interface Impersonation {
  id: string
  systemUserId: string
  tenantId: string
  targetUserId: string
  /** Free text, required. An impersonation without a stated reason is refused. */
  reason: string
  ip?: string | null
  userAgent?: string | null
  createdAt: Date | string
  expiresAt: Date | string
  revokedAt?: Date | string | null
}

/**
 * The first phase of destroying a customer's data: a permission with a fuse.
 *
 * One tenant, one operator, ten minutes, one use. The token is never stored, only its hash:
 * the single copy goes out in the response to this first phase.
 */
export interface DestructionRequest {
  id: string
  tenantId: string
  systemUserId: string
  tokenHash: string
  preview: Record<string, unknown>
  createdAt: Date | string
  expiresAt: Date | string
  consumedAt?: Date | string | null
  exportRef?: string | null
  /** The emailed code of an operator without MFA, as an HMAC keyed by the token; null when the factor is TOTP. */
  codeHash?: string | null
  codeAttempts?: number
}

export interface DestructionManagement {
  isImplemented(): boolean
  /** `code`, when present, is the emailed second factor: stored bound to the token, never as itself. */
  openRequest(
    ctx: ControlHandle,
    data: { tenantId: string; systemUserId: string; token: string; code?: string; preview: Record<string, unknown>; expiresAt: Date | string }
  ): Promise<DestructionRequest>
  /** Null for unknown, expired and already spent alike: none of the three is actionable. */
  findLiveRequest(ctx: ControlHandle, tenantId: string, token: string): Promise<DestructionRequest | null>
  /**
   * Spends one of `maxAttempts` of a live request, whichever its factor, before that factor is
   * checked; `ok` is false when none was left, and then no factor opens the request.
   */
  spendAttempt(ctx: ControlHandle, id: string, input: { token: string; maxAttempts: number }): Promise<{ ok: boolean; remaining: number }>
  /**
   * Checks the emailed code of a live request. Each call spends one of `maxAttempts` before the
   * comparison, so concurrent guesses cannot share one; `remaining` is what is left after it.
   */
  checkCode(
    ctx: ControlHandle,
    id: string,
    input: { token: string; code: string; maxAttempts: number }
  ): Promise<{ ok: boolean; remaining: number }>
  /**
   * Spends it, and records the export that had to succeed first, or null for a container that was
   * already gone. Called before the drop; null when it is already spent, and nothing is dropped then.
   */
  consumeRequest(ctx: ControlHandle, id: string, exportRef: string | null): Promise<DestructionRequest | null>
}

/** Which plane the subject of a session belongs to. */
export type SessionScope = 'tenant' | 'control'

/**
 * A live session.
 *
 * One row per session, not per token: `sid` never changes, and what rotates at every renewal
 * is the secret, with `generation` counting the rotations. That is what makes "close this
 * device" and "close the family, a stolen token came back" the same operation.
 *
 * The secrets are deliberately absent from this type. Only their SHA-256 is written down, and
 * nothing outside the manager has any business reading even that.
 */
export interface Session {
  id: string
  sid: string
  /** The subject's `externalId`: the same value the access token carries in `sub`. */
  subjectId: string
  scope: SessionScope
  generation: number
  lastUsedAt: Date | string
  /** Moves forward at every renewal. */
  idleExpiresAt: Date | string
  /** Never moves: without it, a session renewed often enough would never end. */
  absoluteExpiresAt: Date | string
  rotatedAt?: Date | string | null
  revokedAt?: Date | string | null
  revokedReason?: string | null
  ip?: string | null
  userAgent?: string | null
  impersonationId?: string | null
  /** The methods of the last proof, the login or a step-up. Null for a session opened before the flow engine. */
  authMethods?: string[] | null
  /** When the person last proved to be there. Null reads as never: not fresh. */
  authenticatedAt?: Date | string | null
  createdAt: Date | string
}

/**
 * What a presented refresh secret turned out to be.
 *
 * `grace` is the generation just replaced, still inside the tolerance window: two browser tabs
 * renewing in the same instant present the same secret, and calling that a theft throws out
 * the user this whole mechanism exists to protect. `reused` is the same situation outside the
 * window, which nobody can explain innocently. `named` is a live session the credential names by its
 * `sid`, with a secret that is none of those its row remembers: it proves nothing, and the caller
 * asks the tag of the secret whether it was minted for that session.
 */
export type SessionLookup =
  | { outcome: 'current'; session: Session }
  | { outcome: 'grace'; session: Session }
  | { outcome: 'reused'; session: Session }
  | { outcome: 'named'; session: Session }
  | { outcome: 'expired'; session: Session }
  | { outcome: 'revoked'; session: Session }
  | { outcome: 'unknown' }

/**
 * The registry of live sessions.
 *
 * Every method takes a `DataHandle` because the session lives in the container of its subject:
 * a tenant user's session in the tenant container, a platform identity's in the control
 * plane. The core never chooses that handle by itself, the caller does, exactly as for users.
 */
export interface SessionManagement {
  isImplemented(): boolean
  openSession(
    ctx: DataHandle,
    data: {
      /** The identifier of the row, minted by the caller: the secret carries a tag of it. */
      sid: string
      subjectId: string
      scope: SessionScope
      /** The clear secret. Only its hash is stored. */
      secret: string
      idleExpiresAt: Date | string
      absoluteExpiresAt: Date | string
      ip?: string | null
      userAgent?: string | null
      impersonationId?: string | null
      authMethods?: string[] | null
      /** The moment of the login's proof; absent on a session nobody proved (an impersonation). */
      authenticatedAt?: Date | string | null
    }
  ): Promise<Session>
  /**
   * Classifies a presented secret. A malformed or unknown secret is an answer, not a throw.
   * `sid` is the session the credential says it belongs to: when no generation a row remembers
   * matches, that session, if live, is answered as `named`.
   */
  findBySecret(ctx: DataHandle, secret: string, graceSeconds: number, sid?: string): Promise<SessionLookup>
  /**
   * Whether the session `sid` goes on: neither revoked nor expired. Read at every request that
   * carries a session token, and never written by it.
   */
  isLive(ctx: DataHandle, sid: string): Promise<boolean>
  /**
   * Spends the current generation and writes the next one, moving `lastUsedAt` and the idle
   * clock. Null when the generation is no longer the current one, which is how two renewals
   * racing each other end with one winner instead of two live secrets.
   */
  rotate(
    ctx: DataHandle,
    sid: string,
    generation: number,
    next: { secret: string; idleExpiresAt: Date | string }
  ): Promise<Session | null>
  /**
   * A step-up: the live session `sid` of `subjectId` is proven again now, by `methods`. One
   * conditional `UPDATE`; null when the session is revoked, expired, an impersonation or someone
   * else's, and the step-up then confirms nothing.
   */
  markAuthenticated(ctx: DataHandle, sid: string, subjectId: string, methods: string[]): Promise<Session | null>
  /**
   * Idempotent: revoking an already revoked session is the same state, not an error. True when this
   * call closed it. With `subjectId` only while the row still names that subject, by a condition of
   * the statement.
   */
  revokeSession(ctx: DataHandle, sid: string, reason: string, subjectId?: string): Promise<boolean>
  /** Returns how many were closed, all of them but `exceptSid`. The blunt instrument that is not `externalId`. */
  revokeAllOfSubject(ctx: DataHandle, subjectId: string, reason: string, exceptSid?: string): Promise<number>
  /**
   * The session not revoked `sid` of `from` goes on under the identifier `to` and with the new
   * `secret`; null when there is none. One statement, which also forgets the previous secret and moves
   * the generation: every copy of the credential made before is unknown from there on.
   */
  moveSession(ctx: DataHandle, sid: string, from: string, to: string, secret: string): Promise<Session | null>
  listOfSubject(ctx: DataHandle, subjectId: string): Promise<Session[]>
  /** Removes rows no renewal can use any more. Called lazily and by the CLI. */
  purgeExpired(ctx: DataHandle, before?: Date | string): Promise<number>
}

export interface ImpersonationManagement {
  isImplemented(): boolean
  /** Written BEFORE any token is issued: the record is the permission, not the receipt. */
  openImpersonation(ctx: ControlHandle, data: Omit<Impersonation, 'id' | 'createdAt' | 'revokedAt'>): Promise<Impersonation>
  getImpersonation(ctx: ControlHandle, id: string): Promise<Impersonation | null>
  /** Idempotent: revoking an already revoked session is not an error, it is the same state. */
  revokeImpersonation(ctx: ControlHandle, id: string): Promise<boolean>
  findQuery(ctx: ControlHandle, data: VQuery): Promise<VFindResult<Impersonation>>
}

export interface MfaManagement {
  generateSetup(appName: string, email: string): Promise<{ secret: string; uri: string; qrCode: string }>
  /** The matched time-step delta when valid, null when invalid: the delta rejects replays. */
  verify(token: string, secret: string): Promise<number | null> | number | null
}

// ---------------------------------------------------------------------------------------
// Composable authentication
//
// A login is a flow: one `identify` stage that says who the subject is, then the ordered stages
// of the first flow whose roles meet the subject's. Every method is an `Authenticator`; the
// engine is the only caller, and it is the one that writes the flow row, counts attempts and
// issues the session. An authenticator reads the flow and answers.
// ---------------------------------------------------------------------------------------

/** The two planes a flow runs on: the users of a tenant, and the platform's own identities. */
export type AuthPlane = 'tenant' | 'control'

/** An identifier establishes who the subject is; a verifier proves something more about a known one. */
export type AuthenticatorKind = 'identifier' | 'verifier'

/** A refusal is always a code, never a sentence: the console translates, the backend does not. */
export type AuthRefusalCode = Uppercase<string>

/** The subject as the engine sees it, the same shape on both planes. */
export interface AuthSubject {
  /** The row's own identifier. */
  id: string
  /** What the session and the access token carry in `sub`. */
  externalId: string
  email: string
  /** Role codes: the tenant catalogue on the tenant plane, `system:*` codes on the control plane. */
  roles: readonly string[]
  /** The ids of the methods this subject has enrolled, e.g. `['totp']`. */
  factors: readonly string[]
  confirmed: boolean
  blocked: boolean
}

export type ChallengeChannel = 'email' | 'sms'

/** A code sent somewhere. The destination is masked (`d***@a***.com`) and derived by the server. */
export interface ChallengeDescriptor {
  channel: ChallengeChannel
  destination: string
  expiresAt: string
  /** When the next send is allowed; null when the sends of this flow are spent. */
  resendAt: string | null
}

/** What a subject needs to configure an authenticator app during an in-flow enrolment. */
export interface EnrolmentSetup {
  secret: string
  uri: string
  qrCode?: string
}

/** Where the browser goes next for a method that leaves the site, as a link or as a posted form. */
export type AuthAction =
  | { type: 'redirect'; url: string }
  | { type: 'post'; url: string; fields: Readonly<Record<string, string>> }

/** One method a stage offers. Codes and identifiers only: labels belong to the console. */
export interface StageOption {
  id: string
  kind: AuthenticatorKind
  challenge?: ChallengeDescriptor
  /** `true` when the stage demands an enrolment; the setup once the enrolment has started. */
  enrol?: boolean | EnrolmentSetup
  action?: AuthAction
}

/** The stage a partial authentication (202) is waiting on. */
export interface StageDescriptor {
  options: readonly StageOption[]
}

/**
 * What an authenticator answers.
 *
 * `satisfied` on a success names the methods it proves besides its own: an OIDC login whose
 * provider is trusted for its second factor also satisfies `idp-mfa`. `pending` is an external
 * round trip that has not come back yet. `external`, on the success of a `complete`, is what the
 * engine writes into the flow for the next step to cash: a return never issues a session.
 */
export type AuthResult =
  | { outcome: 'success'; subject?: AuthSubject; satisfied?: readonly string[]; external?: ExternalAuthResult }
  | { outcome: 'challenge'; challenge: ChallengeDescriptor }
  | { outcome: 'redirect'; binding: 'redirect'; url: string }
  | { outcome: 'redirect'; binding: 'post'; url: string; fields: Readonly<Record<string, string>> }
  | { outcome: 'pending' }
  | {
      outcome: 'fail'
      reason: AuthRefusalCode
      /**
       * The flow survives this failure: a wrong code with attempts left, a code that expired, a send
       * over a ceiling. Without it a failure before the subject is proven ends the flow.
       */
      recoverable?: boolean
      /** Attempts left on the flow, when the method counted this one itself. */
      remaining?: number
      /** When a refused send, or a verification over a ceiling, may be asked for again. */
      retryAt?: Date | string | null
    }

/** The fields a step carries, as the client sent them. Credentials never leave this object. */
export type AuthInput = Readonly<Record<string, unknown>>

/** The input of a return from outside (a GET query or a posted form), already flattened. */
export type AuthReturnInput = Readonly<Record<string, string>>

/** The managers an authenticator may call, named as they are decorated on the server. */
export interface AuthManagers {
  readonly userManager: UserManagement
  readonly systemUserManager: SystemUserManagement
  readonly mfaManager: MfaManagement
  readonly sessionManager: SessionManagement
  readonly authFlowManager: AuthFlowManagement
  readonly externalIdentityManager: ExternalIdentityManagement
  readonly identityProviderManager: IdentityProviderManagement
  readonly challengeDeliveryManager: ChallengeDeliveryManagement
  readonly accessLogManager: AccessLogManagement
  readonly settingManager: SettingManagement
}

/**
 * The code operations of the flow of this request, bound by the engine to its credential. An
 * authenticator sends and checks codes through these, and never sees the flow secret that keys them.
 */
export interface FlowChallenges {
  /** Stores the code as an HMAC keyed by the flow secret, under the flow's and the subject's ceilings. */
  record(data: { method: string; code: string; expiresAt: Date; limits: ChallengeLimits; withhold?: boolean }): Promise<ChallengeRecord>
  /**
   * One conditional statement: a right code is good once, a wrong one spends an attempt. An
   * `exhausted` with a `retryAt` is the ceiling of the subject: hand it on in the failure, so the
   * client can say when to come back.
   */
  consume(code: string): Promise<ChallengeConsumption>
  /**
   * Names the subject an unproven flow sends to, so its sends count against that subject. Null for
   * an address that is nobody: the same write, so that nothing tells the two apart.
   */
  nominate(subjectId: string | null): Promise<boolean>
}

/**
 * The round trip of a method that leaves the request, bound by the engine to its flow. The
 * authenticator hands what the return will need; the engine keeps it encrypted in the row and
 * answers the `state` to send, built with the routing the authenticator never sees.
 */
export interface FlowRoundTrip {
  begin(external: AuthFlowExternal): Promise<string | null>
}

/** A provider ready for a login: its settings, where they came from, and its secret if any. */
export interface ResolvedIdentityProvider {
  key: string
  type: IdentityProviderType
  source: 'deployment' | 'tenant'
  settings: OidcProviderSettings
  clientSecret: string | null
}

/** Everything an authenticator is told. Nothing implicit: the handle is explicit, as for managers. */
export interface AuthContext {
  readonly plane: AuthPlane
  readonly handle: DataHandle
  /** The registry row on a multi-tenant tenant plane; null on the control plane and in single tenant. */
  readonly tenant: Tenant | null
  /** Known once the identify stage has passed. */
  readonly subject: AuthSubject | null
  /** The effective policy of this plane and tenant, the floor already applied. */
  readonly policy: MfaPolicy
  readonly managers: AuthManagers
  /** The project's part in the creation of a user, for an account provisioned at login; null without one. */
  readonly onUserCreated?: OnUserCreated | null
  readonly flow: Readonly<AuthFlow> | null
  /** The limits of the deployment, the environment already applied. */
  readonly limits: Readonly<AuthFlowLimits>
  /** Null without a flow row, or where the request presented no credential for it. */
  readonly challenges: FlowChallenges | null
  /**
   * Who may create an account here, read when it is needed: the just-in-time provisioning
   * of a provider asks it. Absent, the most closed mode applies.
   */
  readonly accountCreation?: () => Promise<'invite' | 'approval' | 'open'>
  /** The provider this plane and tenant log in with under `key`, or null when there is none. */
  readonly provider?: (key: string) => Promise<ResolvedIdentityProvider | null>
  /** The network client of this request, as the rate limits count it: an IPv6 one is its /64. */
  readonly client?: string | null
  /**
   * Whether `email` has signed in from the browser of this request before; always false in bearer
   * mode. It proves nothing about who is calling: it is for pacing attempts.
   */
  readonly knownDevice?: (email: string) => boolean
  /** Aborted when the client hangs up before its answer: whatever waits on its behalf may stop. */
  readonly gone?: AbortSignal
  /** Null outside a flow row. */
  readonly roundTrip?: FlowRoundTrip | null
  /** Writes an access of this flow; best effort, as the engine's own. */
  readonly record?: (entry: Omit<AccessLogEntry, 'scope' | 'flowId'>) => Promise<void>
}

/**
 * One authentication method.
 *
 * `initiate` starts what cannot finish in one request: it sends a code, or answers with the
 * address of an external provider. `complete` receives the return from that provider, which
 * arrives without the flow credential and is bound to the flow by its `state`. A method that has
 * neither closes in the request that calls `verify`.
 */
export interface Authenticator {
  readonly id: string
  /** Both, for a method that plays either role: `email-otp` identifies, or verifies a known subject. */
  readonly kind: AuthenticatorKind | readonly AuthenticatorKind[]
  readonly planes: readonly AuthPlane[]
  initiate?(ctx: AuthContext, input: AuthInput): Promise<AuthResult>
  verify(ctx: AuthContext, input: AuthInput): Promise<AuthResult>
  complete?(ctx: AuthContext, input: AuthReturnInput): Promise<AuthResult>
  /** The return parameter that carries the flow `state` (`st1.<routing>.<secret>`). Default `state`. */
  readonly stateParam?: string
  /** Whether an optional stage applies to this subject. */
  isEnrolled?(ctx: AuthContext, subject: AuthSubject): boolean | Promise<boolean>
  /** Starts an in-flow enrolment; the engine keeps the secret in the flow row, never on the client. */
  enrol?(ctx: AuthContext, subject: AuthSubject): Promise<EnrolmentSetup>
}

/** The authenticators of both planes. Built-ins first, then a consumer's, replacing by `id`. */
export interface AuthenticatorRegistry {
  register(authenticator: Authenticator): void
  get(plane: AuthPlane, id: string): Authenticator | undefined
  list(plane: AuthPlane): Authenticator[]
}

/** The settings of an OIDC provider that are not secret. */
export interface OidcProviderSettings {
  issuer: string
  clientId: string
  /** Explicit, never derived from the `Host` header. */
  redirectUri: string
  scopes?: string[]
  tokenAuthMethod?: 'client_secret_basic' | 'client_secret_post'
  /** Link an existing account by email: needs `email_verified` and a domain in `emailDomains`. */
  linkByEmail?: boolean
  emailDomains?: string[]
  /** Just-in-time provisioning, tenant plane only. The roles never include `admin`. */
  jit?: { enabled: boolean; roles: string[] }
  /** Whether the provider's own second factor counts (`idp-mfa`). Absent: it does not. */
  mfa?: { trust: 'amr' | 'acr'; values: string[] }
}

/** One stage: `anyOf` is the OR, the list of stages is the AND. */
export interface AuthStage {
  anyOf: string[]
  /** Applies only to a subject already enrolled in one of its methods. */
  optional?: boolean
}

/** Chosen after identification: the first whose roles meet the subject's. `'*'` is last. */
export interface AuthFlowDefinition {
  roles: string[]
  /** The identifiers this flow accepts; absent means every one of `identify`. */
  identifiers?: string[]
  stages: AuthStage[]
}

/** A provider declared by the deployment in `authFlows.ts`. The secret is a variable name, never a value. */
export interface DeploymentProvider extends OidcProviderSettings {
  type: 'oidc'
  clientSecretEnv: string
}

/** The flows of one plane. A project's block replaces the framework's whole, never merged. */
export interface AuthPlaneFlows {
  identify: string[]
  flows: AuthFlowDefinition[]
  /** Where a return from an external provider sends the browser back to. */
  returnUrl?: string
  providers?: Record<string, DeploymentProvider>
}

/** Seconds and counts. The environment wins over the file (`AUTH_FLOW_TTL`, `AUTH_OTP_*`). */
export interface AuthFlowLimits {
  /** Absolute lifetime of a flow. Never extended. */
  flowTtl: number
  /** Lifetime of one sent code. */
  otpTtl: number
  /** Wrong codes before the flow dies. */
  otpMaxAttempts: number
  /** Sends within one flow. */
  otpMaxSends: number
}

/** `config/authFlows.ts` as written by a project: every key optional. */
export interface AuthFlowsConfig {
  tenant?: AuthPlaneFlows
  control?: AuthPlaneFlows
  limits?: Partial<AuthFlowLimits>
}

/** What the loader leaves on `global.authFlows`: both planes, every limit, frozen. */
export interface ResolvedAuthFlows {
  readonly tenant: AuthPlaneFlows
  readonly control: AuthPlaneFlows
  readonly limits: Readonly<AuthFlowLimits>
}

/** What a flow holds from outside: decrypted by the manager, never written in clear. */
export interface AuthFlowExternal {
  provider?: string
  codeVerifier?: string
  nonce?: string
  /** A path of the client to land on after the return, never a URL: only a path is kept. */
  returnTo?: string
  /** The TOTP secret of an in-flow enrolment, until the code confirms it. */
  enrolmentSecret?: string
  /** SHA-256 of the one-time code the return handed to the browser that completed it, until a step spends it. */
  returnCodeHash?: string
}

/** The validated claims a return from a provider left in the flow, to be cashed by the next step. */
export interface ExternalAuthResult {
  provider: string
  issuer: string
  subject: string
  email?: string | null
  emailVerified?: boolean
  amr?: string[]
  acr?: string | null
}

/**
 * What a failed return left in the flow: the refusal the next step answers with. The return
 * is a navigation that can carry no answer the console reads, so the answer waits in the row for
 * the one request that can: the step made with the flow credential.
 */
export interface ExternalAuthFailure {
  method: string
  code: AuthRefusalCode
}

/** A login opens a session; a step-up confirms the one that started it. */
export type AuthFlowPurpose = 'login' | 'step-up'

/**
 * A flow row. The hashes of the flow secret, of the code and of `state` are deliberately
 * absent, as the secrets are from `Session`.
 */
export interface AuthFlow {
  id: string
  flowId: string
  scope: SessionScope
  /** Null until the subject is proven: only a proven flow holds the subject's slot. */
  subjectId: string | null
  /** The subject an unproven flow sends codes to, so its sends are counted. */
  candidateSubjectId: string | null
  flowName: string | null
  stageIndex: number
  satisfied: string[]
  challengeMethod: string | null
  challengeExpiresAt: Date | string | null
  challengeAttempts: number
  challengeSends: number
  lastSentAt: Date | string | null
  external: AuthFlowExternal | null
  externalResult: ExternalAuthResult | null
  /** Set by a failed return; the next step ends the flow with its code. */
  externalFailure?: ExternalAuthFailure | null
  purpose: AuthFlowPurpose
  /** A step-up only: the session it confirms, and the subject that session belongs to. */
  sessionSid: string | null
  expectedSubjectId: string | null
  /**
   * Moved, in the same statement, by every write that changes what the flow has proven or what it
   * holds from outside: `advance`, `bindExternal`, `spendState`, `recordExternalResult`,
   * `recordExternalFailure`, and whatever retires it (`completeFlow`, `cancelFlow`, an eviction by
   * `openFlow` or `advance`, a new identifier of its subject). Who goes on after one of them goes on
   * with the row it returned. `recordChallenge`, `consumeChallenge` and `recordAttempt` leave it
   * still: a send must not make a step lose a race nobody ran.
   */
  version: number
  ip?: string | null
  userAgent?: string | null
  createdAt: Date | string
  expiresAt: Date | string
}

export type AuthFlowLookup =
  | { outcome: 'current'; flow: AuthFlow }
  | { outcome: 'expired'; flow: AuthFlow }
  | { outcome: 'unknown' }

/** At most `max` in the last `windowSeconds`, across every flow of a subject. */
export interface SubjectWindow {
  max: number
  windowSeconds: number
}

/** The ceilings of one send: per flow, and per subject across every flow in each window. */
export interface ChallengeLimits {
  perFlow: number
  perSubject: ReadonlyArray<SubjectWindow>
}

/**
 * `withheld` on a sent one, only for a send recorded with `withhold`: the subject's ceiling was met,
 * the code stored is one nobody has, and nothing is to be delivered.
 */
export type ChallengeRecord =
  | { outcome: 'sent'; sends: number; resendAt: Date | string | null; withheld?: boolean }
  | { outcome: 'limit'; scope: 'flow' | 'subject'; retryAt: Date | string | null }

/**
 * One verification reserved against the ceilings before it runs, so parallel guesses cannot exceed
 * them. `blockedUntil` on a counted one: it was the last its subject had in a window, and if the
 * code is wrong no other is tested until then. `retryAt` on an exhausted one: the ceiling met is the
 * subject's and not the flow's, and nothing was counted.
 */
export type AttemptRecord =
  | { outcome: 'counted'; remaining: number; blockedUntil?: Date | string | null }
  | { outcome: 'exhausted'; retryAt?: Date | string | null }

/**
 * `retryAt` on an exhausted one: the ceiling is the subject's, and a right code is refused until
 * then. `reached` is true for the one wrong code that filled the window, false for whatever follows.
 */
export type ChallengeConsumption =
  | { outcome: 'ok' }
  | { outcome: 'invalid'; remaining: number }
  | { outcome: 'exhausted'; retryAt?: Date | string | null; reached?: boolean }
  | { outcome: 'expired' }

/**
 * The flow store. The row lives in the container of its subject, like `session`.
 * Every change is one conditional statement: a read followed by a write would let two steps
 * racing each other both win.
 */
export interface AuthFlowManagement {
  isImplemented(): boolean
  /** A proven subject evicts its previous flow in the same statement. The clear secret is hashed. */
  openFlow(
    ctx: DataHandle,
    data: {
      flowId: string
      scope: SessionScope
      secret: string
      subjectId?: string | null
      candidateSubjectId?: string | null
      flowName?: string | null
      /** `login` when absent. A step-up names the session and its subject. */
      purpose?: AuthFlowPurpose
      sessionSid?: string | null
      expectedSubjectId?: string | null
      expiresAt: Date | string
      ip?: string | null
      userAgent?: string | null
    }
  ): Promise<AuthFlow>
  /** A malformed or unknown secret is an answer, not a throw. */
  findBySecret(ctx: DataHandle, flowId: string, secret: string): Promise<AuthFlowLookup>
  /**
   * The live flow of this scope waiting for a return with this `state`, spent in the same statement:
   * of two returns that bring it one gets the flow, whatever the provider answers afterwards.
   */
  spendState(ctx: DataHandle, state: string, scope: SessionScope): Promise<AuthFlow | null>
  /** Optimistic on `version`: null when another step moved the flow first. */
  advance(
    ctx: DataHandle,
    flowId: string,
    version: number,
    patch: {
      subjectId?: string | null
      candidateSubjectId?: string | null
      flowName?: string | null
      stageIndex?: number
      satisfied?: string[]
      /** The step was closed by a reserved verification that proved right: it gives its attempt back. */
      refundAttempt?: boolean
      /** Replaces what the flow holds from outside: how a return code is spent, once. */
      external?: AuthFlowExternal
    }
  ): Promise<AuthFlow | null>
  /**
   * Stores the code as an HMAC keyed by the flow secret, and applies both ceilings atomically. With
   * `withhold` the ceiling of the subject refuses nothing: past it the send is counted on the flow
   * with a code nobody has, and answered as `withheld`, so what follows is what an address that is
   * nobody meets.
   */
  recordChallenge(
    ctx: DataHandle,
    flowId: string,
    data: { secret: string; method: string; code: string; expiresAt: Date | string; limits: ChallengeLimits; withhold?: boolean }
  ): Promise<ChallengeRecord>
  /**
   * One conditional `UPDATE`: two concurrent submissions of the right code have one winner.
   * `perSubject` caps the wrong codes of a proven subject across its flows; at the cap the right
   * code is refused too, and two flows of one subject racing cannot both pass under it.
   */
  consumeChallenge(
    ctx: DataHandle,
    flowId: string,
    data: { secret: string; code: string; maxAttempts: number; perSubject?: ReadonlyArray<SubjectWindow> }
  ): Promise<ChallengeConsumption>
  /**
   * Counts one verification of a method the store does not check itself (a TOTP code): one
   * conditional `UPDATE` on the same counter as `consumeChallenge`, under the same ceilings, run
   * before the code is tested.
   */
  recordAttempt(
    ctx: DataHandle,
    flowId: string,
    data: { secret: string; maxAttempts: number; perSubject?: ReadonlyArray<SubjectWindow> }
  ): Promise<AttemptRecord>
  /**
   * With a `state` a round trip begins, and the result of an earlier one is dropped: it could no
   * longer be told apart. Answers the row as it left it, null when the flow is not live.
   */
  bindExternal(ctx: DataHandle, flowId: string, data: { state?: string | null; external: AuthFlowExternal }): Promise<AuthFlow | null>
  /**
   * What the return brought, at the `version` its `spendState` answered: false when the flow asked
   * the provider again meanwhile. `external` goes in the same statement: it carries the hash of the
   * code minted for this return, so a code is good for the result it was made with.
   */
  recordExternalResult(ctx: DataHandle, flowId: string, version: number, result: ExternalAuthResult, external: AuthFlowExternal): Promise<boolean>
  /** Like a result, at the same `version`. */
  recordExternalFailure(ctx: DataHandle, flowId: string, version: number, failure: ExternalAuthFailure): Promise<boolean>
  /**
   * Spends the flow. `forgiveSeconds` also takes the attempts of its subject out of any window that
   * short; a longer one keeps counting them.
   */
  completeFlow(ctx: DataHandle, flowId: string, options?: { forgiveSeconds?: number }): Promise<boolean>
  cancelFlow(ctx: DataHandle, flowId: string): Promise<boolean>
  purgeExpired(ctx: DataHandle, before?: Date | string): Promise<number>
}

/** A link between an identity at a provider and a subject. Unique on the four keys, never on the email. */
export interface ExternalIdentity {
  id: string
  scope: SessionScope
  /** The subject's `externalId`, as `session.subjectId`. */
  subjectId: string
  provider: string
  issuer: string
  subject: string
  emailAtLink?: string | null
  createdAt: Date | string
  lastUsedAt?: Date | string | null
}

export interface ExternalIdentityKey {
  scope: SessionScope
  provider: string
  issuer: string
  subject: string
}

export interface ExternalIdentityManagement {
  isImplemented(): boolean
  findLink(ctx: DataHandle, key: ExternalIdentityKey): Promise<ExternalIdentity | null>
  createLink(ctx: DataHandle, data: ExternalIdentityKey & { subjectId: string; emailAtLink?: string | null }): Promise<ExternalIdentity>
  listOfSubject(ctx: DataHandle, subjectId: string, scope: SessionScope): Promise<ExternalIdentity[]>
  /** Removes the link only when it belongs to `subjectId`. */
  removeLink(ctx: DataHandle, id: string, subjectId: string): Promise<boolean>
  touch(ctx: DataHandle, id: string): Promise<boolean>
}

/** Settings of a container, one JSON value per key. Never a secret. */
export interface SettingManagement {
  isImplemented(): boolean
  /** The stored value, or null when the key was never written. */
  get(ctx: DataHandle, key: string): Promise<unknown>
  set(ctx: DataHandle, key: string, value: unknown, updatedBy?: string | null): Promise<void>
  remove(ctx: DataHandle, key: string): Promise<boolean>
}

export type IdentityProviderType = 'oidc'

/** A tenant's own provider, in the control plane registry. Never in `tenant.config`. */
export interface IdentityProvider {
  id: string
  tenantId: string
  key: string
  type: IdentityProviderType
  status: 'active' | 'disabled'
  config: OidcProviderSettings
  createdAt: Date | string
  updatedAt: Date | string
}

/** What only `get` returns: the client secret, decrypted by the data layer. */
export interface IdentityProviderWithSecret extends IdentityProvider {
  clientSecret: string | null
}

export interface IdentityProviderManagement {
  isImplemented(): boolean
  list(ctx: ControlHandle, tenantId: string): Promise<IdentityProvider[]>
  get(ctx: ControlHandle, tenantId: string, key: string): Promise<IdentityProviderWithSecret | null>
  create(
    ctx: ControlHandle,
    data: {
      tenantId: string
      key: string
      type: IdentityProviderType
      status?: 'active' | 'disabled'
      config: OidcProviderSettings
      clientSecret?: string | null
    }
  ): Promise<IdentityProvider>
  update(
    ctx: ControlHandle,
    tenantId: string,
    key: string,
    patch: { status?: 'active' | 'disabled'; config?: OidcProviderSettings; clientSecret?: string | null }
  ): Promise<IdentityProvider | null>
  remove(ctx: ControlHandle, tenantId: string, key: string): Promise<boolean>
  /** Every provider of the tenant, with its secret; answers how many rows went. */
  removeAll(ctx: ControlHandle, tenantId: string): Promise<number>
}

export type ChallengePurpose = 'identify' | 'verify'

/**
 * Why a code travels. `identify` and `verify` are the login's; `destruction` is the second factor
 * of destroying a tenant's data (docs/API_V5.md §6.2), sent on the control plane with `tenantId`
 * naming the tenant about to be destroyed. A message worded as a sign-in would hide exactly that.
 */
export type DeliveryPurpose = ChallengePurpose | 'destruction'

/**
 * One code to deliver. The consumer composes subject and text: the backend hands over data,
 * not presentation. `to` is always the address on file, never one taken from a request body.
 */
export interface ChallengeDelivery {
  channel: ChallengeChannel
  to: string
  code: string
  purpose: DeliveryPurpose
  expiresAt: Date | string
  plane: AuthPlane
  tenantId: string | null
  subjectId: string
  locale?: string | null
}

export interface ChallengeDeliveryManagement {
  isImplemented(): boolean
  deliver(message: ChallengeDelivery): Promise<void>
}

/** The closed vocabulary of the access log. A successful renewal is deliberately not an event. */
export type AccessEvent =
  | 'login.succeeded'
  | 'login.failed'
  | 'flow.started'
  | 'stage.passed'
  | 'stage.failed'
  | 'challenge.sent'
  | 'challenge.refused'
  | 'flow.expired'
  | 'flow.exhausted'
  | 'idp.linked'
  | 'idp.unlinked'
  | 'idp.provisioned'
  | 'idp.rejected'
  | 'account.pending'
  | 'account.approved'
  | 'mfa.enrolled'
  | 'mfa.disabled'
  | 'mfa.blocked'
  | 'mfa.emergency_reset'
  | 'step-up.succeeded'
  | 'step-up.failed'
  | 'logout'
  | 'session.revoked'
  | 'session.reuse_detected'
  | 'tokens.invalidated'

/** One access, as written. Never a password, a code, a secret, a token or a claim. */
export interface AccessLogEntry {
  event: AccessEvent
  outcome: 'success' | 'failure'
  scope: SessionScope
  code?: string | null
  /** The subject's `externalId`; null when the subject is not known. */
  subjectId?: string | null
  methods?: string[]
  provider?: string | null
  flowId?: string | null
  sid?: string | null
  /** Truncated by the manager (/24, /48), or dropped with `ACCESS_LOG_IP=none`. */
  ip?: string | null
  /** The impersonation the request ran under, whose request names the operator; null when the subject acted. */
  impersonationId?: string | null
}

export interface AccessLogRecord extends AccessLogEntry {
  id: string
  occurredAt: Date | string
}

export interface AccessLogManagement {
  isImplemented(): boolean
  /** Refuses an event outside the vocabulary. */
  record(ctx: DataHandle, entry: AccessLogEntry): Promise<AccessLogRecord>
  /**
   * `scope` is a condition the query cannot relax, `_logic` included: without tenants both planes
   * write into the same container, and each reads only its own rows.
   */
  findQuery(ctx: DataHandle, query: VQuery, scope?: SessionScope): Promise<VFindResult<AccessLogRecord>>
  countQuery(ctx: DataHandle, query: VQuery, scope?: SessionScope): Promise<number>
  /** Rows older than `before`, of one scope or of both. */
  purgeBefore(ctx: DataHandle, before: Date | string, scope?: SessionScope): Promise<number>
  /** Rows past the retention of their own scope (90 and 180 days by default), in one statement. */
  purgeExpired(ctx: DataHandle, now?: Date): Promise<number>
}

/**
 * The closed vocabulary of the governance log: what an operator did to the platform, and the acts
 * on the integration tokens of a container, written in that container's own log.
 */
export type GovernanceAction =
  | 'tenant.created'
  | 'tenant.updated'
  | 'tenant.suspended'
  | 'tenant.restored'
  | 'tenant.deleted'
  | 'tenant.exported'
  | 'tenant.downloaded'
  | 'tenant.export_expired'
  | 'tenant.imported'
  | 'tenant.moved'
  | 'tenant.destruction_requested'
  | 'tenant.destroyed'
  | 'impersonation.started'
  | 'impersonation.ended'
  | 'system_user.created'
  | 'system_user.updated'
  | 'system_user.deleted'
  | 'system_user.blocked'
  | 'system_user.unblocked'
  | 'system_user.mfa_reset'
  | 'identity_provider.created'
  | 'identity_provider.updated'
  | 'identity_provider.deleted'
  | 'account_creation.changed'
  | 'account_creation.reset'
  | 'token.created'
  | 'token.updated'
  | 'token.reissued'
  | 'token.pairing_code_issued'
  | 'token.paired'
  | 'token.blocked'
  | 'token.unblocked'
  | 'token.deleted'

/**
 * `success` for a change written in the same transaction as its event. An effect no transaction
 * reaches (an export, the drop of a container) writes an `intent` first, and then its `success`
 * or `failure` with `intentId`: an intent with no outcome is an effect that may have happened.
 */
export type GovernanceOutcome = 'success' | 'intent' | 'failure'

/** The table the identity that acted is a row of. */
export type GovernanceActorKind = 'user' | 'system_user' | 'token'

/** One governance event, as written. Never the value of a secret, a token or a configuration. */
export interface GovernanceLogEntry {
  action: GovernanceAction
  outcome: GovernanceOutcome
  /** The intent an outcome closes. */
  intentId?: string | null
  /** The actor's `id`: the `externalId` is rotated by a revocation, the `id` never changes. */
  actorId?: string | null
  /**
   * Which row `actorId` is: `system_user` for an operator, `user` for a user of `tenantId`'s
   * container or of the container the row is in, `token` for an integration token of the
   * container the row is in. Null with no actor, as for a job.
   */
  actorKind?: GovernanceActorKind | null
  /** The tenant a control-plane row is about. Null inside a tenant's container, which is the tenant. */
  tenantId?: string | null
  /** What the action was done to, when it is not the tenant: an operator, a provider key, a user. */
  targetId?: string | null
  /** Field names, counts, references, a stated reason. */
  detail?: Record<string, unknown> | null
  requestId?: string | null
  /** Truncated by the manager (/24, /48), or dropped with `ACCESS_LOG_IP=none`, as in the access log. */
  ip?: string | null
}

export interface GovernanceLogRecord extends GovernanceLogEntry {
  id: string
  occurredAt: Date | string
}

/**
 * The governance log of the container `ctx` opens: the control plane's, or a tenant's own. A
 * container never reads or writes another's.
 */
export interface GovernanceLogManagement {
  isImplemented(): boolean
  /**
   * Refuses an action or an outcome outside the vocabulary, and in a tenant's container every
   * action but the acts on its tokens: the platform's events stay on the control plane.
   */
  record(ctx: DataHandle, entry: GovernanceLogEntry): Promise<GovernanceLogRecord>
  /**
   * Runs `change` in one transaction of the container and hands it a handle bound to it: what is
   * written through that handle, the events included, commits together or not at all. Every
   * call inside goes through `tx`; on PGlite a call on the outer handle waits for the transaction
   * that waits for it.
   */
  within<H extends DataHandle, T>(ctx: H, change: (tx: H) => Promise<T>): Promise<T>
  /**
   * With `scope`, only the actions of that kind, a condition added after everything the query
   * asks: without tenants the operators' acts and the tenant's sit in the same container.
   */
  findQuery(ctx: DataHandle, query: VQuery, scope?: GovernanceScope): Promise<VFindResult<GovernanceLogRecord>>
  countQuery(ctx: DataHandle, query: VQuery, scope?: GovernanceScope): Promise<number>
}

/** `platform`: an act on the platform, kept on the control plane. `container`: an act on a container's own credentials. */
export type GovernanceScope = 'platform' | 'container'

// Callback type signature: (uploadOrId, req, res) => void
export type TransferCallback = (data: any, req: any, res: any) => void

export interface TransferManagement {
  isImplemented(): boolean
  getPath(): string
  getServer(): any
  onUploadCreate(callback: TransferCallback): void
  onUploadFinish(callback: TransferCallback): void
  onUploadTerminate(callback: TransferCallback): void
  /**
   * Serves a tus request as `owner` (the request's subject, `undefined` when anonymous): an upload
   * it creates is bound to the owner, kept in the upload's metadata as `owner`, and an upload bound
   * to another answers 404.
   *
   * With `cors: 'host'`, as the framework calls it, the CORS headers are already on `res` and the
   * manager writes none of its own: an origin the application does not allow has none there either,
   * and the answer must stay without.
   */
  handle(req: any, res: any, owner?: string, options?: { cors?: 'host' }): Promise<void>
  /**
   * Deletes every upload, finished or not, whose `owner` `owns` answers true for, and answers how
   * many went; an upload with no owner stays. The destruction of a tenant calls it for the tenant's.
   */
  removeOwned(owns: (owner: string) => boolean): Promise<number>
  /**
   * Asked only for a request on the transfer path that authenticated no subject: `true` serves
   * it anyway (a signed link, say), anything else answers 401. A request with a valid credential
   * is served without asking.
   */
  isValid(req: FastifyRequest): Promise<boolean>
}

/**
 * The registry and the life cycle of containers. Every registry method takes a
 * ControlHandle: passing a TenantHandle does not compile.
 *
 * Resolution lives in the core, which reads and verifies the token and hands down only the
 * identifier; there is no context switching, because the framework never mutates session state.
 */
export interface TenantManagement {
  isImplemented(): boolean

  listTenants(ctx: ControlHandle, query?: VQuery): Promise<VFindResult<Tenant>>
  /** Every active tenant, by id: what a loop over the fleet reads, outside the page size clients are allowed. */
  listActiveTenants(ctx: ControlHandle): Promise<Tenant[]>
  getTenant(ctx: ControlHandle, id: string): Promise<Tenant | null>
  getTenantBySlug(ctx: ControlHandle, slug: string): Promise<Tenant | null>
  createTenant(ctx: ControlHandle, data: any): Promise<Tenant>
  /** Writes `name` and `config` and nothing else: every other column belongs to the operation that changes it. */
  updateTenant(ctx: ControlHandle, id: string, data: { name?: string; config?: Record<string, unknown> }): Promise<Tenant | null>
  /**
   * Moves the row from one status to another, or answers null, having touched nothing, when it is
   * not in `from`: how a tenant leaves service for its last export, and gets its status back.
   */
  changeTenantStatus(ctx: ControlHandle, id: string, change: { from: Tenant['status']; to: Tenant['status'] }): Promise<Tenant | null>
  /** Like `updateTenant` and `softDeleteTenant`, false on a row in transit (`moving`, `destroying`) or destroyed. */
  suspendTenant(ctx: ControlHandle, id: string, reason?: string): Promise<boolean>
  /** Makes the row `active` from any status but `destroyed`, a transit whose operation is gone included. */
  restoreTenant(ctx: ControlHandle, id: string): Promise<boolean>
  /** Soft-deletes the registry row only. It does NOT remove data: that is destroyContainer. */
  softDeleteTenant(ctx: ControlHandle, id: string): Promise<boolean>
  /** Marks the row `moved`, only from `moving`: a package made of a tenant in service may miss what it wrote after. */
  markTenantMoved(ctx: ControlHandle, id: string, destination: string): Promise<boolean>
  /** Marks the row `destroyed` once its container is gone. Update, suspend, restore and soft delete leave such a row alone. */
  markTenantDestroyed(ctx: ControlHandle, id: string): Promise<boolean>

  openContainer(tenantId: string): Promise<TenantHandle>
  closeContainer(handle: TenantHandle): Promise<void>
  migrateContainer(tenantId: string, target?: string): Promise<string>
  exportContainer(tenantId: string, destination: string): Promise<any>
  /** Irreversible. Only ever called after a successful export. */
  destroyContainer(tenantId: string): Promise<boolean>
  inspectContainer(tenantId: string): Promise<any>
}

/** Platform administrators, in the control plane. They are never tenant users. */
export interface SystemUserManagement {
  isImplemented(): boolean
  createSystemUser(ctx: ControlHandle, data: NewSystemUser): Promise<SystemUserRecord>
  /** `data.version` is a condition, as in `UserManagement.updateUserById`. */
  updateSystemUserById(ctx: ControlHandle, id: string, data: Record<string, unknown>): Promise<SystemUserRecord | null>
  deleteSystemUser(ctx: ControlHandle, id: string): Promise<boolean>
  retrieveSystemUserById(ctx: ControlHandle, id: string): Promise<SystemUserRecord | null>
  retrieveSystemUserByEmail(ctx: ControlHandle, email: string): Promise<SystemUserRecord | null>
  retrieveSystemUserByExternalId(ctx: ControlHandle, externalId: string): Promise<SystemUserRecord | null>
  retrieveSystemUserByPassword(ctx: ControlHandle, email: string, password: string): Promise<SystemUserRecord | null>
  /** As `resetExternalId` of the tenant users: a new public identifier, and null when `from` is not the one held. */
  resetExternalId(ctx: ControlHandle, id: string, options?: { from?: string | null }): Promise<string | null>
  blockSystemUserById(ctx: ControlHandle, id: string, reason: string): Promise<boolean>
  unblockSystemUserById(ctx: ControlHandle, id: string): Promise<boolean>
  /** As `UserManagement.keepingLastHolder`, on the control plane. */
  keepingLastHolder<T>(ctx: ControlHandle, id: string, role: string, change: (tx: ControlHandle) => Promise<T>): Promise<T>
  /**
   * As `UserManagement.within`, on the control plane: a new second factor and its state commit
   * together. Leave it out where there is no transaction to offer.
   */
  within?<T>(ctx: ControlHandle, change: (tx: ControlHandle) => Promise<T>): Promise<T>

  // The second factor of tenant destruction. See docs/SCHEMA_V5.md §3.2.
  /** As `UserManagement.saveMfaEnrolment`, on the control plane. */
  saveMfaEnrolment(ctx: ControlHandle, userId: string, secret: string, expiresAt: Date): Promise<boolean>
  retrieveMfaEnrolment(ctx: ControlHandle, userId: string): Promise<string | null>
  /** As `UserManagement.saveMfaSecret`, on the control plane. */
  saveMfaSecret(ctx: ControlHandle, userId: string, secret: string, options?: { from?: string | null }): Promise<boolean>
  retrieveMfaSecret(ctx: ControlHandle, userId: string): Promise<string | null>
  enableMfa(ctx: ControlHandle, userId: string): Promise<boolean>
  disableMfa(ctx: ControlHandle, userId: string): Promise<boolean>
  /** As `UserManagement.recordMfaCounter`, on the control plane. */
  recordMfaCounter(ctx: ControlHandle, userId: string, counter: number): Promise<boolean>
  countQuery(ctx: ControlHandle, data: VQuery): Promise<number>
  findQuery(ctx: ControlHandle, data: VQuery): Promise<VFindResult<Partial<SystemUserRecord>>>
}

declare module 'fastify' {
  export interface FastifyRequest {
    user?: AuthenticatedUser
    token?: AuthenticatedToken
    startedAt?: Date
    /** Query string and body merged, the body winning on a shared key. */
    data(): Data & VQuery
    /** Only the query string. */
    queryData(): Data & VQuery
    /** Only the body. */
    bodyData(): Data & VQuery
    parameters(): Data
    roles(): string[]
    hasRole(role: Role): boolean
    trackingData?: any
    /** The control plane. Present whenever a data layer is loaded. */
    control?: ControlHandle
    /** The container of this request's tenant. Absent on a single-tenant deployment. */
    tenant?: TenantHandle
    /** The registry row of this request's tenant. A record, never a connection. */
    tenantInfo?: Tenant
    /**
     * The platform administrator behind a control-scope request.
     *
     * Deliberately NOT `req.user`: a system user is not a tenant user, and one field holding
     * either would put the two identities back in the same slot.
     */
    systemUser?: SystemUserRecord
    /** What this request borrowed from the data layer, and gives back exactly once. */
    dataScope?: DataRequestScope
    /**
     * The live impersonation session behind this request, when the token carries `imp`.
     * Verified against the control plane on every request: a JWT that is still
     * cryptographically valid is not a session that is still allowed.
     */
    impersonation?: Impersonation
    /**
     * Reset token minted by `POST /auth/forgot-password`, handed to the
     * `global.postForgotPassword` middleware so the consumer can deliver it
     * (e.g. email a reset link). Set only when the account exists and is valid.
     * MUST NOT be serialized into the response: the endpoint answers a generic
     * `{ok:true}` to avoid account enumeration.
     */
    resetToken?: string
    /**
     * Confirmation token minted by `POST /auth/register` for the account it created, and by
     * `POST /auth/resend-confirmation` for one that still waits, handed to the `global.postAuth`
     * middleware so the consumer can deliver it (e.g. email a confirmation link that calls
     * `POST /auth/confirm-email`). Unset when the address was already registered, or has nothing to
     * confirm, so a consumer that delivers it before answering makes the two answers differ in
     * latency: deliver after the response. MUST NOT be serialized into the response.
     */
    confirmationToken?: string
    /** Raw request body, populated by `fastify-raw-body` when enabled on the route. */
    rawBody?: string | Buffer
    /**
     * Whose the uploads of this request are on the transfer endpoint, as the endpoint binds them;
     * `undefined` when anonymous. Present only when a transfer manager is mounted.
     */
    transferOwner?(): string | undefined
    /** Multipart helpers, populated by `@fastify/multipart`. */
    isMultipart(): boolean
    file(options?: any): Promise<any>
    files(options?: any): AsyncIterableIterator<any>
  }
  /**
   * What the ROUTER writes onto a route's config, which is not what an author writes in the route
   * file: `scope: 'control'` becomes `tenantContext: false` (lib/loader/router.ts), and the roles
   * a route requires are threaded as objects rather than codes.
   *
   * The hooks read these on every request: typed here, a renamed field is found by the compiler
   * and not by a failing request.
   */
  export interface FastifyContextConfig {
    tenantContext?: boolean
    /** Reserved to the framework's return routes: the tenant is read from the flow `state`. */
    tenantFrom?: 'flow-state'
    /** Set by the router from the route's `freshAuth`. */
    freshAuth?: boolean
    requiredRoles?: Role[]
    /** The route's own method and path, threaded by the router so a refusal can name them. */
    method?: string
    url?: string
    scope?: 'tenant' | 'control'
    tracking?: { strict?: boolean }
    cache?: NormalizedRouteCache
  }
  /**
   * The managers a consumer injects through `start(decorators)`, declared where Fastify can see
   * them.
   *
   * Undeclared, `req.server['userManager']` is a string index on an instance that declares no
   * such property, which is an implicit `any` in the one place where a wrong call is most
   * expensive. Declaring them here types every call site at once, and turns the contract in
   * `index.ts` and in the documentation into something the compiler checks.
   *
   * None of them is optional, and that is the honest shape: `start()` decorates every one before
   * the server accepts a request, with the no-op defaults where a consumer injected nothing. A
   * build without a data layer therefore has all of them; what it does not have is an implementation,
   * and asking one of those is an error that says so. Declaring them optional would put a
   * `possibly undefined` on hundreds of call sites to describe a state that never happens.
   */
  export interface FastifyInstance {
    userManager: UserManagement
    tokenManager: TokenManagement
    trackingManager: TrackingManagement
    tenantManager: TenantManagement
    systemUserManager: SystemUserManagement
    impersonationManager: ImpersonationManagement
    destructionManager: DestructionManagement
    sessionManager: SessionManagement
    mfaManager: MfaManagement
    transferManager: TransferManagement
    authFlowManager: AuthFlowManagement
    externalIdentityManager: ExternalIdentityManagement
    identityProviderManager: IdentityProviderManagement
    challengeDeliveryManager: ChallengeDeliveryManagement
    accessLogManager: AccessLogManagement
    governanceLogManager: GovernanceLogManagement
    settingManager: SettingManagement
    noticeManager: NoticeManagement
    /** Not a manager: the authenticators of both planes, built by `start()`. */
    authRegistry: AuthenticatorRegistry
    /** Not a manager: the packages that follow a tenant's life, in the order given to `start()`. */
    tenantLifecycles: readonly TenantLifecycle[]
    /** Not a manager: the packages that have notices for the administrators, in the order given to `start()`. */
    noticeSources: readonly NoticeSource[]
    /** Not a manager: the project's part in the creation of every user, null without one. */
    onUserCreated: OnUserCreated | null
  }
}

export interface FastifyRequest extends FastifyRequest {
  user?: AuthenticatedUser
  token?: AuthenticatedToken
  startedAt?: Date
  data(): Data & VQuery
  queryData(): Data & VQuery
  bodyData(): Data & VQuery
  parameters(): Data
  roles(): string[]
  hasRole(role: Role): boolean
  trackingData?: any
  control?: ControlHandle
  tenant?: TenantHandle
  tenantInfo?: Tenant
  /** Reset token minted by `POST /auth/forgot-password` — see the `fastify` module augmentation above. */
  resetToken?: string
  /** Confirmation token minted by `POST /auth/register`: see the `fastify` module augmentation above. */
  confirmationToken?: string
  /** Raw request body, populated by `fastify-raw-body` when enabled on the route. */
  rawBody?: string | Buffer
  /** The owner the transfer endpoint binds this request's uploads to: see the `fastify` module augmentation above. */
  transferOwner?(): string | undefined
  /** Multipart helpers, populated by `@fastify/multipart`. */
  isMultipart(): boolean
  file(options?: any): Promise<any>
  files(options?: any): AsyncIterableIterator<any>
}

export interface global {}

declare global {
  var log: any
  /** Whether `@volcanicminds/tools` writes on `log`: false with `LOG_LEVEL=silent`, else true. */
  var isLoggingEnabled: boolean
  var server: any
  var config: GeneralConfig
  var transferConfig: TransferConfig
  var transferPath: string | null
  var roles: Roles
  /** The control-scope catalogue. Separate map, separate namespace. */
  var systemRoles: SystemRoles
  /** The control capabilities a route may ask for: the framework's and the declared ones. */
  var systemCapabilities: readonly SystemCapability[]
  /** The flows of both planes (`config/authFlows.ts`), frozen, read by the manifest and the engine. */
  var authFlows: ResolvedAuthFlows
  /**
   * The i18n instance loaded at boot (`lib/loader/translation.ts`).
   *
   * Used as `global.t` in several places; declared here so none of those is an implicit any on a
   * global.
   */
  var t: any
  var tracking: TrackChangesList
  var trackingConfig: Data
  // The data layer has no ambient global: a global connection is a context nobody declared,
  // and reading it serves a request whatever the pool happens to hold. Whoever needs
  // the control plane receives a ControlHandle, whoever needs a tenant a TenantHandle, and
  // both arrive on the request.
  var routes: ConfiguredRoute[]
  var cache: any
}

export { global }
