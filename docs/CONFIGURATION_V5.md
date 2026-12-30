# Configuration (v5)

> **Status: specification. Implement exactly this.**
> Target: `@volcanicminds/backend` v5.
> `docs/CONFIGURATION.md` describes the v4 data layer, not this one.

## 1. Shape

The v4 flag `options.multi_tenant` is replaced by **two declared blocks**. The first says where
the platform's own data lives, the second whether tenants exist and how they are contained.

```ts
// config/general.ts of the consumer
export default {
  name: 'general',
  options: {
    control: {
      engine: 'postgres',                 // 'postgres' | 'pglite'
      url: process.env.DATABASE_URL,      // or the discrete DB_* variables
      schema: 'public',                   // Postgres only: explicit, never inferred
      dataDir: './data/pglite',           // 'pglite' only: absent, the database lives in memory
      pool: {
        max: 10,
        idleTimeoutMs: 30_000,
        connectionTimeoutMs: 5_000,       // these four hold for every pool, the tenants' included
        statementTimeoutMs: 60_000,
        idleInTransactionTimeoutMs: 60_000,
        maintenanceTimeoutMs: 1_800_000   // exports, restores and purges
      }
    },

    // Absent = single tenant. This is the configuration of most projects.
    tenants: {
      strategy: 'schema',                 // 'schema' | 'container'
      engine: 'postgres',                 // the only engine that holds tenants
      resolver: 'header',                 // 'header' | 'subdomain'
      headerKey: 'x-tenant-id',           // used when resolver = 'header'
      subdomainLevel: 1,                  // used when resolver = 'subdomain': which label to read
      containers: {
        maxOpen: 20,                      // containers open at once, never more
        waitTimeoutMs: 5_000,             // how long a request waits when all are in use, then 503
        idleTimeoutMs: 300_000,           // close a container nobody has held for this long
        poolMax: 2                        // pool size per container
      },
      migrations: {
        checkOnResolve: true,             // a container behind its version answers with an error
        refuseStartIfControlBehind: true  // the control plane behind its version refuses to boot
      }
    },

    // The session registry, which is what a refresh credential means. On wherever a
    // data layer is injected; `enabled: false` gives up renewal altogether.
    sessions: {
      idleTtl: 2_592_000,                 // seconds without a renewal before the session ends
      absoluteTtl: 15_552_000,            // seconds it may live, however often it renews
      graceSeconds: 10                    // the just-rotated secret still answers, for tabs renewing together
    },

    // Who may create an account in a tenant (docs/API_V5.md §2.5): the modes a tenant may
    // choose from, and the one that applies until its administrator chooses. The platform can
    // replace both at runtime (`PUT /system/account-creation`) and the set of one tenant
    // (`config.account_creation`). A rule that is not one refuses the boot.
    // opt-in: an integration token's bearer handed over as a ten-minute, single-use pairing code
    // (docs/API_V5.md §4); off, neither route exists
    tokenPairing: { enabled: false },
    accountCreation: {
      allowed: ['invite', 'approval', 'open'], // or a comma-separated string
      default: 'invite'                   // closed: accounts are made by an administrator
    },

    // The access log (docs/AUTH_FLOW_V5.md §9). The environment wins over each key.
    accessLog: {
      ip: 'truncate',                     // 'truncate' (/24, /48) or 'none'
      retentionDays: 90,                  // tenant-plane rows
      controlRetentionDays: 180           // platform rows
    },

    // Who may upload to the transfer endpoint (docs/MANAGERS_V5.md §8). Required when a
    // transferManager is injected: a missing list, or a role the project does not have, refuses
    // the boot. 'public' lets every authenticated subject in; [] only what isValid vouches for.
    transfer: { roles: ['uploader'] }
  }
}
```

**The login flows are not in this file.** They live in `config/authFlows.ts`, a file of their own
whose plane blocks **replace** the framework's instead of merging with them, because a list of
stages merged with another is the quietest way to lose a factor. Its shape, its limits and the
checks that refuse the boot are in docs/AUTH_FLOW_V5.md §2; the authenticators of a project arrive
through `start({ authenticators })`, next to the managers.

**Absent means `none`.** No `tenants` block, no tenancy: the application data lives in the
control plane and `req.tenant` is never set.

**The declared default is what the code does.** No field is typed, documented and never read.
v4 had one, `resolver: 'subdomain'` as the default of a resolver nobody read, and it must not
reappear in another shape.

---

## 2. The four supported combinations

Checked at boot by the capability matrix. Anything else logs fatal and exits 1.

| `control.engine` | `tenants` | Meaning |
|---|---|---|
| `postgres` | absent | single tenant |
| `postgres` | `strategy: 'schema'`, `engine: 'postgres'` | many tenants, one database, one schema each |
| `postgres` | `strategy: 'container'`, `engine: 'postgres'` | one database per tenant |
| `pglite` | absent; outside production also `strategy: 'schema'`, `engine: 'postgres'` | development and tests: Postgres inside the process, in memory or in `control.dataDir`, tenants as schemas of the same instance |

Every combination above applies the same two migration sets, `migrations/control/pg` and
`migrations/tenant/pg`: PGlite is Postgres, and runs the same SQL. In each set the framework's files run
first, then the project's, each folder by file name (`llms.txt` 2.6).

| Combination | Refused because |
|---|---|
| `pglite` + any `tenants` block in production | one connection only: no isolation under concurrency |
| `pglite` + `strategy: 'container'` | a database per tenant needs a Postgres server; so does an export, which is refused at the call |
| MongoDB, anywhere | the adapter is removed in v5 |

---

## 3. Configuration merge

The consumer's configuration is merged **deeply** over the framework defaults: objects are merged
recursively, arrays are **replaced**, `null` explicitly clears a value.

In v4 the merge was shallow (`lib/loader/general.ts:40-43`), so writing
`multi_tenant: { enabled: true }` erased `resolver`, `header_key` and `query_key`.
There must be a test that declares a single key inside `tenants` and asserts the siblings kept
their defaults.

---

## 4. Environment variables

The variables that shape the data layer. The rest of the environment (JWT, logging, Swagger,
MFA) is in the `llms.txt` table, §1.5. The last column says where each value lands, because a variable
can do three different things: fill a configuration key, act as the fallback of one, or be read
where it is used without passing through the configuration at all.

| Variable | Default | Meaning | Lands in |
|---|---|---|---|
| `CONTROL_ENGINE` | `postgres` | engine of the control plane | `control.engine` |
| `DATABASE_URL` | unset | control plane connection, in any form `node-postgres` accepts: `postgres://`, or a socket (`postgres://user:pw@/db?host=/var/run/postgresql`, `socket:/path?db=name`). `pg_dump` and `psql` get the same one, with the `sslmode` that gives them the encryption of the pool: `node-postgres` verifies the server under every mode but `disable` and `no-verify`, so `ssl=true` and `sslmode=require` reach them as `verify-full` and `no-verify` as `require`. They trust the public authorities (`PGSSLROOTCERT=system`, PostgreSQL 16 or later) unless `sslrootcert` or `PGSSLROOTCERT` names a file: `NODE_EXTRA_CA_CERTS` does not reach them. Wins over the discrete variables | `control.url` |
| `DB_HOST` `DB_PORT` `DB_USERNAME` `DB_PASSWORD` `DB_NAME` | `127.0.0.1` `5432` `vminds` `vminds` `vminds` | discrete form, Postgres only | no key: read by the Postgres adapter, and only when `control.url` is empty |
| `DB_SCHEMA` | `public` | Postgres schema of the control plane | `control.schema` |
| `DB_POOL_MAX` | `10` | control plane pool size | `control.pool.max` |
| `DB_POOL_IDLE_MS` | `30000` | how long an idle control plane connection is kept | `control.pool.idleTimeoutMs` |
| `DB_CONNECTION_TIMEOUT_MS` | `5000` | how long a query waits for a connection, on every pool; past it 503 `DATABASE_UNAVAILABLE` with `Retry-After`. Milliseconds, 100 to 600000. The next three take milliseconds too, `0` for no limit and at most a day (86400000) | fallback of `control.pool.connectionTimeoutMs` |
| `DB_STATEMENT_TIMEOUT_MS` | `60000` | how long one statement may take, on every pool; past it the same 503 | fallback of `control.pool.statementTimeoutMs` |
| `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS` | `60000` | how long a transaction may stay open with nothing running in it | fallback of `control.pool.idleInTransactionTimeoutMs` |
| `DB_MAINTENANCE_TIMEOUT_MS` | `1800000` | the same two limits for exports, restores and purges, which run on connections of their own | fallback of `control.pool.maintenanceTimeoutMs` |
| `MIGRATION_LOCK_TIMEOUT_MS` | `10000` | how long a migration waits for a table in use, 100 to 3600000; past it `MIGRATION_BLOCKED`, and the run can be repeated | no key |
| `PGLITE_DATA_DIR` | in memory | where PGlite keeps the database; unset, it ends with the process | `control.dataDir` |
| `TENANT_CONTAINERS_MAX_OPEN` | `20` | containers open at once, 1 to 10000. A tenant beyond as many that are never left alone gets the 503 of the next row at every request: raise it (llms.txt §2.11) | fallback of `tenants.containers.maxOpen` |
| `TENANT_CONTAINERS_WAIT_MS` | `5000` | how long a request waits when all of them are in use, in order of arrival, 0 to 60000; past it 503 `TENANT_CONTAINERS_BUSY` with `Retry-After`, and a WARN at most once a minute | fallback of `tenants.containers.waitTimeoutMs` |
| `EXPORT_DIRECTORY` | `./data/exports` | where tenant packages are written, one folder each, and where a restore reads them. Created with mode `0700`; when it exists and other accounts can enter it, a start with tenants logs a WARN and leaves its mode as it is | `export_directory` |
| `TENANT_EXPORT_MAX` | `3` | exports a tenant's administrator may start (`POST /exports`) in one window, failed ones included; past it 429 `EXPORT_QUOTA_EXCEEDED` with `Retry-After`. At most 100. The control plane's exports do not count. The `rateLimit` plugin, where it is on, allows ten times this per minute and address on the six export, list and download routes | no key |
| `TENANT_EXPORT_WINDOW` | `3600` | seconds of the window `TENANT_EXPORT_MAX` counts in | no key |
| `TENANT_EXPORT_RETENTION_DAYS` | unset, off | days a package of an export slot stays on the server before the hourly `exportRetention` job removes it, with a `tenant.export_expired` event. Runs only with a value above zero **and** `scheduler: true`; with either missing it stays off and a start with tenants logs a WARN. 7 is a sensible value. A package of a destruction is never removed, and a package on the server is not a backup (API_V5 §6.3) | no key |
| `VOLCANIC_MAX_PAGE_SIZE` | `100` | Magic Query page-size clamp | no key: read by the query layer |
| `VOLCANIC_MAX_OFFSET` | `100000` | rows a Magic Query page may skip, 1000 to 1000000000. Past it the query responds 400 `QUERY_OFFSET_TOO_LARGE`, and `_after` walks the list instead (MAGIC_QUERY_V5 §2.1) | no key: read by the query layer. The `maxOffset` of a route wins |
| `CORS_ORIGINS` | — | **required in production**: comma-separated allowlist | `origin` of the `cors` entry in `config/plugins.ts` |
| `HIDE_ERROR_DETAILS` | `true` in production | keeps the `message` out of every error body, and from a 5xx its code too: the body says `INTERNAL_ERROR`, the log says the rest (API_V5 §8) | no key |
| `BODY_LIMIT` | `1048576` | bytes of the largest request body Fastify parses; also the default `fileSize` of a multipart upload, which additionally caps `files` at 10, `fields` at 50 and `parts` at 60 unless `options.limits` of the `multipart` entry says otherwise | no key |
| `HTTP_REQUEST_TIMEOUT_MS` | `120000` | milliseconds a client may take to send a whole request; past them it gets a 408 and the connection closes. `0` is no limit. An upload to the transfer endpoint is held to the same number in another way: it is cut when nothing at all arrives for that long, so a large chunk on a slow line goes through (with `0`, never) | no key |
| `HTTP_KEEP_ALIVE_TIMEOUT_MS` | `72000` | milliseconds an idle connection stays open. Longer than the idle timeout of the load balancer in front (§4.1) | no key |
| `SHUTDOWN_TIMEOUT_MS` | `30000` | milliseconds a signal gives the instance to close before the process ends with 1 (§4.1) | no key |
| `RETENTION_PURGE` | `true` | `false` turns off the built-in `retention` job, which runs where `scheduler: true` | no key |
| `TRUSTED_PROXIES` | unset, off | comma-separated IP addresses and CIDR ranges of the reverse proxies in front of the server (`127.0.0.1`, `172.16.0.0/12`); from them, and only from them, `X-Forwarded-For` gives `req.ip`, which the rate limits, the access log and the logs read, and `X-Forwarded-Host` the host the `subdomain` resolver takes the tenant from. Unset, `req.ip` is the connection's address, so behind a proxy every client shares one rate limit. An entry that is not an address or a range refuses the boot; `true` is not accepted, since trusting every sender lets a client pick the address its limit counts | no key |
| `JWT_SECRET` | none | minimum 32 characters; a missing one refuses the boot, a weak one refuses it in production and logs a WARN elsewhere | no key |
| `MFA_DB_SECRET` | `JWT_SECRET` | encrypts the MFA secrets and the client secrets of the identity providers. Same strength rule when set. Missing in production, the boot logs a WARN: a `JWT_SECRET` that changes would make every stored secret unreadable | no key |
| `MFA_DB_SECRET_PREVIOUS` | unset | comma-separated keys that only decrypt, tried after the current one; a value read with one of them is encrypted again with the current key at that moment. How to change the key: docs/SECURITY_MFA.md. Same strength rule | no key |
| `PACKAGE_SIGNING_KEY` | unset | signs the envelope of a tenant package and verifies it on restore; unset, a package is written unsigned and no restore runs. Same strength check as `JWT_SECRET` when set | no key |
| `PACKAGE_VERIFY_KEYS` | unset | comma-separated keys that only verify a package: a rotated signing key, or the one of the instance a tenant moves from | no key |
| `AUTH_MODE` | `COOKIE` | where the session travels: `COOKIE` (httpOnly cookies; the header for integration tokens only) or `BEARER`. Any other value refuses the boot | no key |
| `COOKIE_SECRET` | — | signs the session cookies; **required in cookie mode**, so required by default, with the same strength rule as the other secrets | `secret` of the `cookie` entry in `config/plugins.ts` |
| `COOKIE_PATH_PREFIX` | unset | the path a prefix-stripping proxy publishes the API under; the refresh cookie's `Path` starts with it, and so must a DPoP proof's `htu` path | no key |
| `COOKIE_INSECURE` | `false` | `true` sends the session cookies without `Secure`. They carry it unless `NODE_ENV` is `development`, `memory` or `test`: an environment with any other name, or with none, is one somebody reaches over the network. Only for a deployment served over plain HTTP on purpose | no key |
| `JWT_EXPIRES_IN` | `1h` | lifetime of the access token, and of its cookie in cookie mode | no key |
| `JWT_REFRESH` | `true` | `false` turns renewal off: the session ends when the access token does, and the renewal routes answer 404 | no key |
| `SESSION_IDLE_TTL` | `2592000` | seconds without a renewal before a session ends | `sessions.idleTtl`, and it **wins** over the configured value |
| `SESSION_ABSOLUTE_TTL` | `15552000` | seconds a session may live, however often it renews | `sessions.absoluteTtl`, same rule |
| `SESSION_GRACE_SECONDS` | `10` | seconds after a rotation in which the session does not rotate again and the spent secret is answered with its successor, for tabs renewing together and answers lost on the way. Keep it far below the idle time. `0` is a legitimate value and means no tolerance | `sessions.graceSeconds`, same rule |
| `STEP_UP_MAX_AGE` | `300` | seconds a proof of presence stays fresh for a `freshAuth` route (docs/AUTH_FLOW_V5.md §8.5); an integer between 60 and 3600, or the boot is refused | no key |
| `RESET_PASSWORD_TOKEN_TTL` | `3600` | seconds the token of `/auth/forgot-password` stays usable | `options.reset_password_token_ttl` |
| `CONFIRMATION_TOKEN_TTL` | `86400` | seconds a confirmation token stays usable, the first or one asked again | `options.confirmation_token_ttl` |
| `ACCESS_LOG_IP` | `truncate` | `truncate` keeps an IPv4 /24 or an IPv6 /48 in the access log, `none` stores no address | `accessLog.ip`, and it **wins** over the configured value |
| `ACCESS_LOG_RETENTION_DAYS` | `90` | days a tenant-plane row of the access log is kept | `accessLog.retentionDays`, same rule |
| `ACCESS_LOG_CONTROL_RETENTION_DAYS` | `180` | days a platform row of the access log is kept | `accessLog.controlRetentionDays`, same rule |
| `ACCOUNT_CREATION_ALLOWED` | `invite,approval,open` | the modes a tenant may choose from, when neither the platform nor the tenant's registry row says otherwise | `accountCreation.allowed`; a configured value replaces it |
| `ACCOUNT_CREATION_DEFAULT` | `invite` | the mode that applies until a tenant's administrator chooses; must be among the allowed ones, or the boot is refused | `accountCreation.default`, same rule |
| `ADMIN_EMAIL` | none | read at boot, never at request time: creates a system user with `system:admin` when no row has the address, and promotes an existing one only while no superuser that can sign in exists; a value that is not an address stops the boot | no key |
| `DESTRUCTION_TOKEN_TTL` | `600` | seconds a destruction request stays valid | no key |
| `TENANT_DRAIN_TIMEOUT` | `30` | seconds the requests already on a container are waited for before the export of a destruction or of a move, 0 to 3600; past them the operation answers 409 `TENANT_BUSY` and the tenant returns to its status (API_V5 §6.6) | no key |
| `IMPERSONATION_TTL` | `1800` | seconds an impersonation token lasts; hard maximum 14400 | `impersonation_ttl` |
| `AUTH_RATELIMIT_MAX` | `10` | requests per window, per address, on the routes that take a secret, and on unregister (the start of a login and of a step-up on both planes, register, change, forgot and reset password, email confirmation, the platform's renewal) | no key: read by `lib/api/auth/routes.ts` and `lib/api/system/routes.ts` |
| `AUTH_RATELIMIT_WINDOW` | `60000` | that window, in milliseconds | no key: same |
| `AUTH_REGISTER_MIN_TIME` | `1000` | milliseconds before `POST /auth/register` answers, whatever the outcome, so a taken address and a free one take the same time; at most 10000; a registration slower than it is logged once as a warning | no key: read by `lib/api/auth/controller/auth.ts` at each registration |
| `AUTH_FLOW_TTL` | `600` | seconds a login in progress lives, never extended | `limits.flowTtl` of `config/authFlows.ts`, and it **wins** over the file |
| `AUTH_OTP_TTL` | `300` | seconds a sent code stays valid | `limits.otpTtl`, same rule |
| `AUTH_OTP_MAX_ATTEMPTS` | `5` | wrong codes before a login ends; the account is never locked by it | `limits.otpMaxAttempts`, same rule |
| `AUTH_OTP_MAX_SENDS` | `3` | codes sent within one login | `limits.otpMaxSends`, same rule |
| `MFA_APP_NAME` | `VolcanicApp` | the issuer an authenticator app shows for a TOTP enrolment | no key |
| the variable named by a provider's `clientSecretEnv` | — | the client secret of an identity provider declared in `config/authFlows.ts`; read once at boot, and an empty one refuses it | no key: the file holds the name, never the value |

**The two rate limit numbers are measured, not guessed.** 10 requests per 60000 ms is the pair
`npm run tune` confirmed: the work behind a refused login is a bcrypt verification, so one address
buys 14,400 attempts a day and 4.7% of one core, and 22 addresses would saturate a core. The
figures and their provenance are in `docs/TUNING.md`. The 404 handler carries a separate limit of
30 per 30s, written in `index.ts`, and it guards a `reply.code(404).send()` rather than a hash.

**Fallback, not override.** For `TENANT_CONTAINERS_MAX_OPEN`, `TENANT_CONTAINERS_WAIT_MS` and the four
`DB_*_TIMEOUT_MS` the configuration wins and the environment is read only when the configuration is silent. That is why the loader does **not**
fill `containers.maxOpen` with a default: with one the configuration is never silent, and the
variable is ignored on every boot that declares tenants. In the environment a
value out of its range is brought to the nearest end of it, and one that is no positive whole number
gives the default (zero too, where the range starts above it), each with a WARN. In the
configuration `maxOpen`, `poolMax` and `control.pool.max` must be whole numbers from 1 and
`waitTimeoutMs` from 0: anything else stops the start with an error that names the key.

**Override, and deliberately the other way round.** The three `SESSION_*` variables win over the
`sessions` block, unlike `TENANT_CONTAINERS_MAX_OPEN` above. The lifetime of a session is the one
setting an incident makes you want to change on a running deployment, without cutting a release of
the consumer's `config/general.ts`. A value that is not a positive number falls back to the default
rather than being read as zero, with the single exception of `SESSION_GRACE_SECONDS`, where zero
means what it says.

**The lifetimes decide when a session stops working, not when its row goes away.** Nothing is
deleted at the instant it expires: a dead session is refused by comparison, and the rows are
cleared afterwards. A revoked session is not removed by its revocation: it goes when its own
clocks run out, so the reason it ended survives it.

**The built-in `retention` job removes what is past its time.** It is on wherever the scheduler is
(`scheduler: true`), and `RETENTION_PURGE=false` turns it off. Every hour it removes from the control
plane, and ten minutes later from every active tenant, the access log rows past the days configured
below, the sessions no renewal can use and the login flows that are over. One instance does it. A
container or a table that fails does not stop the others: the run reports them all in the error log.

The same work by hand, for a deployment without the scheduler: `npx volcanic sessions --purge`,
`npx volcanic auth-flows --purge` and `npx volcanic access-log --purge` on the control plane, with
`--tenants` on every active container too. Each refuses to run without `--purge`, because removing rows
is all it does, goes on past a container that fails, names it, and exits 1 at the end. A renewal, a
login and an access log write also purge on about one call in fifty: that keeps a table from growing
for ever where nothing else runs, and promises no date.

**The access log keeps its rows for a time, then removes them.** A tenant row lives 90 days, a
platform row 180: the first covers a quarterly review and the usual time an incident takes to be
noticed, the second follows the Italian DPA's rule on system administrators (27 November 2008),
which asks for at least six months of their logical accesses. That is a reading for the
consumer's privacy adviser to confirm, not legal advice. Without tenants both kinds of row share
one container and each keeps its own threshold. The number of days is kept only where the `retention`
job or the command above runs. A value that is not a positive number falls back to the default rather
than meaning "keep nothing".

**Two variables that are now read only to be refused.** `JWT_REFRESH_SECRET` and
`JWT_REFRESH_EXPIRES_IN` do nothing since 5.0: the refresh credential is opaque, so there is no
second namespace to sign, and its deadlines live in the row rather than in a claim. A deployment
that still sets either one is describing a mechanism this version does not have, so the boot logs a
warning instead of staying silent and letting it believe the session lasts what that variable says.
`JWT_REFRESH=false` kept its meaning through the change and still turns renewal off.

**Two families for one connection.** `DATABASE_URL` and the five discrete `DB_*` variables both
describe the control plane connection, and only the first passes through the configuration.
Collapsing them into one would break every deployment that uses the discrete form, so both stay
and the rule is the one above: `control.url`, filled from `DATABASE_URL`, wins; the discrete
variables are read only when it is empty.

**Not in the environment.** `tenants.engine` has no variable: unlike `control.engine`, it can
only be chosen in `config/general.ts`. Whether it should have one is an open decision, not an
oversight to fill silently.

**Three levels, and one of them is not in the environment at all.** The MFA policy is
`MFA_POLICY` for the deployment, `SYSTEM_MFA_POLICY` for the control plane, and, for one customer,
`mfa_policy` inside the `config` of its registry row (`{ "mfa_policy": "MANDATORY" }`). The
deployment value is the **floor**: a plane or a tenant may only tighten it. A weaker value is
refused where it is written, with `MFA_POLICY_WEAKER`, rather than stored and ignored when read,
and a value that is not one of the four (`OFF`, `OPTIONAL`, `ONE_WAY`, `MANDATORY`) refuses the
boot. The effective policy travels back in `securityPolicy.mfaPolicy` of `/users/me` and
`/system/auth/me`, because that is where a console decides what to offer. `MANDATORY` also needs an
MFA manager: without one the boot refuses, a tenant that asks for it is refused with
`MFA_NOT_AVAILABLE`, and an enrolment answers `503` instead of the `500` the Null Object used to
raise from three layers down.

**Removed in v5**: `DB_SYNCHRONIZE_SCHEMA_AT_STARTUP` (incompatible with versioned migrations),
`VOLCANIC_CUSTOM_QUERY_OPERATORS` (the `:raw` operator is gone),
`VOLCANIC_CASE_INSENSITIVE_DEFAULT` (case sensitivity is now a property of the operator, so the
same URL cannot mean two things on two servers).

### 4.1 Stopping and restarting an instance

`start()` answers `SIGTERM` and `SIGINT`, and closes in this order: no new connection, and the requests
in flight are answered; the scheduler stops, each running job sees its `signal` aborted and is waited
for; the `onClose` hooks run, the project's and the plugins'; the data layer closes its pools. Then the
process ends with 0. It ends with 1 on a second signal, when closing fails, and after
`SHUTDOWN_TIMEOUT_MS`. `server.close()` closes in the same order and does not end the process.
`start({ handleSignals: false })` leaves the signals to a host that has its own handling.

The order of the last step holds when the whole data layer reaches `start()`: `start({ ...layer })`
hands over its `shutdown`. Closing the layer again afterwards is harmless.

| Where | Setting | Value |
|---|---|---|
| container runtime | time between `SIGTERM` and `SIGKILL` (`docker stop --time`, `stop_grace_period`, `terminationGracePeriodSeconds`) | more than `SHUTDOWN_TIMEOUT_MS`: 35 seconds for the default. Docker's own default of 10 cuts the drain short |
| container runtime | the process that gets the signal | Node itself: `CMD ["node", "dist/index.js"]`. A shell or `npm start` in front may keep the signal to itself |
| container runtime | liveness probe | `GET /health` |
| load balancer, container runtime | readiness probe | `GET /health/ready`, every few seconds, with a timeout over 2 seconds |
| load balancer | idle timeout towards the instance | less than `HTTP_KEEP_ALIVE_TIMEOUT_MS`, or it sends a request on a connection the instance is closing |
| load balancer | a 503 or a refused connection | try another instance: during a close every new request gets one or the other |

An orchestrator that takes the instance out of rotation only after the signal needs a moment before the
close begins, which belongs to it (a `preStop` pause in Kubernetes): the instance stops accepting at once.

---

## 5. Defaults that change behaviour, and are meant to

| Setting | v4 | v5 | Why |
|---|---|---|---|
| CORS | `origin: '*'` with `credentials: true` | allowlist from `CORS_ORIGINS`; `credentials: true` only when the allowlist is not `*`; the insecure pair **refuses to boot in production** | browsers reject that pair anyway, and in bearer mode it leaves the API callable from anywhere |
| tracking failure | swallowed, audit silently empty | the request fails, unless the route declares `tracking: { strict: false }` | an untracked write on a system that promises audit is worse than a visible error |
| unsupported engine/strategy | warning, boot continues without isolation | fatal, exit 1 | the boot fails closed: a combination the framework cannot isolate does not start (§2) |
| query without context in multi-tenant | falls back to the global connection | throws | a query without an explicit context is an error, never a read of the control plane |
| `_logic` that does not parse | silently becomes `AND` of everything | 400 | a different result set than the one asked is worse than an error (`docs/MAGIC_QUERY_V5.md` §5) |
| MFA policy | one value for the whole deployment, read only by the tenant routes | three levels (deployment floor, control plane, tenant), enforced on both planes | `MANDATORY` obliged every customer's users and none of the operators who can destroy a customer |
| refresh token | a second JWT, verified and never consumed: one string from the login to its expiry | an opaque credential against the `session` registry, rotated at every renewal, with reuse detection | a credential that cannot be spent cannot be revoked: the theft of one was invisible, `logout` cleared cookies while the copy kept renewing, and rotating `external_id` was the only revocation there was |
| renewal without a data layer | a refresh token that verified and renewed for ever | the renewal routes answer `404` | a refresh credential nobody can consume never expires, and no renewal is better than one that only looks like a session |
| log format | `pino-pretty` always, production included | JSON lines in production, `pino-pretty` otherwise; `LOG_FORMAT` wins | a collector parses JSON; colours and padding are for a console |
| Fastify's logger | its own, off unless `LOG_FASTIFY`, so `req.log` wrote nowhere | the framework's instance, with the redaction; `LOG_FASTIFY` only adds the per-request lines | an error a route logged with `req.log` was lost |

---

## 6. Peer dependencies

Declared optional; install only what the chosen engines need.

| Subpath | Requires |
|---|---|
| `@volcanicminds/backend/db` with Postgres | `drizzle-orm`, `pg`, `bcrypt` |
| the same with PGlite | `drizzle-orm`, `pg` (the adapter imports it either way), `@electric-sql/pglite`, `bcrypt` |
| development | `drizzle-kit` |
| a plane that lists `oidc` in `config/authFlows.ts` | `openid-client` `^6`: loaded on first use, and its absence refuses the boot |
| OpenTelemetry: `OTEL_*` asks for it, or an SDK was started with `--import` | `@opentelemetry/sdk-node`, `@fastify/otel`, `@opentelemetry/instrumentation-undici`: loaded by `preload()`, and their absence refuses the boot. `@opentelemetry/api` is a regular dependency: without an SDK it does nothing |

`typeorm`, `reflect-metadata` and `pluralize` are no longer peer dependencies of anything.
