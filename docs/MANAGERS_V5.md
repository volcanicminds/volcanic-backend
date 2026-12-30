# Manager contracts (v5)

> **Status: specification. Implement exactly this.**
> Target: `@volcanicminds/backend` v5.
> These interfaces are **the integration surface of the consumer**: they are what a project
> injects through `start(decorators)`. Changing one of them after v5 ships is a breaking change.

## 1. The two handles

Every function that touches data receives, as its **first argument**, the handle that says
*where* it operates. Nothing is deduced from ambient state, ever.

```ts
declare const controlBrand: unique symbol
declare const tenantBrand: unique symbol

/** A connection bound to the control plane (the tenant registry, system users). */
export type ControlHandle = { readonly [controlBrand]: true }

/** A connection bound to one tenant container (schema, database, or file). */
export type TenantHandle = { readonly [tenantBrand]: true; readonly tenantId: string }

/** Application data: the tenant container when tenancy is on, the control plane when it is `none`. */
export type DataHandle = ControlHandle | TenantHandle
```

**The core declares the brands, the data layer supplies the client.** The types above live in
`types/global.d.ts` and carry no ORM in them: the engine name does not appear in the public
API, and typing the handle as `DrizzleDatabase & brand` in the core would put it
there, in the one file every consumer loads. The data layer re-exports the same handles widened
to its client — `export type ControlDb = ControlHandle & NodePgDatabase` — and offers
`asClient(handle)` for the rare place that writes a query by hand instead of going through a
manager. Everything else takes a handle and passes it on, which is all a controller needs.

The handle of a request is read with one helper, so the choice is made in one place, and the
helper is **exported** (`import { dataContext } from '@volcanicminds/backend'`): an application
built on the framework makes the choice with the same function the framework uses.

`dataContext(req)` is **not** `req.tenant ?? req.control`. It answers exactly three cases and
none of them is a fallback (`lib/util/tenancy.ts`):

| The request | What it gets |
|---|---|
| declares `scope: 'control'` | the control plane, because it asked for it |
| runs where no `tenants` block is declared | the control plane, because that is where the application data lives |
| is a tenant route with a resolved container | the container |

A tenant route that reaches its handler **without** a resolved container gets a
`NoDataContextError`, never the control plane. Writing `req.tenant ?? req.control` by hand
inverts that last row: it hands a request that lost its context whatever the control plane
holds, which is the v4 fallback to the global connection under another spelling.
`NoDataContextError` is exported as well, because catching it means catching a bug in the
resolution and not a bad request.

The brands are phantom types: they cost nothing at runtime and make
`tenantManager.createTenant(tenantHandle, …)` a **compile error**. That is the whole point: the
separation is enforced by the compiler, not by the discipline of whoever writes the query.

On a request:

```ts
req.control      // ControlHandle, always present
req.tenant?      // TenantHandle: the connection to this request's container
req.tenantInfo?  // Tenant: the registry row (id, slug, status, strategy, engine)
```

`req.tenant` is a **connection**, `req.tenantInfo` is a **record**. Keeping them in one property
is how v4 ended up with `@ts-ignore` on every access.

`req.db` and `req.runner` **do not exist in v5**. There are no deprecated aliases: this is a
major version and the migration is documented, not emulated.

---

## 2. Rules that apply to every manager

1. **Every method is `async`** and returns a `Promise`. In v4 several were declared
   `any | null` and were sometimes sync, sometimes not.
2. **The handle is the first parameter**, always named `ctx`. It is greppable: a call without a
   handle does not compile.
3. **No method reads global state.** No `global.connection`, no `global.repository`, no ambient
   request. Those do not exist in v5.
4. **`isImplemented()` stays.** It is how the core knows whether a real manager was injected or
   the null-object of `lib/defaults/managers.ts` is running.
5. **Errors are thrown, not returned as `null`,** whenever the failure is not "the row does not
   exist". A missing row returns `null`; a broken connection, a violated constraint or a missing
   context **throws**.
6. **Sensitive fields never leave a manager.** Password verification happens inside
   `retrieveUserByPassword`; the hash is not returned to the caller under any circumstance.
7. **A row says what the core reads of it.** `UserRecord`, `SystemUserRecord` and `TokenRecord`,
   exported by the package, require `id`, `externalId`, `roles` (codes) and `blocked`, with `email` for
   the two kinds of person, `confirmed` for an account and `name` for a token; the other fields the core
   reads are optional, and a row may hold more. A manager that leaves out a required one does not
   compile. The rows of a `findQuery` are partial, because `_fields` narrows them.

---

## 3. `UserManagement`

Operates on the `user` table, in the **application data** container.

```ts
export interface UserManagement {
  isImplemented(): boolean
  isValidUser(data: UserRecord | null | undefined): boolean
  /** Whether the password is older than `PASSWORD_EXPIRATION_DAYS`. Reads the row, asks nothing. */
  isPasswordToBeChanged(user: UserRecord | null | undefined): boolean

  // `created`, when given, runs in the transaction that inserts the user, with that transaction as
  // its handle: a throw undoes both. Not run when the address is taken (EMAIL_ALREADY_REGISTERED).
  // Without a password the account gets a random secret nobody knows. A taken username throws
  // USERNAME_ALREADY_REGISTERED; with `usernameOptional` the account is created without one.
  createUser(ctx: DataHandle, data: NewUser, created?: (tx: DataHandle, user: UserRecord) => Promise<void>): Promise<UserRecord>
  // An address or a username another account holds throws as on a creation. `version` is a condition:
  // a row that has another one throws VERSION_CONFLICT, and null still means that nobody has `id`.
  updateUserById(ctx: DataHandle, id: string, data: Record<string, unknown>): Promise<UserRecord | null>
  deleteUser(ctx: DataHandle, id: string): Promise<boolean>            // soft delete: sets deleted_at
  /** Invalidates every token of the user, and a pending reset code. Null when nobody has `id`, or when
   *  `from` is given and is not the identifier of the row any more. */
  resetExternalId(ctx: DataHandle, id: string, options?: { from?: string | null }): Promise<string | null>

  retrieveUserById(ctx: DataHandle, id: string): Promise<UserRecord | null>
  retrieveUserByExternalId(ctx: DataHandle, externalId: string): Promise<UserRecord | null>
  retrieveUserByEmail(ctx: DataHandle, email: string): Promise<UserRecord | null>
  retrieveUserByUsername(ctx: DataHandle, username: string): Promise<UserRecord | null>
  retrieveUserByResetPasswordToken(ctx: DataHandle, token: string): Promise<UserRecord | null>
  retrieveUserByConfirmationToken(ctx: DataHandle, token: string): Promise<UserRecord | null>
  /** Constant-time comparison, also for an email that does not exist. */
  retrieveUserByPassword(ctx: DataHandle, email: string, password: string): Promise<UserRecord | null>

  changePassword(ctx: DataHandle, email: string, password: string, oldPassword: string): Promise<boolean>
  /**
   * With `spaced`, null while the token before is younger than a minute or five are good. A new one
   * ends none of those before; without `spaced` it takes the place of the oldest past five.
   */
  forgotPassword(ctx: DataHandle, email: string, ttlSeconds?: number, options?: { spaced?: boolean }): Promise<string | null>
  // The tokens that travel by mail are stored as SHA-256: createUser and forgotPassword return the
  // clear one, once. With `token`, these two spend it in the same UPDATE, and false means that
  // another request spent it first.
  resetPassword(ctx: DataHandle, user: { id: string }, password: string, token?: string): Promise<boolean>
  userConfirmation(ctx: DataHandle, user: { id: string }, token?: string): Promise<boolean>
  /** One more confirmation token for an account that waits, or null: one a minute, five good at once. */
  renewConfirmationToken(ctx: DataHandle, email: string, ttlSeconds?: number): Promise<string | null>

  blockUserById(ctx: DataHandle, id: string, reason: string): Promise<boolean>
  unblockUserById(ctx: DataHandle, id: string): Promise<boolean>
  /** Ends the wait of an account created under `approval`; false when it was not waiting. */
  approveUserById(ctx: DataHandle, id: string): Promise<boolean>
  /** Runs `change` on the account `id`; throws `LAST_ROLE_HOLDER` when nobody who can sign in holds `role` after it. */
  keepingLastHolder<T>(ctx: DataHandle, id: string, role: string, change: (tx: DataHandle) => Promise<T>): Promise<T>
  /** Runs `change` in one transaction. Optional: left out where there is none to offer. */
  within?<H extends DataHandle, T>(ctx: H, change: (tx: H) => Promise<T>): Promise<T>

  countQuery(ctx: DataHandle, data: VQuery): Promise<number>
  findQuery(ctx: DataHandle, data: VQuery): Promise<VFindResult<Partial<UserRecord>>>

  /** The secret of a setup, encrypted, until `expiresAt`; `saveMfaSecret` and `disableMfa` close it. */
  saveMfaEnrolment(ctx: DataHandle, userId: string, secret: string, expiresAt: Date): Promise<boolean>
  retrieveMfaEnrolment(ctx: DataHandle, userId: string): Promise<string | null>
  /** False over a factor that is on, or when `from` is given and is not the `externalId` of the row. */
  saveMfaSecret(ctx: DataHandle, userId: string, secret: string, options?: { from?: string | null }): Promise<boolean>
  retrieveMfaSecret(ctx: DataHandle, userId: string): Promise<string | null>
  enableMfa(ctx: DataHandle, userId: string): Promise<boolean>
  disableMfa(ctx: DataHandle, userId: string): Promise<boolean>
  /**
   * Spends one TOTP step: writes `counter` only where the stored one is null or lower, in one
   * statement, and answers whether it wrote. `false` is a replay, and the caller refuses the code.
   */
  recordMfaCounter(ctx: DataHandle, userId: string, counter: number): Promise<boolean>
  /** Emergency reset performed by an administrator, by id. */
  forceDisableMfa(ctx: DataHandle, userId: string): Promise<boolean>
}
```

`updateUserById` writes the keys it is given, so the routes choose them: `username`, `email`,
`confirmed`, `roles` and `attributes`, plus the `version`, which is compared in the `UPDATE` itself and
never written. `confirmedAt` is derived from `confirmed`. `updateTokenById` and `updateSystemUserById`
treat `version` the same way.

`isValidUser` is asked with the row at every request and at every renewal of a session: it must
refuse a removed user (`deletedAt`), or `deleteUser` changes nothing for the sessions already open.
The core itself refuses a row that carries `blocked`, whatever this method answers.

An address is stored and looked up trimmed and lowercase, on creation, update and every lookup: a
manager that stores it as typed locks its owner out.

`keepingLastHolder` takes a lock, applies the change and counts, in one transaction, and a refusal
undoes the change. The change writes through the `tx` it receives: a write on another handle stays out
of the transaction, and a refusal does not undo it. The core calls it for an update, a removal, a
block and an unregister.

`within` is how the core writes a new password and ends the sessions together: it calls `changePassword`
or `resetPassword`, then `resetExternalId`, `revokeAllOfSubject` and `moveSession`, all with the `tx`
that `within` hands out, so the session manager must take that handle too. A manager that leaves it out
gets the sessions ended first and the password written after (docs/AUTHORIZATION_V5.md §9.5). On both
planes `saveMfaSecret` and `enableMfa` run in it too, so a factor is on with its secret or not at all;
without it a failure in between leaves a secret on an account whose factor is off.

`resetExternalId` ends every login and step-up in progress of the account with its tokens, on
both planes, and both block routes call it: a flow whose first factor is proven must not outlive the
password that proved it.

`renewConfirmationToken` answers null, and writes nothing, for an address without an account, for one
confirmed, blocked or removed, for one whose last token is less than a minute old, two calls together
included, and for one with five good tokens. The framework's row keeps `<epochSeconds>.<SHA-256>` of each
mailed token, of the reset and of the confirmation alike: the deadline beside the hash tells how old it is
and when it leaves the list.

**Changes from v4**: `disableUserById` is removed (it duplicated `blockUserById`);
`forceDisableMfaForAdmin(email)` becomes `forceDisableMfa(ctx, userId)` (the old name described
the caller, not the action, and taking an email invited enumeration);
`forgotPassword` loses its `runner?` parameter, replaced by `ctx`.

**A write that follows a check is conditional on what was checked.** `changePassword` writes only over the
hash it verified, on an account neither blocked nor deleted, and answers false otherwise; a secret
resealed under a new key is written only over the value that was read.

**A taken address must not be told from a free one.** The identifiers of `createUser` come from one
generator for both outcomes: the error of a taken address carries the `id` and `externalId` the row would
have had, and the registration answers with those. A manager of your own attaches them too. A taken
username is hidden the other way: the registration passes `usernameOptional`, and the account is created
without one.

---

## 4. `TokenManagement`

```ts
export interface TokenManagement {
  isImplemented(): boolean
  isValidToken(data: TokenRecord | null | undefined): boolean

  createToken(ctx: DataHandle, data: NewToken): Promise<TokenRecord>
  updateTokenById(ctx: DataHandle, id: string, data: Record<string, unknown>): Promise<TokenRecord | null>
  removeTokenById(ctx: DataHandle, id: string): Promise<boolean>
  resetExternalId(ctx: DataHandle, id: string): Promise<string>
  /** Keeps the hash of the code and its end on the row, in place of any code before it. */
  setPairingCode(ctx: DataHandle, id: string, code: string, expiresAt: Date): Promise<void>
  /** Spends a live code of a live token and returns the row of that token, or null. */
  claimPairingCode(ctx: DataHandle, code: string): Promise<TokenRecord | null>

  retrieveTokenById(ctx: DataHandle, id: string): Promise<TokenRecord | null>
  retrieveTokenByExternalId(ctx: DataHandle, externalId: string): Promise<TokenRecord | null>

  blockTokenById(ctx: DataHandle, id: string, reason: string): Promise<boolean>
  unblockTokenById(ctx: DataHandle, id: string): Promise<boolean>

  countQuery(ctx: DataHandle, data: VQuery): Promise<number>
  findQuery(ctx: DataHandle, data: VQuery): Promise<VFindResult<Partial<TokenRecord>>>
}
```

A token whose `expires_at` is in the past is rejected at authentication time by the core, not by
the manager: `POST /token` signs `expires_at` into the bearer as `exp`. `isValidToken` is asked at
every request with the row and is the only check on it: it must refuse a blocked token and a
removed one (`deletedAt`), or blocking and removing change nothing for the bearer.

`updateTokenById` is called with `name`, `description`, `roles` and `version` at most, the roles already
filtered through the catalogue of the token's plane; the core drops every other field of the
request, so a manager that writes the keys it is given writes only those.

---

## 5. `TenantManagement`

Operates **only** on the control plane, and owns the life cycle of containers. Every method takes
a `ControlHandle`: passing a `TenantHandle` does not compile.

```ts
export interface TenantManagement {
  isImplemented(): boolean

  // ---- registry ----
  listTenants(ctx: ControlHandle, query?: VQuery): Promise<VFindResult<Tenant>>
  /** Every active tenant, with no page clamp: the fleet migration, the purge and the jobs loop over it. */
  listActiveTenants(ctx: ControlHandle): Promise<Tenant[]>
  getTenant(ctx: ControlHandle, id: string): Promise<Tenant | null>
  getTenantBySlug(ctx: ControlHandle, slug: string): Promise<Tenant | null>
  createTenant(ctx: ControlHandle, data: NewTenant): Promise<Tenant>
  /** Writes `name` and `config` and nothing else. */
  updateTenant(ctx: ControlHandle, id: string, data: { name?: string; config?: Record<string, unknown> }): Promise<Tenant | null>
  /** Moves the row between two statuses, or answers null, having touched nothing, when it is not in `from`. */
  changeTenantStatus(ctx: ControlHandle, id: string, change: { from: TenantStatus; to: TenantStatus }): Promise<Tenant | null>
  /** Like `updateTenant` and `softDeleteTenant`, it leaves alone a row that is `moving`, `destroying` or `destroyed`. */
  suspendTenant(ctx: ControlHandle, id: string, reason?: string): Promise<boolean>
  /** Makes the row `active` from every status but `destroyed`. */
  restoreTenant(ctx: ControlHandle, id: string): Promise<boolean>
  /** Soft-deletes the registry row only. It does NOT remove data: see destroyContainer. */
  softDeleteTenant(ctx: ControlHandle, id: string): Promise<boolean>
  /** Marks the row `moved`, only from `moving`, with its destination; `restoreTenant` makes it active again and clears it. */
  markTenantMoved(ctx: ControlHandle, id: string, destination: string): Promise<boolean>
  /** Marks the row `destroyed` once its container is gone; update, suspend, restore and soft delete then leave it alone. */
  markTenantDestroyed(ctx: ControlHandle, id: string): Promise<boolean>

  // ---- containers ----
  /** Opens the tenant's container, or takes the one already open, and holds it until `closeContainer`. */
  openContainer(tenantId: string): Promise<TenantHandle>
  /** Gives the container back. A handle never closed keeps one of the `maxOpen` places. */
  closeContainer(handle: TenantHandle): Promise<void>
  /** Applies the tenant migration set to a container and returns the version reached. */
  migrateContainer(tenantId: string, target?: string): Promise<string>
  /** Dumps the container. Fails, rather than producing a partial file, if the tool is missing. */
  exportContainer(tenantId: string, destination: string): Promise<ExportResult>
  /** Irreversible. Only ever called after a successful export. */
  destroyContainer(tenantId: string): Promise<boolean>
  /** Read-only report: schema version, size, row counts. Used by the destruction preview. */
  inspectContainer(tenantId: string): Promise<ContainerReport>
}
```

**Gone from v4**: `resolveTenant(req)` and `switchContext(tenant, db)`. Tenant **resolution**
moves into the core, which reads and verifies the token and passes only the tenant identifier
(the dependency-cruiser boundary forbids the data layer from importing core values). Context
**switching** disappears entirely: v5 never mutates session state, it opens a handle.

---

## 6. `SystemUserManagement` (new in v5)

Same authentication surface as `UserManagement`, restricted to the control plane, without
self-registration.

```ts
export interface SystemUserManagement {
  isImplemented(): boolean
  createSystemUser(ctx: ControlHandle, data: NewSystemUser): Promise<SystemUserRecord>
  updateSystemUserById(ctx: ControlHandle, id: string, data: Record<string, unknown>): Promise<SystemUserRecord | null>
  deleteSystemUser(ctx: ControlHandle, id: string): Promise<boolean>
  retrieveSystemUserById(ctx: ControlHandle, id: string): Promise<SystemUserRecord | null>
  retrieveSystemUserByEmail(ctx: ControlHandle, email: string): Promise<SystemUserRecord | null>
  retrieveSystemUserByExternalId(ctx: ControlHandle, externalId: string): Promise<SystemUserRecord | null>
  retrieveSystemUserByPassword(ctx: ControlHandle, email: string, password: string): Promise<SystemUserRecord | null>
  blockSystemUserById(ctx: ControlHandle, id: string, reason: string): Promise<boolean>
  unblockSystemUserById(ctx: ControlHandle, id: string): Promise<boolean>
  /** As `UserManagement.resetExternalId`. */
  resetExternalId(ctx: ControlHandle, id: string, options?: { from?: string | null }): Promise<string | null>
  /** As `UserManagement.keepingLastHolder`, on the control plane. */
  keepingLastHolder<T>(ctx: ControlHandle, id: string, role: string, change: (tx: ControlHandle) => Promise<T>): Promise<T>
  /** Runs `change` in one transaction. Optional: left out where there is none to offer. */
  within?<T>(ctx: ControlHandle, change: (tx: ControlHandle) => Promise<T>): Promise<T>
  countQuery(ctx: ControlHandle, data: VQuery): Promise<number>
  findQuery(ctx: ControlHandle, data: VQuery): Promise<VFindResult<Partial<SystemUserRecord>>>
  // The second factor, as in UserManagement: `saveMfaEnrolment`, `retrieveMfaEnrolment`,
  // `saveMfaSecret`, `retrieveMfaSecret`, `enableMfa`, `disableMfa` and `recordMfaCounter`.
}
```

`deleteSystemUser` is a soft delete, like `deleteUser`. The core refuses a row that carries
`deletedAt` or `blocked` at every door of the control plane (request, renewal, login flow, emailed
code, identity provider), so a replacement returns `deletedAt` on its rows or never returns a
removed one.

---

## 7. `TrackingManagement` (renamed from `DataBaseManagement`)

```ts
export interface TrackingManagement {
  isImplemented(): boolean
  /** The tracked row as it stands, for the baseline of the diff. */
  retrieveBy(ctx: DataHandle, entityName: string, entityId: string): Promise<any | null>
  /** The fields of an entity whose values never enter the trail; without a name, those of every table. */
  sensitiveFields(ctx: DataHandle, entityName?: string): Promise<string[]>
  addChange(ctx: DataHandle, change: NewChange): Promise<Change>
  /** The trail read back, with `actor`: the email or the token's name of who wrote. */
  findQuery(ctx: DataHandle, query: VQuery): Promise<VFindResult<ChangeRecord>>
  countQuery(ctx: DataHandle, query: VQuery): Promise<number>
}
```

The v4 name said "database management" while the interface only wrote the audit trail.
`synchronizeSchemas()` is **removed**: schemas are versioned by migrations, and a
method that rebuilds a schema from metadata is incompatible with that.

**`retrieveBy` returns a row, not `Change[]`.** The method has exactly one caller, the tracker,
and what the tracker needs is the row as it stands *before* the request writes to it, which is
what the v4 method returned, not the audit history of an entity.

`retrieveBy` answers `null` in two cases the caller does not need to tell apart: the row does
not exist, or the table is not one the handle knows. The second is the normal case for a
consumer's own entity, because v5 has no registry of consumer entities (`global.entity` is
gone). Then the consumer supplies the baseline by setting `req.trackingData`, and if nobody
does, the change is recorded with the previous values **absent** rather than invented: an entry
without an `old` key means "not captured", which is not the same claim as `old: null`.

**`sensitiveFields` is required**, and the tracker asks it before it writes: a value of one of those
fields never enters `contents`, whatever the route includes. A field that changed leaves
`{ key, redacted: true }`. The framework's manager answers from the declarations of the tables
(SCHEMA_V5 §5); for a table the handle does not know, and when it is asked without a name, it answers
every name declared sensitive on any table. The tracker asks both: the first answer covers the fields
of the entity, the second what a field carries inside, which may be a row of another table. A manager
of your own answers with the names your entities keep secret, and without a name with all of them.

**Behaviour, and it is a change**: the tracker receives `ctx` and writes inside the
tenant container. If the write fails, the request fails, with an identifiable error code. A route
may opt out declaring `tracking: { strict: false }`, and then the failure is logged and the
request proceeds.

The change is written after the handler has already written its own row, and the two are not
in one transaction: strict mode therefore answers 500 on a request whose data change did
happen. Making them atomic means running the handler inside the tracker's transaction, which
is a different design. Until then, a visible inconsistency beats an invisible one.

---

## 8. `MfaManagement` and `TransferManagement`

They hold no data handle: `MfaManagement` is pure computation, `TransferManagement` owns its own
storage. Both are fully `async`; `TransferManagement` also changed who reaches the endpoint, below.

```ts
export interface MfaManagement {
  generateSetup(appName: string, email: string): Promise<{ secret: string; uri: string; qrCode: string }>
  /** Returns the matched time-step delta when valid, null when invalid. The delta enables replay rejection. */
  verify(token: string, secret: string): Promise<number | null>
}

export interface TransferManagement {
  isImplemented(): boolean
  /** Where the tus endpoint is mounted, e.g. `/files`. */
  getPath(): string
  getServer(): any
  onUploadCreate(callback: TransferCallback): void
  onUploadFinish(callback: TransferCallback): void
  onUploadTerminate(callback: TransferCallback): void
  /**
   * Serves a tus request as `owner`; an upload bound to another owner answers 404. With
   * `cors: 'host'` the CORS headers are already on `res`, and it adds none of its own.
   */
  handle(req: any, res: any, owner?: string, options?: { cors?: 'host' }): Promise<void>
  /** Deletes every upload whose `owner` `owns` answers true for, finished or not; answers how many went. */
  removeOwned(owns: (owner: string) => boolean): Promise<number>
  /** Asked only for a request that authenticated no subject: `true` serves it anyway. */
  isValid(req: FastifyRequest): Promise<boolean>
}
```

`TransferManager` from `@volcanicminds/tools/transfer` implements it and is injected as it is.

**Who reaches the upload endpoint.** The route is mounted outside the router, so it declares no
roles of its own; the framework authenticates whoever carries a credential, and serves them when
they hold a role `options.transfer.roles` lists, refusing the others with 403 `FORBIDDEN`. The
list is required once a manager is mounted: without it, or naming a role the project does not
have, the boot is refused. `public` in the list lets every authenticated subject in. A request with
no credential, or with one that does not verify, is refused with 401 `UNAUTHORIZED` unless
`isValid(req)` answers exactly `true`, which is how a signed upload link gets through, whatever
the list says. An `isValid` that throws serves nothing.

**Whose an upload is.** The framework hands `handle` the request's subject as the owner, within
its tenant: `<tenant id>/token:<id>`, `user:<id>` or `system:<id>`, without the tenant prefix on a
single-tenant deployment, `undefined` when anonymous. `TransferManager` keeps it in the upload's
metadata as `owner` and answers 404 to every other subject, as for an upload that does not exist.
A route that reads an upload from the manager's store (rag's claim of an original) compares that
`owner` with `req.transferOwner()`, which the framework decorates every request with once the
endpoint is mounted.

**From which pages.** The `cors` entry of `config/plugins.ts` decides, as for every other route. With a
manager mounted, the headers a tus client sends join `allowedHeaders` and the ones it reads join
`exposedHeaders`, whatever the project wrote there. The framework copies the headers of the reply (CORS,
Helmet, the request id) to the raw response and calls `handle` with `cors: 'host'`: the manager must add
no `Access-Control-*` header, not even for an origin the policy refuses, which has none on `res`.

With tenants the endpoint is a tenant route, like every route without `scope: 'control'`: the
tenant comes from the token, and the subject is looked up in that tenant's container. An anonymous
request names its tenant as on any other route, or is refused with 400 `TENANT_REQUIRED` before
`isValid` is asked. The uploads themselves are the manager's storage, one for the process, not
one per tenant: the destruction of a tenant removes its uploads with `removeOwned`, by the tenant
prefix of their owner, before the container goes (docs/API_V5.md §6.2).

---

> **`SessionManagement` belongs here and is written in §11.** The code quotes the numbering of
> this file (`lib/database/ports.ts` cites §9 for the section below), so a new manager is appended
> at the end and the existing numbers stay.

## 9. Ports the framework implements (not injected by the consumer)

These are internal, but they are the seam the adapters plug into, and an
implementer needs them written down:

```ts
export interface ConnectionProvider {
  control(): ControlHandle
  /**
   * Opens or reuses the container a registry row points at; obeys the LRU limit.
   * The row is one the caller just read through the tenant manager: the provider does not
   * read the registry again, and never takes a row built from the request.
   */
  tenant(tenant: Tenant, scope?: RequestScope): Promise<TenantHandle>
  /**
   * Releases what was borrowed under this very object: two scopes with one `requestId` are two
   * borrowers. Called once per request, when its response is over and its handler has settled; a
   * second call changes nothing. `scope.released` is the core's: the provider neither reads nor
   * writes it.
   */
  releaseRequestScope(scope: RequestScope): Promise<void>
  /**
   * Runs `work` under a lock every instance shares, or answers `null` at once when it is taken.
   * Without it a scheduled job runs on every instance.
   */
  withLock?<T>(name: string, work: () => Promise<T>): Promise<T | null>
  /**
   * Runs `work` once no request of this process holds the container, and opens it to none
   * meanwhile; `null` when they did not end within `timeoutMs`. With `withLock`, it is what the
   * destruction and the move of a tenant need. No work on the container may outlive `work`: wait
   * for everything it starts.
   */
  whenIdle?<T>(locator: string, timeoutMs: number, work: () => Promise<T>): Promise<T | null>
  /**
   * Whether the container of this locator is there, asked to the server and not to a pool. It
   * rejects when it cannot tell: a caller never takes an error for a `false`. Without it no tenant
   * can be destroyed (503 `DESTRUCTION_NOT_AVAILABLE`).
   */
  containerExists?(locator: string): Promise<boolean>
  /** Why a declared locator cannot name a container here, or `null`. */
  locatorRefusal?(locator: string): string | null
  /** Asks the control database a trivial query; rejects past `timeoutMs`. Readiness calls it. */
  ping?(timeoutMs: number): Promise<void>
  /** Closes the pools. The server and the application may both call it: the second call changes nothing. */
  shutdown(): Promise<void>
}

export interface MigrationRunner {
  pending(container: ContainerRef): Promise<Migration[]>
  apply(container: ContainerRef, target?: string): Promise<string>
  version(container: ContainerRef): Promise<string | null>
}

export interface ContainerLifecycle {
  create(tenant: Tenant): Promise<void>
  export(tenant: Tenant, destination: string): Promise<ExportResult>
  destroy(tenant: Tenant): Promise<void>
  inspect(tenant: Tenant): Promise<ContainerReport>
}

export interface CapabilityMatrix {
  supports(engine: Engine, strategy: Strategy): boolean
  /** Called at boot. Logs fatal and exits 1 on an unsupported combination. */
  assertSupported(config: ResolvedConfig): void
}
```

---

## 10. Migration table for a v4 consumer

| v4 | v5 |
|---|---|
| `userManager.retrieveUserByEmail(email)` | `userManager.retrieveUserByEmail(dataContext(req), email)`, importing `dataContext` from `@volcanicminds/backend`. Not `req.tenant ?? req.control`: see §1 |
| `req.db` / `req.runner` | `req.tenant` / `req.control` |
| `dataBaseManager` | `trackingManager` |
| `dataBaseManager.synchronizeSchemas()` | removed: use migrations |
| `tenantManager.resolveTenant(req)` | removed: the core resolves the tenant |
| `tenantManager.switchContext(tenant, db)` | `tenantManager.openContainer(tenantId)` |
| `userManager.disableUserById(id)` | `userManager.blockUserById(id, reason)` |
| `userManager.forceDisableMfaForAdmin(email)` | `userManager.forceDisableMfa(ctx, userId)` |

---

## 11. `SessionManagement` (new in v5)

The registry behind the refresh credential. A row is a **session**, not a token: `sid` is fixed for
the whole life of the session, what rotates at every renewal is the secret, and `generation` counts
the rotations. That shape is what makes "close this device", "close the family, a stolen secret came
back" and "where am I logged in" the same row and the same lookup. The mechanism is
`docs/AUTHORIZATION_V5.md` §9 and the table is `docs/SCHEMA_V5.md` §2.5.

```ts
export type SessionScope = 'tenant' | 'control'

export type SessionLookup =
  | { outcome: 'current'; session: Session }
  | { outcome: 'grace'; session: Session }
  | { outcome: 'reused'; session: Session }
  | { outcome: 'expired'; session: Session }
  | { outcome: 'revoked'; session: Session }
  | { outcome: 'unknown' }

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
      /** The methods the login satisfied. */
      authMethods?: string[] | null
      /** When the person proved to be there: the moment of the login. */
      authenticatedAt?: Date | string | null
    }
  ): Promise<Session>

  /**
   * Classifies a presented secret. A malformed or unknown secret is an answer, not a throw.
   * `sid` is the one the credential names: when no live secret matches, the row it points at comes
   * back as `named`, and the caller decides whether the credential was minted for its subject.
   */
  findBySecret(ctx: DataHandle, secret: string, graceSeconds: number, sid?: string): Promise<SessionLookup>

  /** Whether the session `sid` goes on. Asked at every request that carries a session token: one read, no write. */
  isLive(ctx: DataHandle, sid: string): Promise<boolean>

  /** Spends the current generation and writes the next one. Null when the generation is stale. */
  rotate(
    ctx: DataHandle,
    sid: string,
    generation: number,
    next: { secret: string; idleExpiresAt: Date | string }
  ): Promise<Session | null>

  /** A step-up: the live, non-impersonated session `sid` of `subjectId` proven again now. Null otherwise. */
  markAuthenticated(ctx: DataHandle, sid: string, subjectId: string, methods: string[]): Promise<Session | null>

  /** True only for the call that closed it. With `subjectId`, only while the row still names that subject. */
  revokeSession(ctx: DataHandle, sid: string, reason: string, subjectId?: string): Promise<boolean>
  /** Returns how many were closed. `exceptSid` is the one session to leave open. */
  revokeAllOfSubject(ctx: DataHandle, subjectId: string, reason: string, exceptSid?: string): Promise<number>
  /** The live session `sid` of `from` belongs to `to` from here on: a subject whose id was renewed. The
   *  same statement gives it `secret`, forgets the one before and moves `generation`. */
  moveSession(ctx: DataHandle, sid: string, from: string, to: string, secret: string): Promise<Session | null>
  listOfSubject(ctx: DataHandle, subjectId: string): Promise<Session[]>
  purgeExpired(ctx: DataHandle, before?: Date | string): Promise<number>
}
```

**The secret goes in and never comes out.** `openSession` takes it in clear, writes its SHA-256 and
keeps nothing else; no method returns one, and `Session` does not carry it. The caller composes the
credential from the secret it already holds, so a container that leaks its rows leaks nothing that
can renew a session. Rule 6 of §2, applied to a credential rather than to a password.

**`findBySecret` classifies and does not decide.** It runs on a string a stranger chose, so every
shape of one has an outcome instead of an exception:

| Outcome | What it means | What the renewal does |
|---|---|---|
| `current` | the secret is the live generation | renews |
| `grace` | the generation just replaced, still inside the tolerance window | renews without rotating, and hands the successor the rotation already wrote: another call of the same session came first |
| `reused` | that same spent generation, outside the window, or an older one: no hash matches and `mintedFor` names a live session | revokes the **whole** session: the server cannot tell the owner from the thief, and nobody can explain it innocently |
| `expired` | the right secret on a row past one of its clocks | refuses |
| `revoked` | a secret of a session already closed | refuses |
| `unknown` | no row carries that hash, in either generation, and `mintedFor` names none | refuses |

The last three are deliberately **one** answer on the wire, `401 REFRESH_REQUIRED`: telling them
apart tells whoever holds a stolen credential which of the three it is holding.

**`rotate` takes the generation it expects to spend**, and that parameter is the whole concurrency
design. The update matches `sid` **and** that generation **and** a row not yet revoked, so of two
renewals racing each other only one can win: the first moves the generation forward, the second
matches no row. `null` is therefore **not an error and must not be raised as one**. It says "somebody
else rotated first": the core looks the secret up again, finds it in the grace window and answers the
successor the winner wrote, which is a function of the spent secret and so the same for both
(docs/AUTHORIZATION_V5.md §9.2). Minting a second live secret there is exactly the bug this signature
exists to prevent. `rotatedAt` in the row it returns is what the window is measured from.

**`markAuthenticated` is the end of a step-up** (docs/AUTH_FLOW_V5.md §8.5): it writes
`authenticated_at` and `auth_methods` in one conditional `UPDATE` that matches the `sid`, its subject,
a row neither revoked nor past either clock, and no `impersonation_id`. `null` means the session can
no longer be confirmed, and the engine answers `STEP_UP_NOT_AVAILABLE`. It moves neither the
generation nor the secret: a step-up confirms a session, it does not renew it.

**Every method takes a `DataHandle`, never a `ControlHandle`**, because a session lives where its
subject lives: a tenant user's inside the tenant container, a platform identity's in the control
plane. Destroying or exporting a tenant therefore carries its sessions with it, and destroying a
customer cannot log out the operator who ordered it. The core never chooses that handle by itself,
the caller does, exactly as for users, and the compiler cannot catch passing the wrong one. The
`scope` column carries the fact instead: both kinds of row sit in the same container of a deployment
without tenants, and a renewal checks the scope it expects rather than trusting where it found the
row.

**`purgeExpired` removes what no renewal could use any more**, which means a row whose **first**
clock has run out, revoked or not. Revocation by itself deletes nothing: the moment and the reason
stay readable for as long as the row would have been usable had nobody closed it. It is called by
the CLI and, opportunistically, by the renewal.

**Without this manager there is no renewal at all**, and that is deliberate rather than an
omission. The null-object default answers `isImplemented(): false`, and the core then refuses the
renewal and the session routes with `404` instead of issuing a refresh credential nobody could ever
consume or revoke. A credential that cannot be spent cannot be revoked either, so shipping one and
calling it a session is the worse of the two failures. A consumer that wants the registry elsewhere,
in Redis for instance, implements this interface and injects it: that is what the port is for.
| sync `encrypt` / `decrypt` | `await encrypt(...)` / `await decrypt(...)` |

---

## 12. `SettingManagement` (new in v5)

```typescript
interface SettingManagement {
  isImplemented(): boolean
  /** The stored value, or null when the key was never written. */
  get(ctx: DataHandle, key: string): Promise<unknown>
  set(ctx: DataHandle, key: string, value: unknown, updatedBy?: string | null): Promise<void>
  remove(ctx: DataHandle, key: string): Promise<boolean>
}
```

One JSON value per key, in the `setting` table of a container. **Each plane writes where it owns
the data**: the platform's rules for every tenant go in the control container, a tenant's choices in
its own. The first user is the account creation rule (docs/API_V5.md §2.5): the key
`account_creation` in the control container holds `{ allowed, default }` for every tenant, the key
`account_creation.mode` in a tenant's container holds what its administrator chose. `set` is one
upsert on the key, never a read followed by a write, so two administrators saving at once cannot
both insert. A value is never a secret: whoever reads a key reads all of it.

**Without this manager** the null-object default answers `isImplemented(): false`, every rule falls
back to the deployment's configuration, and the routes that write a setting answer 503
`SETTINGS_NOT_AVAILABLE`.


---

## 13. `AuthFlowManagement` (new in v5)

The store of the logins in progress (docs/AUTH_FLOW_V5.md §5, table `auth_flow` in
docs/SCHEMA_V5.md §2.7). The flow engine is its only caller.

```typescript
interface AuthFlowManagement {
  isImplemented(): boolean
  /** A proven subject evicts its previous flow in the same statement. The clear secret is hashed. */
  openFlow(ctx: DataHandle, data: {
    flowId: string; scope: SessionScope; secret: string
    subjectId?: string | null; candidateSubjectId?: string | null; flowName?: string | null
    expiresAt: Date | string; ip?: string | null; userAgent?: string | null
    /** 'login' by default; a step-up names the session it confirms and the subject it expects. */
    purpose?: 'login' | 'step-up'; sessionSid?: string | null; expectedSubjectId?: string | null
  }): Promise<AuthFlow>
  /** A malformed or unknown secret is an answer, not a throw. */
  findBySecret(ctx: DataHandle, flowId: string, secret: string): Promise<AuthFlowLookup> // current | expired | unknown
  /** The flow of a `state`, which this call spends: before the provider is asked. Null when it is spent. */
  spendState(ctx: DataHandle, state: string, scope: SessionScope): Promise<AuthFlow | null>
  /** Optimistic on `version`: null when another step moved the flow first. */
  advance(ctx: DataHandle, flowId: string, version: number, patch: {
    subjectId?: string | null; candidateSubjectId?: string | null; flowName?: string | null
    stageIndex?: number; satisfied?: string[]
    /** Gives back the attempt a reserved verification took, once the code proved right. */
    refundAttempt?: boolean
    /** Replaces what the flow holds from outside: how a return code is spent, once. */
    external?: AuthFlowExternal
  }): Promise<AuthFlow | null>
  recordChallenge(ctx: DataHandle, flowId: string, data: {
    secret: string; method: string; code: string; expiresAt: Date | string; limits: ChallengeLimits
    withhold?: boolean              // past the ceiling of the subject: `sent`, `withheld`, a code nobody has
  }): Promise<ChallengeRecord>      // sent | limit (flow or subject)
  /** `perSubject`: the windows the wrong codes of the subject are counted in, across its flows. */
  consumeChallenge(ctx: DataHandle, flowId: string, data: {
    secret: string; code: string; maxAttempts: number; perSubject?: ReadonlyArray<SubjectWindow>
  }): Promise<ChallengeConsumption>
  recordAttempt(ctx: DataHandle, flowId: string, data: {
    secret: string; maxAttempts: number; perSubject?: ReadonlyArray<SubjectWindow>
  }): Promise<AttemptRecord>        // counted (blockedUntil) | exhausted (retryAt)
  /** With a `state` a round trip begins, and the result of an earlier one is dropped. Answers the moved
   *  row, which is the one to go on with; null when the flow is gone. */
  bindExternal(ctx: DataHandle, flowId: string, data: { state?: string | null; external: AuthFlowExternal }): Promise<AuthFlow | null>
  /** `external` replaces the stored one in the same statement: it carries the hash of the return code. */
  recordExternalResult(ctx: DataHandle, flowId: string, version: number, result: ExternalAuthResult, external: AuthFlowExternal): Promise<boolean>
  /** What a failed return leaves for the next step: `{ method, code }`. */
  recordExternalFailure(ctx: DataHandle, flowId: string, version: number, failure: ExternalAuthFailure): Promise<boolean>
  /** `forgiveSeconds` takes the attempts of the subject out of any window that short. */
  completeFlow(ctx: DataHandle, flowId: string, options?: { forgiveSeconds?: number }): Promise<boolean>
  cancelFlow(ctx: DataHandle, flowId: string): Promise<boolean>
  purgeExpired(ctx: DataHandle, before?: Date | string): Promise<number>
}
```

**The purpose is written once, at `openFlow`**, and `advance` cannot change it: the routes after the
first are public and read the purpose, the session and the expected subject from the row, so they
must be facts of the row and not of a request. A step-up row without its `sessionSid` or
`expectedSubjectId` is treated by the engine as no flow at all.

**Every change is one conditional statement.** A read followed by a write would let two steps racing
each other both win: `advance` names the `version` it moves, `consumeChallenge` spends the right code
once and a wrong one costs an attempt in the same `UPDATE`, `recordAttempt` reserves an attempt
**before** a TOTP code is tested, so a burst of parallel guesses meets the ceiling instead of racing
past it, and `recordChallenge` applies the per-flow and per-subject ceilings in the statement that
records the send. `spendState` lets one return in, and `recordExternalResult` and
`recordExternalFailure` write only on the `version` it answered, so a round trip that another one
replaced leaves nothing; the returned `AuthFlow` carries the failure as `externalFailure`. The
comment of `AuthFlow.version` in the types lists the writes that move it.

**No secret is stored in clear.** The flow secret and the `state` are stored as SHA-256, the code as
an HMAC keyed by the flow secret, which the table does not hold, and `external` (PKCE verifier,
`nonce`, enrolment secret, the hash of the return code) is encrypted by the manager with
`MFA_DB_SECRET`. The manager hands `external` back decrypted; the returned `AuthFlow` carries none of
the hashes of the row.

**Retiring is not deleting.** `completeFlow`, `cancelFlow` and an eviction clear every secret and
release the subject slot; the row stays until its sends leave the per-subject window, and
`purgeExpired` removes it after that. The engine purges opportunistically on one start in fifty.

**Without this manager** only a login that closes in one request works (docs/AUTH_FLOW_V5.md §10),
and the boot refuses a configuration that needs more.

## 14. `ExternalIdentityManagement` (new in v5)

The links between an identity at a provider and a subject (docs/SCHEMA_V5.md §2.8).

```typescript
interface ExternalIdentityManagement {
  isImplemented(): boolean
  findLink(ctx: DataHandle, key: ExternalIdentityKey): Promise<ExternalIdentity | null> // { scope, provider, issuer, subject }
  createLink(ctx: DataHandle, data: ExternalIdentityKey & { subjectId: string; emailAtLink?: string | null }): Promise<ExternalIdentity>
  listOfSubject(ctx: DataHandle, subjectId: string, scope: SessionScope): Promise<ExternalIdentity[]>
  /** Removes the link only when it belongs to `subjectId`. */
  removeLink(ctx: DataHandle, id: string, subjectId: string): Promise<boolean>
  touch(ctx: DataHandle, id: string): Promise<boolean>
}
```

A link is found on the four keys and never on an address. `removeLink` takes the owner, so a route
that removes "one of mine" cannot remove somebody else's by guessing an id. Without this manager a
provider login resolves nobody and answers `IDP_IDENTITY_NOT_LINKED`.

## 15. `IdentityProviderManagement` (new in v5)

A tenant's own identity providers, in the control plane (docs/SCHEMA_V5.md §3.5). Every method
takes a `ControlHandle`: the registry is the platform's.

```typescript
interface IdentityProviderManagement {
  isImplemented(): boolean
  list(ctx: ControlHandle, tenantId: string): Promise<IdentityProvider[]>
  /** The only method that answers the client secret, decrypted. */
  get(ctx: ControlHandle, tenantId: string, key: string): Promise<IdentityProviderWithSecret | null>
  create(ctx: ControlHandle, data: {
    tenantId: string; key: string; type: 'oidc'; status?: 'active' | 'disabled'
    config: OidcProviderSettings; clientSecret?: string | null
  }): Promise<IdentityProvider>
  update(ctx: ControlHandle, tenantId: string, key: string, patch: {
    status?: 'active' | 'disabled'; config?: OidcProviderSettings; clientSecret?: string | null
  }): Promise<IdentityProvider | null>
  remove(ctx: ControlHandle, tenantId: string, key: string): Promise<boolean>
  /** Every provider of the tenant; answers how many rows went. Called by the destruction. */
  removeAll(ctx: ControlHandle, tenantId: string): Promise<number>
}
```

**The encryption is the data layer's.** The core cannot import the data layer's crypto
(`core-no-datalayer-import`), so the manager encrypts on write and decrypts in `get`, with the key of
the MFA secrets. `list` never carries the secret. In `update`, a `clientSecret` absent keeps the
stored one and `null` removes it. Without this manager only the deployment's providers exist.

## 16. `ChallengeDeliveryManagement` (new in v5, injected by the consumer)

How a code reaches a person. The framework ships no implementation: the backend emits data, not
presentation, so the consumer composes the subject and the text, in its own language.

```typescript
interface ChallengeDeliveryManagement {
  isImplemented(): boolean
  deliver(message: {
    channel: 'email' | 'sms'
    to: string                // always the address on file, never one taken from a request
    code: string
    purpose: 'identify' | 'verify' | 'destruction'
    expiresAt: Date | string
    plane: 'tenant' | 'control'
    tenantId: string | null
    subjectId: string         // the external id
    locale?: string | null
  }): Promise<void>
}
```

`identify` and `verify` are the login's codes. `destruction` is the second factor of destroying a
tenant's data for an operator without MFA (docs/API_V5.md §6.2): `plane` is `control` and
`tenantId` names the tenant about to be destroyed. Word it as what it is; a message that reads like
a sign-in would hide it.

A consumer wires it to `Mailer` of `@volcanicminds/tools/mailer`, or to anything else:

```typescript
const challengeDeliveryManager = {
  isImplemented: () => true,
  deliver: async ({ to, code, expiresAt }) => {
    await mailer.send({ to, subject: 'Your sign-in code', html: `<p>${code}</p>` })
  }
}
await startServer({ ...layer, challengeDeliveryManager })
```

`deliver` is called after the response is decided and never awaited by the request, because the
latency of a mail server would tell an observer whether an address has an account; a failure is a
log line. `sms` is in the type for the method that will use it; no built-in method sends one yet.
**Without it**, a plane that lists `email-otp` refuses the boot.

## 17. `AccessLogManagement` (new in v5)

The access log (docs/SCHEMA_V5.md §2.9, docs/AUTH_FLOW_V5.md §9).

```typescript
interface AccessLogManagement {
  isImplemented(): boolean
  /** Refuses an event outside the vocabulary; truncates the IP or drops it (`ACCESS_LOG_IP`). */
  record(ctx: DataHandle, entry: AccessLogEntry): Promise<AccessLogRecord>
  /** `scope` is a condition the query cannot relax, `_logic` included. */
  findQuery(ctx: DataHandle, query: VQuery, scope?: SessionScope): Promise<VFindResult<AccessLogRecord>>
  countQuery(ctx: DataHandle, query: VQuery, scope?: SessionScope): Promise<number>
  purgeBefore(ctx: DataHandle, before: Date | string, scope?: SessionScope): Promise<number>
  /** Rows past the retention of their own scope (90 and 180 days by default), in one statement. */
  purgeExpired(ctx: DataHandle, now?: Date): Promise<number>
}
```

The core asks `isImplemented()` before writing, and a failed write is logged and never fails the
request it describes. Without tenants both planes write into one container, which is why `scope` is
a parameter of every read rather than a filter the caller may forget. **Without this manager** the
accesses reach the process log only, and `/access-log` answers 404.

## 18. `GovernanceLogManagement` (new in v5)

What the operators did to the platform, and what was done to a container's integration tokens
(docs/SCHEMA_V5.md §2.10, docs/API_V5.md §5.1). One log in every container: the handle says which.

```typescript
type GovernanceScope = 'platform' | 'container'

interface GovernanceLogManagement {
  isImplemented(): boolean
  /** Refuses an action or an outcome outside the vocabulary; truncates the IP like the access log. */
  record(ctx: DataHandle, entry: GovernanceLogEntry): Promise<GovernanceLogRecord>
  /** Runs `change` in one transaction of the container; the events written through `tx` commit with it. */
  within<H extends DataHandle, T>(ctx: H, change: (tx: H) => Promise<T>): Promise<T>
  /** With `scope`, only the actions of that kind, a condition the query cannot relax. */
  findQuery(ctx: DataHandle, query: VQuery, scope?: GovernanceScope): Promise<VFindResult<GovernanceLogRecord>>
  countQuery(ctx: DataHandle, query: VQuery, scope?: GovernanceScope): Promise<number>
}
```

The opposite of the access log: a write that fails is not logged and forgotten, it fails the change.
The core runs every change of the registry and every act on a token through `within`, and records
the event with the same `tx`; every call inside goes through `tx`, because on PGlite a call on the
outer handle waits for the transaction that waits for it. An export or a destruction records its
intent with `record` before it starts and its outcome after.

Each action has a scope. A `platform` one (`tenant.*`, `impersonation.*`, `system_user.*`,
`identity_provider.*`, `account_creation.*`) is written on a handle of the control plane only, and
on a tenant's handle `record` refuses it with `GOVERNANCE_ACTION_MISPLACED`. A `container` one
(`token.*`) is written in the container the token lives in. Without tenants both sit in one log,
which is why the tenant route reads with `scope: 'container'`. `record` refuses an unknown action
with `GOVERNANCE_ACTION_UNKNOWN`, and a malformed entry or an unknown scope with
`GOVERNANCE_LOG_ENTRY_INVALID`.

The author comes from the request: `actorKind` is `system_user`, `user` or `token`, and `actorId`
the id in that table. A token's id names its row in the container the hook found it in, so the
core writes a token's act in that container's log alone, and refuses any other handle with
`GOVERNANCE_ACTOR_MISPLACED` before the manager is called.

The table refuses `UPDATE`, `DELETE` and `TRUNCATE` by itself, for every role (docs/SCHEMA_V5.md
§2.10): a custom manager on Postgres inherits the rule from the migrations and cannot write around
it. **Without this manager** a build with tenants refuses every governed route with 503
`GOVERNANCE_LOG_NOT_AVAILABLE`, every build refuses the token writes the same way, and
`/system/governance-log` and `/governance-log` answer 404.

## 19. `NoticeManagement` (new in v5)

Which of the administrators' notices each reader has seen (docs/SCHEMA_V5.md §2.11, docs/API_V5.md
§5.2). The notices come from the packages registered as `noticeSources`, never from this manager:
it keeps only the marks, in the reader's container.

```typescript
interface NoticeReader {
  id: string                    // a user.id or a system_user.id
  scope: 'tenant' | 'system'    // which of the two tables the id comes from
}

interface NoticeManagement {
  isImplemented(): boolean
  /** The ones among `notices` the reader has marked seen. */
  seenOf(ctx: DataHandle, reader: NoticeReader, notices: readonly string[]): Promise<string[]>
  /** Marks them seen; one already marked keeps its first mark. */
  markSeen(ctx: DataHandle, reader: NoticeReader, notices: readonly string[]): Promise<void>
  /** Deletes the reader's marks of `sources` whose notice is not in `current`; answers how many. */
  forgetCleared(ctx: DataHandle, reader: NoticeReader, sources: readonly string[], current: readonly string[]): Promise<number>
}
```

A notice is named `<source>:<id>`. The core calls `forgetCleared` on every read with the sources
that answered and the notices they serve now, then `seenOf` on those notices; `markSeen` gets only
ids their source serves at that moment. A custom manager matches a source by the `<source>:` prefix
as a literal, never as a `LIKE` pattern: `_` is a legal character of a source name and a wildcard
of `LIKE`. It keeps the two scopes apart, so an id of one table never reads the marks of the other.
**Without this manager** `/notices` and `/system/notices` answer 404: a notice that pops up at
every login is noise, not a notice.

---

## 20. `ImpersonationManagement` (new in v5)

The record of an operator acting as a user of a tenant (docs/AUTHORIZATION_V5.md §6), on the control
plane.

```ts
export interface ImpersonationManagement {
  isImplemented(): boolean
  /** Written before any token is issued. */
  openImpersonation(ctx: ControlHandle, data: Omit<Impersonation, 'id' | 'createdAt' | 'revokedAt'>): Promise<Impersonation>
  /** Null for a record that is missing, revoked or past `expiresAt`. */
  getImpersonation(ctx: ControlHandle, id: string): Promise<Impersonation | null>
  /** Whether this call revoked it; false, and no error, for one already revoked. */
  revokeImpersonation(ctx: ControlHandle, id: string): Promise<boolean>
  findQuery(ctx: ControlHandle, data: VQuery): Promise<VFindResult<Impersonation>>
}
```

The core asks `getImpersonation` at every request that carries an impersonation token and refuses the
request on null: it does not look at `revokedAt` nor at `expiresAt`, so a manager that answers a record
past its end keeps the session open, and one that answers from a cache keeps it open after the
revocation.

---

## 21. `DestructionManagement` (new in v5)

The request that has to exist before a tenant's data is dropped (docs/API_V5.md §6.2), on the
control plane. The token and the emailed code are stored as hashes only.

```ts
export interface DestructionManagement {
  isImplemented(): boolean
  openRequest(ctx: ControlHandle, data: {
    tenantId: string
    systemUserId: string
    token: string
    code?: string                      // the emailed factor of an operator without TOTP
    preview: Record<string, unknown>
    expiresAt: Date | string
  }): Promise<DestructionRequest>
  /** Null for an unknown, an expired and a spent request alike. */
  findLiveRequest(ctx: ControlHandle, tenantId: string, token: string): Promise<DestructionRequest | null>
  /** Spends an attempt before the factor is checked; `ok` is false when none was left. */
  spendAttempt(ctx: ControlHandle, id: string, input: { token: string; maxAttempts: number }): Promise<{ ok: boolean; remaining: number }>
  /** Checks the emailed code, and spends an attempt before the comparison. */
  checkCode(ctx: ControlHandle, id: string, input: { token: string; code: string; maxAttempts: number }): Promise<{ ok: boolean; remaining: number }>
  /** Spends the request and records the export; null when another call spent it first. */
  consumeRequest(ctx: ControlHandle, id: string, exportRef: string | null): Promise<DestructionRequest | null>
}
```

`spendAttempt`, `checkCode` and `consumeRequest` each write in one conditional statement: two calls at
the same time share neither an attempt nor a request. The container is dropped only after
`consumeRequest` has answered a row.
