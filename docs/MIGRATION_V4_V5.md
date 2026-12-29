# Migrating from v4 to v5

> **Status: complete for the v5 surface.** Everything below is true of the code on the `v5`
> branch.
>
> Twenty-nine sections, in the order a port meets them: the data layer and the configuration
> first, because nothing else compiles until they are right; then what changed inside a
> request; then the routes, the answers and the two core defaults. If you are porting a
> project, read §1 to §4 before touching anything, and keep §18 open while you test the
> login: the status code changed.
>
> The last three sections (§21 to §23) were written **by** a port rather than for one:
> `volcanic-backend-sample` was carried to v5 and every place the guide fell short became a
> row here.
>
> §24 keeps the browser session out of the page, and it is the break an upgrade meets first,
> because an instance without `COOKIE_SECRET` no longer starts. §27 makes the refresh token a
> session instead of a JWT, so everybody logs in once after the upgrade. §28 closes the
> self-registration by default, and §29 replaces the login routes with a flow: every client that
> logs anybody in changes.

v5 is breaking on purpose. There is no compatibility branch, no deprecated alias and no
automatic translation of a v4 configuration: the compatibility with v4 is a document, and this
is the document. Where the framework can tell that a
v4 spelling was used, it **refuses to start** and names the replacement, because the failure
mode of translating silently is not an error, it is an answer from the wrong container.

---

## 1. The data layer

| | v4 | v5 |
|---|---|---|
| Subpath | `@volcanicminds/backend/typeorm` | `@volcanicminds/backend/db` |
| ORM | TypeORM 0.3.x | an implementation detail, not part of the API |
| Engines | Postgres, PGlite, Mongo (declared) | Postgres, on a server or PGlite inside the process |
| Encryption | `encrypt` / `decrypt`, synchronous; `decrypt` also reads the two formats older than `v2:`, and gives back a value in clear as it is | the same functions, `async`; `decrypt` reads `v2:` only and refuses anything else |

The subpath carries no engine name any more: in v4 the ORM was part of the public API, so
changing it was a breaking change for every consumer. PGlite stays for development and unit
tests, never for isolation tests: it has no pool, so it cannot show a tenant's `search_path`
surviving on a pooled connection.

**The framework's `user` has no name any more.** v4 projects added `firstName` and `lastName` by
subclassing the `User` entity; v5 forbids redefining a framework table (docs/SCHEMA_V5.md §6),
so names live in a table of the project's own, keyed by `user.id` (the sample's `user_profile`
is the pattern). Every creation of a user fills that table through `start({ onUserCreated })`,
in the transaction that creates it, with the fields added to `authRegisterBodySchema` or
`userBodySchema` (llms.txt §2.3).
The two fields are not in `userBodySchema`, `currentUserBodySchema` or the
self-edit whitelist of `PUT /users/me`, and the console titles a user by `email`. A client that
still sends them sees them stripped, because Fastify removes properties a schema does not declare.

## 2. Configuration

```js
// v4
options: { multi_tenant: { enabled: true, resolver: 'header', header_key: 'x-tenant-id' } }

// v5 (docs/CONFIGURATION_V5.md §1)
options: {
  control: { engine: 'postgres', schema: 'public', pool: { max: 10 } },
  tenants: { strategy: 'schema', engine: 'postgres', resolver: 'header', headerKey: 'x-tenant-id' }
}
```

There is no `enabled` flag: **declaring the `tenants` block is what enables tenancy**, so the
flag and the strategy can no longer contradict each other. A deployment without tenants omits
the block entirely. The merge is deep, so declaring one key inside a block no longer erases
its siblings.

**Every pool has limits that v4 did not have**: 5 seconds to get a connection, 60 for a statement, 60
for a transaction left open. Past them a request answers 503 `DATABASE_UNAVAILABLE` with
`Retry-After`. A report that needs longer runs in `provider.maintain`, or the deployment raises
`DB_STATEMENT_TIMEOUT_MS` (docs/CONFIGURATION_V5.md §4).

## 3. The context of a request

| v4 | v5 |
|---|---|
| `req.db`, `req.runner` | `req.control`, `req.tenant`, `req.tenantInfo` |
| `global.connection`, `global.entity`, `global.repository` | removed, including the ambient declarations |
| `manager.method(args)` | `manager.method(ctx, args)`, context first |

`ControlHandle` and `TenantHandle` are two different types, so passing a tenant handle where
the control plane is required does not compile. A call with no context does not fall back to
a global connection: it throws `NO_DATA_CONTEXT`. That fallback was how a request that lost
its context read whatever the pool happened to hold.

A tenant's handle taken outside a request has a holder: `withTenant` in application code,
`provider.withContainer` or a scope given to `provider.tenant` below it, and `closeContainer` in a
`finally` after `tenantManager.openContainer`. Under the `container` strategy no more than
`tenants.containers.maxOpen` are open at once, and a request that finds them all in use waits, then
answers 503 `TENANT_CONTAINERS_BUSY` (llms.txt §2.11).

## 4. Route declarations

```js
// v4
config: { tenantContext: false }

// v5 (docs/AUTHORIZATION_V5.md §2)
config: { scope: 'control' }
```

`tenantContext` is **refused at boot**, not translated: the router collects it with the other
integrity errors and the process fails to start, naming the `scope` to write. The default is
unchanged and still the safe one, a route without `scope` runs inside the tenant.

## 5. Tenant resolution

| v4 | v5 |
|---|---|
| the header decided, always | **the token decides whenever there is one** |
| `resolver` typed and documented, never read | `header` and `subdomain`, both implemented |
| `query` resolver typed | removed |
| token / header disagreement | 403 `TENANT_MISMATCH` |

The tenant comes from the token's `tid` claim. The header or the subdomain resolves the
tenant only for requests that carry no token, which is login and public routes, and only one
of the two is consulted: the configured one. A tenant identifier in a query string ends up in
access logs, `Referer` headers and browser history, so it is gone.

New answers a v4 client did not get: 400 `TENANT_REQUIRED` when nothing names a tenant, 404
when the named tenant is unknown **or suspended** (the same answer, so the registry cannot be
probed from outside), 403 `SCOPE_MISMATCH` for a control token used inside a tenant.

## 6. Magic Query

The syntax changed, and the full v4 → v5 correspondence table is in
`docs/MAGIC_QUERY_V5.md` §9. The headline: `:raw` is **removed** (behind an environment
variable it was SQL injection), ranges are written with `..`, wildcards are escaped, and an
operator an engine cannot honour answers 400 instead of degrading in silence.

## 7. Scheduled jobs

```js
// v4: no arguments, and whatever it read came from the global connection
export async function job() { ... }

// v5
export const schedule = { active: true, scope: 'every-tenant', concurrency: 4, cron: { expression: '0 3 * * *' } }
export async function job(ctx, run) { ... }
```

A job declares its plane (`control` by default, `tenant` with a slug, or `every-tenant`) and
receives the matching handle. A job that names a plane the deployment does not have is
refused at load rather than at its first tick. `every-tenant` is bounded in concurrency,
stops when the server closes, and reports the tenants that failed without skipping the rest.

## 8. Change tracking

| v4 | v5 |
|---|---|
| in multi-tenant the trail was **silently empty** | the change is written inside the tenant's container |
| a failed write became a log line, the response stayed 200 | the request fails with 500 `TRACKING_FAILED`, unless the route declares `tracking: { strict: false }` |
| `changeEntity` chose the table to write into | one `change_log` table per container; the option is gone |
| the previous state came from `global.entity` | read automatically for framework tables, otherwise supplied by the consumer through `req.trackingData` |

An entry of `contents` without an `old` key means the previous value was not captured. It is
not the same statement as `old: null`, and reading it as such would overstate what the trail
knows.

## 9. Response cache

| v4 | v5 |
|---|---|
| key `keyGroup :: tenant\|subject\|roles :: METHOD url` | `keyGroup :: container :: subject\|roles :: METHOD url`, with `control` / `tenant:<id>` spelled out |
| a declarative `invalidates` swept every tenant | it sweeps the container the request ran in |
| default `ttl` 3600s | 3600s without tenants, **60s** when a `tenants` block is declared |

The store is still per process and an invalidation still does not reach the other instances.
That is now a written decision rather than an undocumented behaviour, and the lower default
TTL is what bounds it: see `docs/CACHE.md` §6.

## 10. Platform identities

New in v5, and it is the reason `/system/*` exists at all. In v4 the "super admin" was a row
in the `user` table of the `public` schema, and the only thing separating it from a tenant's
admin was which schema the connection happened to resolve, which meant
every administrative operation was one defect away from a privilege escalation.

| | v4 | v5 |
|---|---|---|
| Where a platform admin lives | `user` in `public` | `system_user`, control plane only |
| Its roles | `admin`, the same code a tenant admin holds | `system:*`, a separate catalogue in `config/systemRoles.ts` |
| Its token | indistinguishable from a tenant token | `scp: 'control'` and **no** `tid` |
| Its routes | none | `/system/auth/*`, `/system/users/*` |
| Registry routes `/tenants/*` | `roles: [roles.admin]` | control capabilities (`tenants:read`, `tenants`, …) |

Both directions are refused at runtime: a control token inside a tenant answers 403
`SCOPE_MISMATCH` (during tenant resolution), and a tenant token on a platform route answers
403 `SCOPE_MISMATCH` (during authentication). A route that mixes the two catalogues does not
start: the router collects it with the other integrity errors and the boot fails.

**Only where the split is real.** A deployment with no `tenants` block has one container and
one identity space, so its control-scope routes keep authenticating the application's own
users and `/system/*` is not mounted. Demanding a platform identity there would demand a
system user the deployment never creates.

`ADMIN_EMAIL` still bootstraps the first identity, and on a deployment with tenants that
identity is now a **system user** carrying `system:admin`, not an application admin.

## 11. Impersonation

| v4 | v5 |
|---|---|
| a claim in a token, and nothing else | a row in the control plane, written **before** the token exists |
| no reason recorded | `reason` is required, and refused with 400 when missing |
| 24 hours | 30 minutes by default, four hours maximum whatever the configuration says |
| no way to stop a session | `POST /tenants/impersonate/end`, and the next request is refused |
| guarded by `req.user?.tenantId === 'system'`, a field the entity did not have | a control token plus the `tenants:impersonate` capability |

The issued token is a **tenant** token carrying `imp`: inside the container the session is an
ordinary user with that user's roles. Every request checks the record, not the signature, so
revoking takes effect immediately rather than when the JWT expires. Tracked writes record the
session in `change.impersonation_id`.

In cookie mode, the default (§24), the token is not in the body: it is written into the tenant
cookie, while the operator's own session stays in the control cookie, so opening an
impersonation never costs the session that can end it. Ending it clears the tenant cookie when
that cookie holds the session being ended.

## 12. The sovereign founder

| v4 | v5 |
|---|---|
| `isFounderEmail(email)`, compared against `process.env.ADMIN_EMAIL` on every check | `isFounder(user)`, the `is_founder` column of the row |
| the same address was sovereign inside **every** tenant | each container has its own founder, or none |
| changing `ADMIN_EMAIL` moved the sovereignty | it does not: a container that has a founder keeps it |
| `ADMIN_EMAIL` read at request time | read at boot only, to seed the first identity |

A container that predates the column has no founder, and the next boot with `ADMIN_EMAIL` set
gives it one. Moving sovereignty is now a deliberate write, not a redeploy.

## 13. Migrations

| v4 | v5 |
|---|---|
| `DB_SYNCHRONIZE_SCHEMA_AT_STARTUP` | gone: incompatible with a versioned schema |
| `POST /tool/synchronize-schemas` | gone, with the whole `/tool` group |
| the schema was whatever the entities said at boot | committed SQL, generated by `drizzle-kit`, applied in order |
| no version anywhere | a `migration` table **inside each container** |

Forward only: there is no `down`. Reversibility comes from shipping additive migrations first
and the destructive half in a later release (expand/contract, see `llms.txt` §2.6), so a rollback
is a code deploy and never a data restore.

**New refusals.** The instance does not start when the control plane is behind the code, and a
tenant container that is behind answers 503 `SCHEMA_BEHIND` for that tenant alone. Both are on
by default (`tenants.migrations.refuseStartIfControlBehind`, `tenants.migrations.checkOnResolve`).
A file of the project that begins or ends a transaction of its own, and one that is an applied
migration under another name, are refused before anything runs (llms.txt §2.6).
A v4 deployment that relied on the schema being synchronised at boot has to run
`npx volcanic migrate --control` as a deploy step instead.

## 14. Provisioning a tenant

```js
// v4
POST /tenants { name, slug, dbSchema }

// v5 (docs/API_V5.md §6.1)
POST /tenants { name, slug, strategy?, engine?, locator?, config?, admin: { email, password, adminConfirmed? } }
```

- `dbSchema` is now `locator`, and it is **optional**: absent, it is derived from the slug.
  A value that changes under sanitisation is refused with 400 rather than accepted under a
  different name.
- `admin` is part of the request, and `adminConfirmed` defaults to **true** on this route. In
  v4 the seeded administrator was created unconfirmed, login refused unconfirmed users, and no
  API could confirm one: a tenant that could not be used. `POST /auth/register`
  still creates unconfirmed users, because self-registration is a different path.
- The container is created, **migrated**, and the version recorded on the registry row. If any
  step fails the container is dropped and **no registry row is written**: v4 wrote the row
  first, so a failed provisioning left a tenant pointing at a container that does not work.

## 15. Two things that were shaped like the ORM

| v4 | v5 |
|---|---|
| `req.user.getId()`, `req.token.getId()` | `req.user.id`, `req.token.id` |
| `scope` read only inside `config` | read on the route, in `config`, or on the file config |

`getId()` was an ORM entity method that had leaked into the public surface. v5 hands back
plain rows: the ORM is not part of the API, and a data row that answers method calls is the
ORM pretending otherwise.

`public` is plane-neutral. It is not a tenant identity, it is the absence of one, so a
control-scope route uses the same `public` code for "answer before anyone is authenticated".
A control route that declares nothing is superuser-only: being public is opted into, never
inherited.

## 16. Destroying a tenant

In v4 `DELETE /tenants/:id` was a soft delete of the registry row and the data stayed where it
was. In v5 that route still only removes the row, and **says so in its response**;
destroying the data is a separate, two-phase operation:

| | |
|---|---|
| `POST /tenants/:id/destruction-request` | reports what would be lost, returns a one-time token shown once, good for ten minutes |
| `DELETE /tenants/:id/data` | body: `token`, `slug` typed again, `otp`. Exports first, records the event, then drops |

The operator needs `tenants:destroy` (not part of `tenants`) and must be enrolled in MFA. The
data remains in any backup taken before the destruction, and the response says so.

## 17. Routes that no longer exist

| Route | Why |
|---|---|
| `POST /tool/synchronize-schemas`, `DB_SYNCHRONIZE_SCHEMA_AT_STARTUP` | schemas are versioned migrations now |
| `POST /tenants/impersonate` | it left no record and its privilege check was dead code; it returns with a persisted, revocable record |
| `switchContext` on the tenant manager | choosing a container is not a session change any more |

## 18. Authentication answers

| Situation | v4 | v5 |
|---|---|---|
| unknown address at login | 403 `Wrong credentials` | **401** `AUTH_INVALID_CREDENTIALS` |
| wrong password | 403 `Wrong credentials` | **401** `AUTH_INVALID_CREDENTIALS` |
| unconfirmed account | 403 `User email unconfirmed` | **401** `AUTH_INVALID_CREDENTIALS` |
| blocked account | 403 `User blocked` | **401** `AUTH_INVALID_CREDENTIALS` |
| blocked account on `change-password`, `confirm-email`, `reset-password` | 403 `User blocked` | 403 `Wrong credentials`, the answer of a wrong secret |
| expired password | 403 `PASSWORD_TO_BE_CHANGED` | unchanged: 403 `PASSWORD_TO_BE_CHANGED` |
| `POST /auth/register` on an address already registered | 400 `Email already registered` | **200**, the body of a successful registration, and nothing created |

Four distinct messages are a directory: fed a list of addresses they say which ones have an
account here, and for those that do, whether the account is merely unconfirmed or has been
shut off. The client now gets one code; the real cause is written to the log with a distinct
internal code (`AUTH_UNKNOWN_EMAIL`, `AUTH_BAD_PASSWORD`, `AUTH_UNCONFIRMED`, `AUTH_BLOCKED`),
where the operator answering the support call can read it and the internet cannot.

The expired password stays distinct because it is reached **after** the password verified: it
tells the caller nothing they had not already proved they knew. It is also now checked after
the blocked flag rather than before it, so a blocked account never receives it.

**What a client has to change.** Any code branching on the four v4 message strings, and any
HTTP layer that treats 401 as "the session expired, redirect to the login screen": on the
login route itself that reading turns a wrong password into a redirect loop. Branch on
`code`, which is what it is there for. Registration no longer reports a duplicate address, so
a form that showed «that email is taken» has nothing to show; the account confirmation email
is the channel that tells the real owner, and the one that does not answer to a stranger.

## 19. `req.data()` merges

| v4 | v5 |
|---|---|
| the query string **or** the body, never both | both, merged, with the **body winning** on a shared key |
| one non-null query value dropped the whole body | nothing is dropped |
| — | `req.queryData()` and `req.bodyData()` read one source alone |

In v4 a single unrelated query parameter — a `utm_source` added by a mail client, a
cache-buster — made the body vanish, so `POST /auth/login?utm=x` with the credentials in the
body answered «Email not valid». The precedence is now declared: the body is the payload of
the request, the query string is addressing, and when a caller sends both the one they meant
is the body. A `null` in the body survives the merge, because there it is a value ("clear this
field") and not an absence; an `undefined` never overrides.

**What a client has to change.** Nothing, unless it relied on the query string shadowing the
body, which no documented call did. A handler that must not be steerable from the URL now says
so with `req.bodyData()`.

## 20. Two defaults of the core

| | v4 | v5 |
|---|---|---|
| CORS | `origin: '*'` with `credentials: true`, compiled in | allowlist from `CORS_ORIGINS`; `credentials` only against a real allowlist; the wildcard pair **refuses to boot in production**, and so does a wildcard that arrived by omission |
| error bodies | the `onError` hook echoed the exception on a 500 whatever `HIDE_ERROR_DETAILS` said | one error handler builds them all; with `HIDE_ERROR_DETAILS` a 5xx says `INTERNAL_ERROR` and nothing else. An `onError` hook of the project runs, and cannot answer |
| `sensitiveFields` of a query | replaced the default list | adds to the default list and to what the table declares with `sensitive()` |
| cron `timezone` | read from a misspelt property, so it was always ignored | honoured |
| cron syntax | croner 8: `0/10` stepped from 0, `?` took the value of the moment the job started | croner 10: a step needs a wildcard or a range (`*/10`, `0-50/10`), `0/10` is refused; `?` is a wildcard like `*`; an optional seventh field is the year |

The v4 CORS pair was not a lax setting, it was a broken one: browsers refuse to honour
credentials against a wildcard, so cookie mode never worked cross-origin, and in bearer mode
the wildcard left the API callable from any page the user happened to visit. **Set
`CORS_ORIGINS`** to the comma-separated list of origins allowed to call the API before
deploying; a deployment that really wants a public API writes `CORS_ORIGINS=*` and gets no
credentials with it.

The cron fix moves jobs that declared a timezone: they ran on the host's zone, which on a UTC
container is an hour or two away from `Europe/Rome` and drifts twice a year. Check any cron
expression whose hour matters.

The expression and the timezone are read when the job loads: one croner 10 refuses keeps that job
off the scheduler, with `* Job <name>: schedule.cron is not readable: ...` in the error log, and the
server starts without it. Rewrite `0/10` as `*/10`, and replace a `?` that meant "now" with the
value it stood for.

## 21. Bootstrapping, in an order that matters

```ts
// v4
import { start as startServer } from '@volcanicminds/backend'
import { start as startDatabase, userManager } from '@volcanicminds/backend/typeorm'
await startDatabase(myDbConfig)
await startServer({ userManager })

// v5
import { preload, start as startServer } from '@volcanicminds/backend'
import { start as startDataLayer } from '@volcanicminds/backend/db'

await preload()                                   // reads config/general.ts into global.config
const layer = await startDataLayer()              // reads the control/tenants blocks from it
await layer.migrations.apply({ locator: 'public' })
await startServer(layer)                          // the managers become the server's decorators
```

**`preload()` is not optional, and forgetting it does not raise.** It is what loads
`config/general.ts`, and the data layer reads the `control` and `tenants` blocks from there.
Called out of order, `startDataLayer()` finds no configuration and falls back to its own
defaults — a different database, reached without an error. `startServer()` calls `preload()`
too, but by then the data layer has already opened its pool against the wrong host.

The managers are no longer module-level singletons imported from a subpath: they are values
`startDataLayer()` returns and the caller hands to the server. That is what makes a different
implementation a parameter rather than a patch.

## 22. Your own tables, in the right container

A consuming project declares its tables in its own schema files and never redefines a
framework one (`docs/SCHEMA_V5.md` §6). Three things it needs, and where they are:

| | |
|---|---|
| The handle types | `ControlHandle`, `TenantHandle`, `DataHandle` from `@volcanicminds/backend`. Typing that seam `any` makes the control plane and a container interchangeable, which is what the two brands exist to prevent |
| The inside of a handle | `access(handle)` from `@volcanicminds/backend/db`: `db`, `locator`, `execute`, `transaction`. Reaching into `lib/` instead couples the project to an internal path |
| A restriction the URL cannot relax | `QueryOptions.extraWhere`, AND-ed after everything the caller asked for, `_logic` included. This is v4's fourth argument of `executeFindQuery` under a name |

**Build the table objects per locator.** Drizzle prints the schema name into the SQL, so a
table object *is* the choice of container: that is what makes tenancy work without touching
`search_path` on a pooled connection, and it is why a cache of those objects must be keyed by
`locator`. A cache that ignores it hands tenant B the object naming tenant A's schema: the
pooled `search_path` leak, rebuilt in application code.

**Extending the framework's `user` is the one thing not to do.** v4 subclassed the `User`
entity to add columns. In v5 those fields go in a table of the project's own, keyed by
`user.id`: a framework table redefined by a consumer collides with every future framework
migration, and the collision surfaces at upgrade time on a deployment already in production.

## 23. Developing against a local checkout

`drizzle-orm`, `pg` and `bcrypt` are **peer** dependencies: one instance, shared. Installed
from the registry that is what happens, because the package brings no `node_modules` of its
own.

A `file:` dependency is a symlink to a working checkout that *does* have one, and Node
resolves through the realpath: the framework finds its copy, the project finds its own, and a
table object built by one is a foreign object to the other. The symptom is a type error naming
two identical-looking paths, or a runtime that disagrees silently. Collapse the duplicates onto
the checkout's copies — `volcanic-backend-sample/scripts/link-peers.mjs` does it on
`postinstall` and is a development convenience production never sees.

## 24. The session in a cookie, by default

| | v4 | v5 |
|---|---|---|
| `AUTH_MODE` unset | `BEARER` | **`COOKIE`** |
| `AUTH_MODE=cookie`, `AUTH_MODE=Cookie`, a typo | read as `BEARER`, in silence | the case is ignored; anything that is not `COOKIE` or `BEARER` **refuses the boot** |
| cookie mode and the `Authorization` header | the header was not read at all | read, for **integration tokens only**; a session token there is `401 CREDENTIAL_CHANNEL` |
| cookie mode and renewal | none: login answered `refreshToken: null` and the session ended with the cookie | a refresh cookie limited to the renewal route; `POST /auth/refresh-token` with an empty body |
| cookie lifetime | `maxAge: 86400` written by hand, next to a 15-day JWT | both session cookies live as long as the session row, the earlier of its two deadlines; the access token inside keeps its own `exp` |
| `JWT_EXPIRES_IN` default | `15d` | **`1h`** |
| platform session in cookie mode | written into `auth_token`, the tenant cookie, with the refresh token in the body | its own pair, `control_token` and `control_refresh_token` |
| MFA in cookie mode | `tempToken` in the body, verification read the header by hand: MFA users could not log in | the pre-auth token in the cookie, `tempToken: null` |
| impersonation in cookie mode | the token in the body | the tenant cookie, `token: null`; ending it clears that cookie |
| refresh token claims | the same as the access token's | none: the refresh token stopped being a JWT, see §27 |

**Why.** A token in `localStorage` is readable by every script of the page, so an XSS takes the session
with it; an httpOnly cookie is not readable at all. v4 had the cookie mode but made it exclusive, so
switching it on broke every integration, and it had no renewal, so a short token meant a short
session. v5 gives each channel one kind of credential: the cookie carries the browser's session, the
header carries the integration tokens, which are issued to programs.

**What a deployment has to do.**

- Set `COOKIE_SECRET` (32 characters at least, as the other secrets). Without it, and without
  `AUTH_MODE`, the instance **refuses to start**: that is the first thing an upgrade meets.
- Or set `AUTH_MODE=BEARER` explicitly, which keeps the v4 behaviour of the header and the body. That
  is the choice for mobile apps and any client that cannot hold a cookie; a deployment that serves such
  a client and a browser picks bearer, or gives the client a cookie jar.
- A project whose `config/plugins.ts` disables the `cookie` plugin is refused at boot in cookie mode.
- The admin and the API on the same site (`SameSite=Strict`): the same registrable domain, and
  `CORS_ORIGINS` listing the admin's origin so that credentials are granted. Cross-site deployments are
  not supported by the cookie mode.
- Behind a proxy that publishes the API under a path and strips it (`/api/*` → `/*`), set
  `COOKIE_PATH_PREFIX=/api`: the refresh cookie is limited to the renewal route **as the browser sees
  it**, and without the prefix the browser never sends it back.

**What a client has to change.**

- A browser client in cookie mode sends `credentials: 'include'` and stores nothing: `token`,
  `refreshToken` and `tempToken` come back `null`. On a `401` it calls the renewal once and repeats the
  request; `401 REFRESH_REQUIRED` from the renewal means the session is over.
- A bearer client renews with `{ refreshToken }` alone, and stores the new one that comes back: the body
  of the request changed again in §27. With `JWT_EXPIRES_IN` at `1h` instead of `15d`, a client that never
  renewed now meets a `401` within the hour: renewing is no longer optional, and a deployment that wants
  the old lifetime sets `JWT_EXPIRES_IN=15d` explicitly.
- **Refresh tokens issued by v4 no longer renew.** Users log in once after the upgrade, and §27 says why.
- An expired or forged refresh token is a refusal with a code, never a `500`.

**Behaviour of the renewal in cookie mode.** The refresh credential is the whole credential: the access
cookie is gone by the time it is needed, because it lives exactly as long as its token. The tenant is
checked against the credential's routing segment (`TENANT_MISMATCH` otherwise), and the subject and its
account state are loaded from the session row. Both deadlines of the session live in that row, so the
cookie is written with the earlier of the two and a browser never holds a credential the server would
already refuse. `/auth/invalidate-tokens` ends every session of the user in both modes.

## 25. One console per plane

| | v4 | v5 |
|---|---|---|
| `GET /admin/manifest` | outside the tenant context (`tenantContext: false`), for the roles holding `manifest` | **tenant scope**, the tenant routes only when tenants are declared |
| the platform console's manifest | the same route | `GET /system/manifest`, control scope, only with tenants |
| who a platform session is | no route | `GET /system/auth/me` |
| `manifest.auth` | `mode`, `endpoints` of the tenant plane | also `plane`; the endpoints of that plane |
| `manifest.tenancy` | `switchable: true`, `listEndpoint: '/tenants'` with tenants | `switchable: false`, no `listEndpoint`; `header` only on the tenant plane |
| CORS preflight | `x-tenant-id` not in the default `allowedHeaders`: a browser on another origin could not send a login | the tenant header is added to `allowedHeaders` wherever the backend reads it |

**Why.** With tenants the two planes are distinct identity spaces, and one manifest for both handed a
customer's users the platform's route map and role codes while drawing screens they could never call.
The token binds the tenant from the login on, so a switcher under a session could only produce
`TENANT_MISMATCH`, and the list it read is a control route.

**What a deployment has to do.** Nothing, if it runs without tenants. With tenants: grant `manifest` in
`config/roles.ts` to the tenant roles that operate a customer's console, and in the control catalogue to
the operators of the platform console (`system:auditor` holds it; `system:operator` does not). A pinned
platform manifest comes from `MANIFEST_DUMP` with `MANIFEST_DUMP_PLANE=control`: in cookie mode the header
accepts integration tokens only, and the control plane has none. A project that writes its own `cors`
block in `config/plugins.ts` does not need to list the tenant header: it is added to the effective options.

**What a console has to change.** `@volcanicminds/admin` takes `plane="control"` for the platform console
and asks for the tenant on the login screen of a customer's console (or takes it from `tenant`). A custom
client reads the platform identity from `/system/auth/me`, sends the tenant header on the login and on
every call before the session exists, and stops expecting `tenancy.listEndpoint`.

## 26. The second factor, per plane and per tenant

| | v4 | v5 |
|---|---|---|
| `MFA_POLICY` | one value for the deployment, read only by `/auth/*` | the **floor**: the control plane and each tenant may tighten it, never loosen it |
| the platform's operators | no policy at all: `MANDATORY` did not oblige them | `SYSTEM_MFA_POLICY`, which defaults to `MFA_POLICY` |
| a single tenant | nothing of its own | `config.mfa_policy` in its registry row; a value weaker than the floor is refused with `MFA_POLICY_WEAKER`, an unknown one with `MFA_POLICY_INVALID` |
| values | `OPTIONAL`, `MANDATORY`, `ONE_WAY` | the same, plus `OFF`: no new enrolments, while whoever already has a factor keeps being asked for it |
| enrolment on the control plane | superuser only (`roles: []` on a control route) | every platform identity, for itself |
| an operator who lost the device | nothing: `POST /system/users/:id/mfa/reset` was in this documentation and the route did not exist | it exists, and belongs to whoever holds `system-users` |
| `securityPolicy.mfaPolicy` | the deployment value | the policy actually enforced for that caller, on both planes |
| a policy nothing can honour | accepted, and the first login found out: `MANDATORY` answered «enrol first» and the enrolment answered `500` | refused. The boot stops when `MANDATORY` meets a build with no MFA manager, a tenant that asks for it is refused with `MFA_NOT_AVAILABLE`, and an enrolment attempt answers `503` with the same code |

**Why.** A policy that only the tenant routes read is a policy that stops exactly where the damage
starts: an operator can destroy a customer's container, and `MANDATORY` did not ask them for a
second factor. And one value for everybody meant a customer who wanted more could not have it.

**What a deployment has to do.** Nothing to keep today's behaviour: unset, both new settings follow
`MFA_POLICY`. To tighten the platform alone, set `SYSTEM_MFA_POLICY=MANDATORY`, and give the
operators a way back by granting `system-users` to whoever answers the support call. A value that is
not one of the four now refuses the boot instead of being read as the default, and `MANDATORY` needs
a build that can actually issue a second factor: without an MFA manager the boot refuses, because
the alternative is an instance where the first login locks everybody out.

## 27. The refresh token is a session, not a JWT

| | v4 | v5 |
|---|---|---|
| what a refresh token is | a second JWT, signed with `JWT_REFRESH_SECRET` or, unset, with `JWT_SECRET` | an opaque credential, `vs1.<routing>.<sid>.<secret>`, whose SHA-256 is a row in the new `session` table |
| what renewing does to it | nothing: the same string worked until its own expiry | it is spent. Every renewal mints a new secret and increments the generation |
| presenting a spent one | indistinguishable from a legitimate renewal | inside a few seconds it is two tabs and is served; later it is `401 SESSION_REUSE_DETECTED` and the **whole session is revoked** |
| `logout` | cleared the browser's cookies | revokes the session row, then clears the cookies |
| `/auth/invalidate-tokens` | rotated `external_id`, and that was the only revocation | revokes every session of the user **first**, then rotates `external_id` |
| bearer renewal body | `{ token, refreshToken }` | `{ refreshToken }`, answered with a **new** `refreshToken` every time |
| where the lifetime is written | `JWT_REFRESH_EXPIRES_IN`, in the token | two columns of the row: inactivity and an absolute maximum (`SESSION_IDLE_TTL`, `SESSION_ABSOLUTE_TTL`) |
| `JWT_REFRESH_SECRET`, `JWT_REFRESH_EXPIRES_IN` | required and read | **ignored**, and the boot warns when either is set |
| renewal without a data layer | worked, and protected nothing | the routes answer `404` |
| the access token | `sub`, `tid` or `scp`, `roles` | the same, plus `sid`: an action is attributable to a session and not only to a subject |

**Why.** A JWT is verified, not consumed, so "this generation has already been spent" is a fact that
exists nowhere. Everything else followed from that: a stolen refresh token was invisible until it
expired, the logout was a belief rather than a state, and the only real revocation was rotating
`external_id`, a public identifier that is serialised in responses and that integrations store. The
rotation does not prevent the theft; it makes a stolen copy stop working as soon as the owner renews,
and it makes the theft an event somebody can count. The full reasoning is `docs/AUTHORIZATION_V5.md` §9.

**What a deployment has to do.**

- **Apply the new migrations**, `0001_sessions_control` and `0001_sessions_tenant`. The control
  plane takes both sets, every tenant container takes the tenant one
  (`npx volcanic migrate --control`, then `npx volcanic migrate --tenants --snapshot <ref>`). Without the table there is no
  registry, and without a registry there is no renewal at all.
- **Drop `JWT_REFRESH_SECRET` and `JWT_REFRESH_EXPIRES_IN`** from the environment, and set the
  lifetimes instead: `SESSION_IDLE_TTL` (30 days by default), `SESSION_ABSOLUTE_TTL` (180 days),
  `SESSION_GRACE_SECONDS` (10). The same three keys exist as the `sessions` block of
  `config/general.ts`, where the environment wins over the file.
- **Check that a data layer is injected**, which is the real switch. A deployment that runs the core
  alone now has no renewal instead of a renewal that protects nothing.
- Nothing to do to keep renewal off: `JWT_REFRESH=false` still means exactly that.

**What a client has to change.**

- **Every refresh token in circulation stops working**: v4 issued a JWT, and a JWT is not four
  segments of the new format. Everybody logs in once.
  There is no window in which both formats are accepted, because accepting the old one would mean
  accepting a credential nothing can revoke.
- A bearer client sends `{ refreshToken }` and **must store the `refreshToken` it gets back**. A client
  that keeps presenting the one from the login gets one grace window and then closes its own session
  with `SESSION_REUSE_DETECTED`, which is the mechanism working as designed, not a regression.
- A browser client in cookie mode changes nothing: the cookies are rewritten by the renewal as before.
- Tabs renewing at the same instant are fine, and that is what `SESSION_GRACE_SECONDS` is for: inside it
  every renewal answers the same credential, which each client stores. A client that renews from several
  processes with a clock further apart than the window needs a longer one, not a retry.

---

## 28. Registration is closed by default

v4 lets anybody call `POST /auth/register` on any tenant. v5
decides who may create an account per tenant, on two levels (docs/API_V5.md §2.5): the platform
decides the set of modes a tenant may choose from, the tenant's administrator picks one. The
deployment's own default is **`invite`**: accounts are created by an administrator, and
`POST /auth/register` answers 403 `REGISTRATION_CLOSED`.

**What a deployment has to do.**

- **Apply the new migrations**, `0003_account_creation_control` and `0003_account_creation_tenant`:
  the `setting` table, and `approved` / `approved_at` on `user`. Existing users
  come through approved, so nobody is locked out by the upgrade.
- **To keep the registration open**, say so: `ACCOUNT_CREATION_DEFAULT=open` in the environment, or
  `accountCreation: { allowed: [...], default: 'open' }` in `config/general.ts`, or at runtime
  `PUT /system/account-creation`, or let each tenant's administrator choose it with
  `PUT /settings/account-creation` where the platform allows it.
- **To review sign-ups before they log in**, use `approval`: the account is created with
  `approved: false`, the login refuses it with the uniform 401 until `POST /users/:id/approve`, and
  the access log records `account.pending` and `account.approved`.

**What a client has to change.** Read `accountCreation` from `GET /auth/flow/options` to decide
whether to show a registration form, and what to say after one: under `approval` the new account
waits. A console lists the waiting accounts with `GET /users?approved=false`.

---

## 29. The login is a flow

The login routes of v4 are gone, on both planes, together with the temporary
token between the password and the second factor. The login is a flow of stages, specified in
docs/AUTH_FLOW_V5.md, and a second factor, an email code or a provider login are stages of it.

| | v4 | v5 |
|---|---|---|
| the login | `POST /auth/login { email, password }` | `POST /auth/flow/start { method: 'password', email, password }` |
| the platform login | `POST /system/auth/login` | `POST /system/auth/flow/start`, same body |
| a second factor owed | 202 `{ mfaRequired, mfaSetupRequired, tempToken }`, a JWT with `role: 'pre-auth-mfa'` valid 5 minutes | 202 `{ flow, expiresAt, stage: { options } }`: an opaque flow credential, in the `auth_flow` cookie (cookie mode) or in the body (bearer mode) |
| verifying the code | `POST /auth/mfa/verify { token }` with `Authorization: Bearer <tempToken>` (the platform read it from the body) | `POST /auth/flow/step { method: 'totp', code }`, the credential never in `Authorization` |
| enrolment forced by `MANDATORY` | `/auth/mfa/setup` and `/auth/mfa/enable` with the temporary token; `enable` returned the session | inside the flow: `step { method: 'totp', action: 'enrol' }`, then `step { method: 'totp', code }` completes the login |
| `/auth/mfa/setup`, `/auth/mfa/enable` | reachable with the temporary token | need a complete, fresh session; `enable` takes `{ token }` alone, the secret staying on the server between the two, answers `defaultResponse` and **issues no session** |
| a failed platform login | 403 `Wrong credentials`, no code | **401** `AUTH_INVALID_CREDENTIALS`, as the tenant plane |
| a JWT with a `role` claim | the temporary token, confined by a list of eight routes | refused on every route with 401 |
| wrong TOTP codes | limited per IP only | five per flow, then `FLOW_ATTEMPTS_EXHAUSTED`; the account is never locked |
| the manifest's `auth.endpoints` | `login`, `mfaVerify` | `flowOptions`, `flowStart`, `flowStep`, `flowChallenge`, `flowCancel` |
| what a session records | nothing about how it was opened | `auth_methods` on the `session` row, e.g. `{password,totp}` |

**Why.** The two-step login was written twice, once per plane, with differences nobody chose, and
held together by a list of routes the temporary token could reach. That list already produced one
defect: the token opened the enrolment routes to someone who had only the password, and let them
replace the victim's factor (closed in commit `1b50994`, with 409
`MFA_ALREADY_ENABLED`). Every new method (an email code, a provider login) would have meant a third
copy and a longer list. The flow keeps its state in a table, counts attempts there, and has no token
for a hook to confine.

**What a deployment has to do.**

- **Apply the new migrations**, `0002_auth_flow_control` and `0002_auth_flow_tenant`: the
  tables `auth_flow`, `external_identity`, `access_log` and, in the control plane,
  `identity_provider`, plus `auth_methods` on `session`. Without the flow store a login that needs a
  second step cannot run, and the boot refuses a configuration that needs one.
- **Nothing else to keep the v4 behaviour**: the framework's default flows are a password and, for
  whoever has one, a TOTP code, on both planes.
- **To use more**, write `src/config/authFlows.ts` (docs/AUTH_FLOW_V5.md §2). A plane that lists
  `email-otp` needs a `challengeDeliveryManager` injected into `start()`, one that lists `oidc`
  needs `npm i openid-client@^6`; both are checked at boot.
- **Deploy with a short pause in mind**: a temporary token issued by the old version in the five
  minutes before the deploy is refused by the new one, and that person logs in again.

**What a client has to change.**

- Call `POST /auth/flow/start` with `method: 'password'` instead of the login route, and treat 202
  as "a stage is owed", reading `stage.options` rather than `mfaRequired` / `mfaSetupRequired`.
- Answer the stage with `POST /auth/flow/step`. In bearer mode store `flow` from each 202 and send it
  back as the `flow` field of the body; in cookie mode send nothing, the cookie does it, and the
  requests must carry credentials.
- Draw the login screen from `GET /auth/flow/options` (the methods and the provider keys) and the
  labels from the console's own translations: the backend sends codes and identifiers only.
- Branch on `code` for the refusals (docs/API_V5.md §2.6), including `FLOW_CODE_INVALID` with
  `remaining` and `FLOW_ATTEMPTS_EXHAUSTED`, which ends the flow and sends the person back to the
  first step.
- A platform console: the failed login is now 401. An HTTP layer that reads 401 as "session expired,
  go to the login" must not do so on the flow routes, or a wrong password becomes a redirect loop
  (the same trap as §18).
- A console that enrolled a forced factor through `/auth/mfa/enable` and expected a session from it
  does the enrolment inside the flow instead; `enable` is for a subject already logged in.
- Read the login routes from the manifest's `auth.endpoints`, not from constants.


---

## 30. Step-up: fresh authentication for sensitive routes

Opening an impersonation and enrolling or removing a second factor now need a session whose person
proved to be there in the last `STEP_UP_MAX_AGE` seconds (300 by default). docs/AUTH_FLOW_V5.md §8.5
has the mechanism.

**What a deployment has to do.**

- **Apply the new migrations**, `0004_step_up_control` and `0004_step_up_tenant`:
  `authenticated_at` on `session`, `purpose`, `session_sid` and `expected_subject_id` on `auth_flow`.
  Sessions opened before the upgrade have no `authenticated_at`, so their first call to a marked
  route asks for a step-up; a flow in progress comes through as a login.
- **A consumer's own sensitive routes** add `freshAuth: true` next to `roles` or
  `requireCapability`. The boot refuses it on a route that needs no authentication.

**What a client has to change.**

- On 403 `STEP_UP_REQUIRED`, ask the person to confirm: `POST /auth/flow/step-up` (the manifest's
  `auth.endpoints.flowStepUp`) with the same body as a login start, follow a 202 through `step`, then
  repeat the request with the new access token. The session and the refresh credential stay the same.
- On 403 `STEP_UP_NOT_AVAILABLE` (an impersonation, an integration token), no confirmation helps:
  say so, or send the person to a new login.
- A platform console meets both on `/system/users` too: creating an operator, changing one,
  unblocking one and resetting its second factor are marked routes. Only a superuser grants
  `system:admin` or acts on an operator who holds it; anyone else gets 403 `SUPERUSER_ONLY`. The
  last superuser who can sign in cannot be demoted, removed or blocked: 409 `LAST_SUPERUSER`.
- An HTTP layer that reads 401 as "session expired" is unaffected: both answers are 403.

---

## 31. The emailed second factor of a destruction

An operator without MFA can now destroy a tenant's data with a code sent by email, as
docs/API_V5.md §6.2 describes; before, only a TOTP was accepted.

**What a deployment has to do.**

- **Apply the new migration**, `0005_destruction_code_control`: `code_hash` and
  `code_attempts` on `destruction_request`.
- **A `challengeDeliveryManager`** receives messages with `purpose: 'destruction'` too, on the
  control plane with `tenantId` naming the tenant about to be destroyed. A delivery that switches on
  `purpose` handles the third value; one that words every code as a sign-in misleads the operator.
  Without a delivery, an operator without MFA gets 503 `DESTRUCTION_FACTOR_NOT_AVAILABLE` from
  phase 1.

**What a client has to change.**

- Phase 1 answers `factor`: `{ method: 'totp' }` or `{ method: 'email-otp', destination }`. Show the
  operator which code to type, and where the emailed one went.
- A wrong emailed code answers `DESTRUCTION_OTP_INVALID` with `remaining` in the body, as a login
  does. Word the attempts left from that field, not from the message.

## 32. A destroyed tenant stays destroyed

The destruction now marks the registry row `status: 'destroyed'` instead of archiving it. Before,
the row was archived like a soft delete, so a restore brought back an `active` tenant with no
container, and a second destruction answered 403 instead of `alreadyDestroyed`.

**What a deployment has to do.**

- **A custom `tenantManager`** implements `markTenantDestroyed(ctx, id)`, and its `updateTenant`,
  `suspendTenant`, `restoreTenant` and `softDeleteTenant` leave a `destroyed` row unchanged. No
  migration: `status` is a text column.

**What a client has to change.**

- `status` has a fourth value, `destroyed`. Update, suspend, restore, delete, export and a new
  destruction request on such a tenant answer 409 `TENANT_DESTROYED`.

## 33. Integration tokens: the bearer is shown once, and its expiry is written down

v4 kept the bearer of an integration token on its row and returned it from every read of
`/token`. In v5 the row keeps only the `externalId` the bearer resolves to: `POST /token` answers
with the row and its `token`, and no other route returns it, because none can.

v4 took an optional `expiresIn` (a duration) and, without it, signed the bearer with no expiry at
all. v5 takes `expiresAt` instead, required: a date, stored on the row and signed into the bearer
as `exp`, or `null` for a token that never expires.

**What a client has to change.**

- Save `token` from the answer of `POST /token`. `GET /token` and `GET /token/:id` no longer carry
  it; a lost bearer is replaced by a new token.
- Send `expiresAt` instead of `expiresIn`: an ISO date in the future, or `null`. Without it the
  answer is 400; a past date is 400 `TOKEN_EXPIRY_INVALID`.
- Block and unblock at `POST /token/:id/block` and `/token/:id/unblock`, as for users; v4 had
  `/token/block/:id` and `/token/unblock/:id`.
- Handle 403 `STEP_UP_REQUIRED` on `POST /token`, `PUT /token/:id`, `POST /token/:id/reissue` and
  `POST /token/:id/unblock`: the person confirms with `POST /auth/flow/step-up` and the call is
  sent again (docs/API_V5.md §2.6). Block and removal ask for nothing.
- Reissue every bearer signed by v4 (`POST /token/:id/reissue`). v5 signs `typ: 'integration'`
  into a token's bearer and looks a credential up among the tokens only when it carries that
  label; v4 tried the users first and the tokens after, so its bearers now answer 404
  `SUBJECT_NOT_FOUND` (docs/AUTHORIZATION_V5.md §5). The bearer travels in the `Authorization`
  header only: in a cookie it is 401 `CREDENTIAL_CHANNEL`.

Every act on a token is written in the governance log of the tenant it lives in, by its author,
and read at `GET /governance-log` with the `governance-log` capability (§36).

**What a custom `tokenManager` has to do.** The writes are called with the transaction handle of
the governance log (`createToken`, `updateTokenById`, `resetExternalId`, `blockTokenById`,
`unblockTokenById`, `removeTokenById`) and go through it, or the change and its row no longer
commit together. `isValidToken` is asked at every request and is the
only check on the row: it refuses a blocked token and a removed one (`deletedAt`), or blocking and
removing a token change nothing for its bearer. The expiry is the bearer's `exp`, checked by the core.

## 34. A removed, blocked or unregistered user stops at the next request

`DELETE /users/:id` is a soft delete: it stamps `deletedAt` and rotates nothing. The bundled
`isValidUser` refuses that row, so the user's next request answers 403 `USER_NOT_VALID` and the
next renewal closes the session with the reason `subject is no longer valid`. `DELETE
/system/users/:id` does the same on the control plane, where the core itself refuses the row at
every door, the emailed code and the identity provider included.

`POST /users/:id/block` and `POST /auth/unregister` block the account and rotate its `externalId`:
the access token the user already holds stops at the next request (404 `SUBJECT_NOT_FOUND`,
which in cookie mode also clears the session cookies) instead of at its expiry. The block and the unblock answer `{ ok: true }`.

**What a custom `userManager` has to do.** `isValidUser` is asked with the row at every request and
at every renewal: it refuses a removed user (`deletedAt`), or removing a user only stops the next
login and leaves the sessions already open renewing. `blockUserById` and `unblockUserById` answer a
boolean, not the row as in v4: the route answers `ok` with it and rotates the identifier only on
`true`. A custom `systemUserManager` returns `deletedAt` on its rows, or never returns a removed one.

**What a client has to do.**

- `POST /auth/unregister` takes no body: it needs a signed in person with a fresh proof (403
  `STEP_UP_REQUIRED` otherwise, §30) and acts on that account. The founder gets 403, the last admin who
  can sign in 409 `LAST_ADMIN`, as on the routes of `/users` that would leave nobody.
- `PUT /users/:id` ignores `blocked`, `blockedReason` and `blockedAt`: call `/block` and `/unblock`. It
  and `POST /users` take their values from the body alone, never from the query string, and answer 409
  `USERNAME_ALREADY_REGISTERED` for a taken username. A form that sends back the `version` it read is
  told of somebody else's change with 409 `VERSION_CONFLICT`.
- `POST /users/:id/password/reset`, `/users/:id/mfa/reset` and `/users/:id/identities` need a fresh
  proof (§30).
- `POST /auth/register` ignores every field about roles: the account holds `public`.
- `change-password` answers `{ ok, token }` and ends every session but the caller's, who stores the
  new access token in bearer mode (`docs/API_V5.md` §2.3).
- `reset-password`, `confirm-email` and `invalidate-tokens` answer `{ ok: true }`,
  without the user.
- A new password is refused over 72 bytes in UTF-8, and accepts spaces and letters of any alphabet
  (docs/API_V5.md §2.1).

A custom `userManager` or `systemUserManager` also implements `keepingLastHolder` and
`recordMfaCounter`, which spends one TOTP step and answers whether it did, implements `within` where
it has a transaction to offer, and stores every address trimmed and lowercase (docs/MANAGERS_V5.md
§3). A custom `userManager` implements `renewConfirmationToken` too, for
`POST /auth/resend-confirmation`.

## 35. The upload endpoint wants a subject

In v4 the tus route was mounted with no roles, and the role gate lets such a route through: a
request with no credential at all reached the upload store, unless the application's tus validator
refused it. `isValid(req) === true` skipped authentication and also answered yes to every
`hasRole`.

In v5 a request on the transfer path is authenticated like any other. One with a valid credential is
served; one without, or with a credential that does not verify, answers 401 `UNAUTHORIZED` unless
`isValid(req)` returns exactly `true`, and then it is served as `public`, with no other role.
`TransferManager` from `@volcanicminds/tools/transfer` implements `getPath` and `isValid` itself:
the adapter v4 needed around it goes, and an anonymous upload is opted into with
`setAnonymousAccess(check)` (docs/MANAGERS_V5.md §8).

## 36. What the operators do is written down

v4 kept no record of what a platform operator changed: the registry row showed the last state, not
who brought it there. v5 writes every change of the platform into `governance_log`, in the control
plane (docs/SCHEMA_V5.md §2.10, docs/API_V5.md §5.1), and refuses a change it cannot write down.
The acts on a tenant's integration tokens go into the `governance_log` of the tenant's own
container, read by its administrator; without tenants the control plane holds both.

**What a deployment has to do.**

- **Apply the migrations**: `0006_governance_log_control` on the control plane, and the tenant set,
  whose first migration creates the table in every container. A build with tenants and no
  `governanceLogManager` answers every governed route with 503 `GOVERNANCE_LOG_NOT_AVAILABLE`, and
  every build answers so the token writes.
- **Grant `governance-log`** to whoever reads it: `system:auditor` has it, `system:operator` does
  not; in a tenant, `admin` has it and a role of the consumer may be given it. `GET
  /system/governance-log`, `GET /governance-log` and their `/count` take the usual Magic Query.
- **Keep the rows**: the framework never purges them, and they outlive the tenant they name. The
  database refuses to change or remove one, for every role (docs/SCHEMA_V5.md §2.10); a cleanup
  script that touched the table stops working, and lifting the rule takes a migration.

**What a custom manager has to do.** `within` runs the change in one transaction and hands it a
handle bound to it (docs/MANAGERS_V5.md §18). A custom `tenantManager`, `systemUserManager`,
`impersonationManager`, `destructionManager`, `identityProviderManager` or `settingManager` is called
with that handle and writes through it, or its write and the event no longer commit together.

## 37. Notices for the administrators

v4 had no way for a package to tell an administrator something. v5 has a channel: the packages
given to `start({ noticeSources })` answer with notices as data, and the framework serves them at
`GET /notices` on the tenant plane and `GET /system/notices` on the control one, with what each
reader has already seen (docs/API_V5.md §5.2, llms.txt §2.8). The framework knows no source; with
none registered both routes answer an empty list.

**What a deployment has to do.**

- **Apply the migrations**: the first migration of each set creates `notice_seen`
  (docs/SCHEMA_V5.md §2.11). A build without a `noticeManager` answers both routes 404.
- **Register the sources** it wants, `start({ ...layer, noticeSources: [...] })`. The list is
  checked at boot: a name outside letters, digits, `-` and `_`, a name given
  twice, a source without `notices()` or without planes stop the start.
- **Grant `notices`** to whoever reads them besides `admin` and `system:admin`: `system:operator`
  and `system:auditor` do not hold it.

**What a custom manager has to do.** A custom `noticeManager` keeps the marks in the reader's
container and the two scopes apart (docs/MANAGERS_V5.md §19).
