# Authorization Model — Roles, Capabilities & Admin Governance

> **Status: implemented.** This document is the specification of roles, capabilities and admin
> governance in `@volcanicminds/backend`. `AUTHORIZATION_V5.md` extends it to the two planes, and
> `AUTH_FLOW_V5.md` covers the login flows.

## 1. Motivation

The framework has no domain resources of its own, so a built-in operator role would answer no clear
question ("limited operator *of what*?"). It ships two authority primitives, **anonymous** and
**superuser**, and expresses every operator in between as a **capability** granted to a role that the
project defines.

## 2. Roles

### 2.1 Built-in roles

| Role | Meaning |
|---|---|
| `public` | Implicit anonymous role. Routes with `roles: []` are open to everyone. |
| `admin` | **Universal superuser.** Appended to every route's allowed roles at load (`lib/loader/router.ts`). Within a tenant, can do everything. |

### 2.2 Consumer-defined roles

Any project that needs an operator role (e.g. `backoffice`, `editor`, `support`) **declares it in
its own `config/roles.ts`** and grants it the capabilities it needs. A route gated on a role nobody
declared stops the boot (§3.5).

### 2.3 Overriding built-in roles (protected)

`admin` and `public` are **protected built-ins**. A consumer's `config/roles.ts` may override
**only their `name` and `description`** (labels); their `code` and `capabilities` are **locked**, and
any capabilities provided for them are ignored. The role loader does a **protected merge**: a code
matching a built-in → keep the built-in's `code` and (empty) capability set, apply only the provided labels; any **new** code → added verbatim (full
freedom over `code`, labels, and `capabilities`).

Neither protected role can carry capabilities, by design:

- `admin` already satisfies every capability via the router append — listing capabilities on it is a
  no-op.
- `public` is the anonymous/base role. Access for `public` comes from routes declared `roles: []`,
  **not** from capabilities: since any route whose allowed roles include `public` is treated as fully
  public (open to everyone, incl. anonymous), granting a capability to `public` would collapse that
  capability's routes to anonymous-open — defeating the capability.

Capabilities therefore live **only on consumer-defined roles**.

> **"Any authenticated user" is not a capability.** That tier is the existing idiom `roles: []` + the
> `isAuthenticated` middleware (e.g. `/users/me`): anonymous → 401, any logged-in subject → allowed.
> Do not model it as a capability on `public`.

## 3. Capabilities

### 3.1 Shape & lifecycle

Roles gain an optional capability list:

```ts
{ code, name, description, capabilities?: string[] }   // default: none
```

- Capabilities are **named only in configuration** and **resolved once at server boot** — **never
  at runtime**. No role, no user, no API can create, assign, or redefine a capability. They are
  static structure of the code/config.
- `admin` and `public` hold **no** capabilities (see §2.3): `admin` because it is the superuser
  (appended everywhere, so it satisfies every capability implicitly); `public` because its access is
  defined by `roles: []` routes, not capabilities. Capabilities live only on consumer-defined roles.

### 3.2 Framework-reserved capabilities

The framework hard-codes and honors exactly three capability names on its own routes:

| Capability | Grants access to | Framework routes |
|---|---|---|
| `manifest` | Loading the admin console manifest | `GET /admin/manifest` |
| `users` | User management | `/users/*` (CRUD + block/unblock + reset) |
| `tokens` | Integration-token management | `/token/*` |

Consumers may coin **their own** capability names for **their own** routes; the vocabulary is open,
the framework only reserves the three above.

### 3.3 Enforcement mechanism (boot-time, gate unchanged)

A route declares the capability it requires:

```ts
config: { requireCapability: 'users' }   // default: none → admin-only (via the global append)
```

At router load, the loader resolves the route's effective allowed roles to
**`[admin] ∪ { roles whose config declares that capability }`**. The request-time gate
(`lib/hooks/onRequest.ts`) is unchanged — it still performs a plain role intersection, and `admin`
always passes via the global append.

**Consequence (desirable):** the generated **manifest reflects capability holders automatically**.
The manifest generator reads each route's resolved allowed roles, so sub-admin role codes appear in
the per-capability `roles[]`, and the admin UI's access control shows/hides correctly with no
special casing. (Implementation note: the loader must write the resolved role set to the same field
both the request gate and `lib/manifest/generator.ts` read.)

### 3.4 Route → capability mapping

| Route group | Today | Target |
|---|---|---|
| `GET /admin/manifest` | `[admin, backoffice]` | `requireCapability: 'manifest'` |
| `/users/*` | `[admin]` | `requireCapability: 'users'` |
| `/token/*` | `[admin, backoffice]` | `requireCapability: 'tokens'` |
| `/tenants/*` | `[admin]` | unchanged — platform/system surface, not a sub-admin capability |

### 3.5 Boot-time validation (fail-fast)

Role references and capability requirements are validated **once at boot**, after the role catalog
(`config/roles.ts` + built-ins) and all routes are loaded. The server **fails fast** on
misconfiguration instead of silently dropping routes. (Today, an unknown role reference falls into a
`try/catch` in `lib/loader/router.ts` that sets `config.enable = false` — the route disappears with
no error.)

- **Unknown role on a route → fatal.** If a route is gated on a role code absent from the merged
  catalog (e.g. `backoffice` or `pippo` never declared in `config/roles.ts`), startup **aborts** with
  an explicit error. All offenders are **aggregated** and reported together (route method, path,
  handler + role), not one at a time.
- **Named errors require string-code references.** Both reference forms are accepted and validated:
  a missing role referenced **by string code** (`roles: ['pippo']`) is reported **by name**; an
  **object reference** that resolves to `undefined` (`roles: [roles.pippo]`) can only be reported as
  "undefined role on route X" — the name is already lost at import time. String codes give the better
  diagnostics; migrating core routes to string codes (optional) yields uniform named errors.
- **Capabilities (advisory, non-fatal).** A `requireCapability` naming a capability that no role
  holds is **valid** — the route stays admin-only via the append — so it is at most a startup
  **warning**, never a failure. The reserved names `users` / `tokens` / `manifest` are always valid.

## 4. The admin apex — "sub-admins never prevail over real admins"

`admin` is a **restricted group** (default size 1, see §5) that governs the whole privilege
structure. Capability holders are **operational admins**: they can run the machine, but they can
never touch the apex nor become it. Three rules enforce this; each closes a concrete backdoor.

**Rule A — no elevation to `admin`.** A capability holder can never create or assign the `admin`
role — to a **user** *or* to an **integration token**. This closes a real backdoor: integration
tokens carry `roles[]` used for authorization (`onRequest` normalizes `req.token.roles`), so a
`tokens` holder minting a `roles:['admin']` token would obtain admin. Only a real `admin` can grant
`admin`, and only when `allow_multiple_admin` is `true` (§5).

**Rule B: no action against admins.** A capability holder can never `update` / `delete` / `block` /
`unblock` / `approve` / `reset-password` / `reset-mfa` a subject that currently **is** an admin, nor
link or unlink its identities at a provider: a link is a credential, and whoever adds one signs in as
that account. Admins are **visible** in list/read to `users` holders, but **untouchable** except by a
real admin. The same holds for an integration token that carries `admin`: a `tokens` holder who is
not an admin cannot update, remove, block or unblock it (403 `TOKEN_ROLE_FORBIDDEN`).

Rule B and the founder's protections (§6.4) are one question, `accountActRefusal(req, target, act)`
in `lib/util/authz.ts`. Every route that writes somebody's account asks it with the row as stored, so
a route cannot apply one half and miss the other. A new kind of act is a new entry of the table
beside it, which says who may do it to the founder.

**Rule C — capabilities are immutable.** No one can create or associate capabilities at runtime;
they live only in role definitions resolved at boot. A `users` holder **can assign roles** to users
but **cannot redefine capabilities**.

### 4.1 Accepted implication — sub-admin self-expansion

Because capabilities are immutable but role-assignment is permitted, a `users` holder may assign any
**non-`admin`** role — including roles that carry `tokens`/`manifest`/`users`. A `users` sub-admin
can therefore **spawn or expand other sub-admins** (and self-grant existing capabilities), but can
**never reach `admin`**. This auto-expansion *below the apex* is **explicitly accepted**: sub-admins
may become "de facto admins" while remaining powerless against real admins.

## 5. Admin governance

- **`config.options.allow_multiple_admin`** (default `false`) sets the posture:
  - `false` → single-admin: the API will not mint a second admin.
  - `true` → the founder can create other admins, who can create others (chain).
- The `allow_multiple_admin` guard is enforced **symmetrically** on **create**, **update** and
  **token creation**. An update that names the `admin` role of an account that already holds it
  grants nothing, so it passes: a form sends every role back.
- **Never zero admins.** At runtime, a delete, an update (a demotion, `confirmed: false`), a block or
  an unregister is refused with 409 `LAST_ADMIN` when it would leave nobody who holds `admin` **and can
  sign in**: a
  blocked, removed, unconfirmed or unapproved admin does not count. The manager method
  `keepingLastHolder` holds the rule: it takes an advisory lock, applies the change and counts, in one
  transaction, so two admins who remove each other at the same moment cannot both succeed. The
  control plane keeps its last superuser the same way. This is separate from, and additional to, the
  sovereign founder protection (§6).

## 6. Genesis of the first admin — Option Z

### 6.1 Principle

**An admin is always born from provisioning, never from public self-registration.** With tenants,
`POST /tenants` seeds the tenant's admin while it provisions the container
(`lib/api/tenants/controller/tenants.ts`). The base/system bootstrap follows the same principle.

- **`POST /auth/register` never creates an `admin`** — not even the first one. It only creates
  non-privileged users.
- **`ADMIN_EMAIL` (env) is mandatory** and identifies the **sovereign founder**.

> **Gated on a configured data layer.** Genesis needs a user store, so it runs only when `start()`
> received a data provider (the core does not start a DB itself, the consumer does).
> A core-only deployment with no data layer performs no genesis and does not require `ADMIN_EMAIL`.
> When the data layer *is* present, the reconciliation in §6.3 applies — including the fail-fast when
> there is no admin and no `ADMIN_EMAIL` to bootstrap one.

### 6.2 Founder identity = a column of the row

The founder is the user whose `is_founder` column is `true`, in its own container
(docs/AUTHORIZATION_V5.md §7). It is written once, on the first identity of an empty container, and
the protections below read it from the stored row. `ADMIN_EMAIL` is read at boot only and does not
move it: pointed at another admin, it logs a warning and leaves the founder where it is.

### 6.3 Boot reconciliation (base/system schema)

Runs without tenants, with a live data-layer connection. With a `tenants` block the admins of a tenant
come from its provisioning, and `ADMIN_EMAIL` is a platform administrator (§7).

1. `ADMIN_EMAIL` **set** → look up the user with that email:
   - **not found →** create it as `admin`. Password: `ADMIN_PASSWORD` if provided, otherwise a
     strong random one **written to stdout only** (never the structured logger, which may be
     shipped/retained). Nothing forces its rotation at the first login (§8).
     An `ADMIN_PASSWORD` that the password rule refuses, or an `ADMIN_EMAIL` that is not an address,
     stops the boot, and nobody is created. In production so does a password that the samples,
     scripts or tests of these packages publish. The founder has no `username`.
   - **found but not admin →** promote it to `admin` only while nobody holds the role; otherwise log a
     warning and promote nobody.
   - **found and admin →** no-op.
2. `ADMIN_EMAIL` **unset** → allowed only when an admin already exists (peer admins, governed by
   never-zero); if there are **zero admins**, **fail-fast** at startup.

The instance therefore **never boots with zero admins**: either the founder is provisioned from
`ADMIN_EMAIL`, or an admin already exists, or startup aborts.

### 6.4 Sovereign founder protections (runtime)

The founder (the `is_founder` row) is protected against **everyone, admins included**:

- **not deletable**, **not demotable** (cannot lose the `admin` role), **not blockable**, **not
  unconfirmable**, and unable to unregister itself;
- **email is immutable via API**;
- **sovereign credentials:** password, MFA and the links to an identity provider change **only by the
  founder's own hand**. No other admin can reset or link them, so a co-admin cannot take the apex over.
  An operator impersonating the founder is not its hand (docs/AUTHORIZATION_V5.md §6).

## 7. Multi-tenant

- **The platform apex is `system:admin`.** `ADMIN_EMAIL` seeds a system user that holds it, in the
  control plane and in no tenant (docs/AUTHORIZATION_V5.md §3).
- **Each tenant has a founder of its own.** The admin born from provisioning (`POST /tenants`) has
  `is_founder` in its own container and the protections of §6.4 there, and nowhere else. The tenant's
  other admins follow the standard rules (never-zero-admins guard, `allow_multiple_admin`).
- **Cross-tenant authority is impersonation.** Nobody reads the tables of a tenant from outside it. An
  operator who holds `tenants:impersonate` opens `POST /tenants/:id/impersonate`, a route of the
  control plane, and gets a token of **that** tenant: `tid` names it and `imp` the record that opened
  the session, checked at every request. The operator acts with the roles of the impersonated user
  and with the limits of docs/AUTHORIZATION_V5.md §6.

## 8. Limits

- The `users` and `tokens` capabilities are whole: neither has a read-only half.
- Nothing forces the founder to change, at the first login, a password that the boot generated, nor to
  set a second factor.
