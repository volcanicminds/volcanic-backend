# Authorization (v5): scopes, roles, capabilities

> **Status: specification. Implement exactly this.**
> Target: `@volcanicminds/backend` v5.
> This document **extends** `docs/AUTHORIZATION_MODEL.md` (roles, capabilities, the boot-time
> gate); it does not replace it. Everything that document says about the tenant scope stays
> true. What is new in v5 is the **control scope** and the fact that the two can never be
> confused.

## 1. The problem this solves

In v4 the difference between "the super admin of the platform" and "the admin of a tenant" is
**which schema resolved the `user` table** when the request was authenticated. Nothing else.
That is a runtime coincidence, and it breaks: a poisoned connection can resolve the `user` table
inside a tenant's schema, and a tenant admin becomes a platform admin. This is not a
misconfiguration to document, it is a privilege-escalation path to remove by construction.

**v5 rule: identity, roles and routes all carry a scope, and the scopes never mix.**

---

## 2. The two scopes

| | `tenant` | `control` |
|---|---|---|
| Who lives here | `user` rows inside a tenant container | `system_user` rows in the control plane |
| What it administers | one customer's data | the platform: the tenant registry, provisioning, destruction |
| Role codes | `admin`, `public`, consumer-defined | `system:*` only |
| Token claims | `tid` present | `scp: 'control'`, **no** `tid` |
| Default for a route | **yes**, this is the default | declared explicitly |

A route declares its scope:

```ts
{ method: 'GET', path: '/', scope: 'control', roles: [roles.system.admin], handler: 'tenants.list' }
```

`scope: 'control'` replaces the v4 flag `tenantContext: false`. The v4 name described a
mechanism (do not open a tenant context); the v5 name describes the meaning (this route acts on
the platform). The default stays the safe one: **a route without `scope` runs in the tenant
scope**, exactly as `tenantContext` defaulted to `true`.

### 2.1 Boot-time validation, fail-closed

At router load the framework refuses to start (log.fatal + `process.exit(1)`) when:

1. a `control` route lists a role code that is not `system:*`;
2. a `tenant` route lists a `system:*` role code;
3. a `control` route declares a capability that is not in the control catalogue (§4);
4. `scope: 'control'` is used while no control plane is configured.

These are not warnings. A route that mixes scopes is a hole, and it must be impossible to ship.

### 2.2 Request-time gate

The gate is the same role intersection as v4, with one added check performed **first**:

- a token with `scp: 'control'` on a `tenant` route → **403**;
- a token carrying `tid` on a `control` route → **403**;
- then, and only then, the role intersection runs against the catalogue of that scope.

There is no path where a tenant token reaches control-scope data by being "admin enough".

---

## 3. Built-in system roles

Three, shipped by the framework, all protected (a consumer may relabel them, never redefine
their code or capabilities):

| Code | Meaning | Capabilities |
|---|---|---|
| `system:admin` | superuser of the control scope. Appended to every control route, exactly as `admin` is appended in the tenant scope | all, implicitly |
| `system:operator` | day-to-day operations: read the registry, create and suspend tenants, impersonate, open the platform console | `tenants`, `tenants:read`, `tenants:impersonate`, `manifest` |
| `system:auditor` | read-only oversight | `tenants:read`, `manifest`, `access-log`, `governance-log` |

A consumer may define further control roles in its own `config/systemRoles.ts` and grant them
capabilities from the control catalogue, the framework's and those it declares there (§4). A role
naming a capability outside the catalogue is dropped at boot with an error.

`system:admin` is the apex of the control plane, as `admin` is a tenant's. Only a superuser grants
it, on a creation or an update, its own account included, and only a superuser updates, removes,
blocks, unblocks or resets the second factor of a system user who holds it; anyone else gets 403
`SUPERUSER_ONLY`. A role granted `system-users` therefore manages the other operators and never
makes itself, or anyone, sovereign. A token never carries `system:admin` (§5). The last superuser
who can sign in, blocked ones not counted, cannot be demoted, removed or blocked, by itself or by
another: 409 `LAST_SUPERUSER`. With none left, nobody could grant the role again.

---

## 4. Capability catalogue

The tenant catalogue is unchanged: `manifest`, `users`, `tokens` (see
`docs/AUTHORIZATION_MODEL.md` §3.2), plus whatever the consumer coins for its own routes.

`users` also writes a user's `attributes` (docs/SCHEMA_V5.md §2.1). The framework grants nothing
with them, but a reader may: the RAG opens a context from `department`. Whoever holds `users`
can therefore widen what a person reads there, as it can already change their roles.

`manifest`, `governance-log` and `notices` are the three names both catalogues reserve, each for
its own plane. With the tenant catalogue `manifest` gates `GET /admin/manifest`, the manifest of a
customer's console, `governance-log` gates `GET /governance-log`, what was done to the tenant's
integration tokens, and `notices` gates `GET /notices` and `POST /notices/seen`, what the packages
tell the tenant's administrators (docs/API_V5.md §5.2); with the control catalogue they gate
`GET /system/manifest`, `GET /system/governance-log` and the `/system/notices` pair. Each reads its
own plane and no other. `admin` and `system:admin` hold `notices` like every capability;
`system:operator` and `system:auditor` do not, and a role of the consumer may be given it on
either plane. A credential that holds it and is not a person, as an integration token, is refused
with 403 by the notice routes: a notice has a reader. Every other control capability is refused on a tenant route
at boot (`SHARED_CAPABILITIES`, `lib/loader/roles.ts`).

`change-log` gates `GET /change-log` on the tenant plane alone: the control plane has no such route.
A row carries the old and the new values of any tracked entity, so grant it only to a role that may
read all of them (docs/API_V5.md §4).

The control catalogue is **new and reserved**:

| Capability | Grants | Framework routes |
|---|---|---|
| `tenants:read` | read the registry | `GET /tenants`, `GET /tenants/:id` |
| `tenants` | create, update, suspend, restore | `POST /tenants`, `PUT /tenants/:id`, `POST /tenants/:id/restore` |
| `tenants:impersonate` | open an impersonation session | `POST /tenants/:id/impersonate` |
| `tenants:destroy` | destroy a container's data | `POST /tenants/:id/destruction-request`, `DELETE /tenants/:id/data` |
| `migrations` | read schema versions, run the fleet migrator through the API | `GET /tenants/migrations` |
| `manifest` | read the platform console manifest | `GET /system/manifest` |
| `system-users` | manage platform identities, never a superuser (§3) | `/system/users/*` |
| `access-log` | read the operators' access log, never a tenant's | `GET /system/access-log`, `GET /system/access-log/count` |
| `governance-log` | read what the operators did to the platform | `GET /system/governance-log`, `GET /system/governance-log/count` |
| `notices` | read the notices of the control plane and mark them seen | `GET /system/notices`, `POST /system/notices/seen` |

`tenants:destroy` is deliberately **not** part of `tenants`: creating a tenant and destroying its
data are not the same job, and an operator who can do the first must not automatically do the
second.

The catalogue grows with the project. A `config/systemRoles.ts`, of the application or of a
package that ships one, may export beside its roles a list named `capabilities`, the platform
capabilities of its own control routes:

```typescript
// src/config/systemRoles.ts
export const capabilities = ['rag:ingest']
export default [{ code: 'system:ingestor', name: 'Ingestor', description: 'feeds the shared corpus', capabilities: ['rag:ingest'] }]
```

A declared name is a plain word (`[a-z][a-z0-9:-]*`) that the framework does not already reserve;
anything else is dropped at boot with an error, so declaring `tenants:destroy` again does not make
it the project's. A declared capability is a control capability like the framework's: a control
route may require it, a tenant route that requires it is refused at boot, and the boot log lists
the ones declared. A file may declare capabilities alone, with no roles. `global.systemCapabilities`
holds the whole catalogue once the boot has read it.

Five control routes carry a tenant's whole data in or out, or say what is there to take, and answer to
`system:admin` alone, with no capability of the catalogue: `POST /tenants/:id/exports`,
`GET /tenants/:id/exports`, `GET /tenants/:id/exports/:package`, `POST /tenants/import` and
`POST /tenants/:id/move`. A role granted `tenants`, `system:operator` included, gets 403 on them. The
export, its list and its download are also `freshAuth` (§10). In the tenant scope the same data leaves
only through `POST /exports`, `GET /exports` and `GET /exports/:package`, for the role `admin`
with `freshAuth`, always in the `client` profile and for the tenant of the session (docs/API_V5.md
§4.1).

---

## 5. Tokens

| Claim | Tenant token | Control token |
|---|---|---|
| `sub` | `user.external_id` | `system_user.external_id` |
| `tid` | tenant id | **absent** |
| `scp` | absent (implicitly `tenant`) | `'control'` |
| `roles` | tenant role codes | `system:*` codes |
| `sid` | the session this token was issued for (§9), when the deployment keeps a registry | the same |
| `imp` | impersonation record id, when the session is an impersonation | absent |
| `auth_time` | when the person last proved to be there, in seconds (§10), when the session has a row | the same |

**The tenant of a request comes from `tid`, never from a header, whenever a token is present.**
The header or the subdomain resolves the tenant only for requests that have no
token: login and public routes. If a token carries `tid` and the header names another tenant,
the request is **refused**, not resolved to the more likely one. An integration token (`/token`)
carries `tid` too, the tenant it was created in: a machine names its tenant the way a
session does, with the token alone. Under tenants, a tenant-plane token without `tid` is refused
with 401 `TOKEN_TENANT_MISSING`: it was signed where there were no tenants, and the
header next to it would be the only thing naming one.

**An integration token says what it is.** Every integration token, on either plane, is signed with
`typ: 'integration'`, and that label alone decides where its subject is looked up: a labelled
credential among the tokens of the request's container, any other among the persons (the system
users on a platform route, the tenant's users otherwise), one read either way. A labelled
credential travels in the `Authorization` header only, and in a cookie is 401 `CREDENTIAL_CHANNEL`;
in cookie mode the header takes nothing else. A token delivered by pairing is bound to the
machine's key (`cnf.jkt`, RFC 9449): it travels under the `DPoP` scheme with a proof that key
signed for the request, and alone it is 401 (docs/API_V5.md, "Tokens bound to a key"). The label is not the absence of `sid`: a session
carries none when the deployment keeps no registry (§9.6), and would then be taken for a machine.
A bearer signed without the label is looked up among the persons and answers 404
`SUBJECT_NOT_FOUND`. The same answer to a session held in a cookie clears both cookies of its
plane: the subject is gone for good, the browser would send that cookie with every request, the
login included, and an httpOnly cookie is the server's to remove.

**The platform has integration tokens of its own**, at `/system/tokens` (docs/API_V5.md §5): rows
of the control plane's `token` table, signed with `scp: 'control'` and no `tid`, issued and managed
by the superuser alone. Their roles come from the control catalogue (§3, §4) with no `public`
default, and never include `system:admin`: a token asking for it is 403 `TOKEN_ROLE_FORBIDDEN`, as
a tenant's token asking for `admin` is from whoever does not hold it. A platform token on a tenant
route, or a tenant's token on a platform route, is 403 `SCOPE_MISMATCH`.

**No token carries a `role` claim, and one that does is refused** on every route with 401. v4 signed
a five-minute token carrying a `role` claim between the password and the second factor, and kept
it confined with a list of routes; the login is now a flow whose state lives in a table and whose
credential is not a JWT (docs/AUTH_FLOW_V5.md §5.4), so the framework signs no such token, and one
still alive across the upgrade would otherwise pass for a session.

---

## 6. Impersonation

In v4 impersonation left only a claim in a token, lasted 24 hours, and its
`req.user?.tenantId === 'system'` branch was dead code comparing a field that does not exist.

**v5 flow:**

1. The caller presents a **control** token, holds `tenants:impersonate`, and proved to be there
   within the step-up window (§10): the route is `freshAuth`.
2. The request body must carry a **reason**. An impersonation without a stated reason is refused
   with 400: the reason is what makes the audit record worth keeping.
3. The framework writes an `impersonation` row (§3.3 of `docs/SCHEMA_V5.md`) **before** issuing
   anything.
4. It then issues a **tenant-scoped** token for the target user, carrying `imp` = the record id,
   with a TTL of **30 minutes** by default (configurable, hard maximum 4 hours).
5. Every request made with that token is logged with the `imp` id. Tracked writes (`change_log`)
   record it too.
6. `POST /tenants/impersonate/end` revokes the record (`revoked_at`); a token whose `imp` record
   is revoked or expired is rejected even if the JWT itself is still valid.

**An impersonation leaves no way back in.** It does the user's own work, with the user's roles, and
nothing that would open an account once it has ended:

- it does not change the address of any account, since an address receives the reset link, and does
  not grant `admin`: 403 `NOT_WHILE_IMPERSONATING`;
- it does not set a password, reset a second factor nor link an identity at a provider: those routes
  are `freshAuth` (§10), and an impersonation token is never fresh;
- it is never the founder itself, when the founder is who it impersonates: what the founder accepts
  only from its own hand is refused.

---

## 7. Founder

`isFounderEmail` compared an email against a process environment variable, so in multi-tenant
the same address was "founder" inside **every** tenant.

In v5 the founder is the `is_founder` column of the `user` row, inside its own container. The
environment variable survives for one purpose: seeding the apex of the plane at boot, never at
request time. With tenants it creates a `system_user` with `system:admin` when no row has the
address, and promotes an existing system user only while no superuser that can sign in exists;
otherwise it logs a warning and changes nothing. An existing row keeps the password its holder
chose, so promoting it where an apex exists would let whoever can set that address name the next
one.

---

## 8. What a consumer must change coming from v4

| v4 | v5 |
|---|---|
| `tenantContext: false` on a route | `scope: 'control'` |
| platform admins were `user` rows in the `public` schema with role `admin` | `system_user` rows with `system:*` roles |
| a single `admin` role meaning both things | `admin` (tenant) and `system:admin` (control), never interchangeable |
| `ADMIN_EMAIL` deciding who is founder everywhere | `is_founder` per user row; `ADMIN_EMAIL` only seeds the first system user |
| impersonation with a 24 h token and no record | 30 min token, mandatory reason, persisted and revocable record |
| a refresh JWT that nothing consumed, and a logout that only cleared cookies | an opaque credential against a session registry, rotated at every renewal (§9) |

---

## 9. Sessions and renewal

A login writes a row in the `session` table of the subject's container (`docs/SCHEMA_V5.md` §2.5)
and hands back two credentials with different jobs. The **access token** is the JWT above: short,
verified by its signature, and good while the session it names goes on. The **refresh credential** is an opaque secret whose
only meaning is that row, and it is what turns "log me back in without a password" into an act the
server can observe, count and stop.

The v4 arrangement could do none of that. The refresh token was a second JWT, so renewing it
verified a signature and consumed nothing: the same string worked from the login to its expiry,
the theft of one was indistinguishable from its legitimate use, `logout` cleared the browser's
cookies while the copied credential kept renewing, and the only real revocation was rotating
`external_id`, a public identifier that integrations store.

### 9.1 The credential

```
vs1.<routing>.<sid>.<secret>
```

Four segments, of which exactly one is a credential. `vs1` is the version, so a later format can
be told apart instead of guessed. `routing` is the tenant id, or `ctl` for the control plane.
`sid` names the session. `secret` is `<random>.<tag>`: 32 bytes from the CSPRNG in base64url, and
a MAC of the `sid` and those bytes, which §9.3 needs. The container keeps only the SHA-256 of the
whole secret, and that hash alone renews: a tag by itself opens nothing.

**Why it is not a JWT.** A signature is worth having when the receiver can decide alone. Here it
cannot: the renewal has to read the session row anyway, to learn whether that generation was
already spent. The signature would therefore buy nothing and cost a second secret to manage, a
second token namespace that verifies as the first whenever the two secrets coincide (so every
token would need a claim saying which of the two it is), and a set of claims that go stale against the row
that actually decides. An opaque secret is worth nothing without the database, which is the
property that matters.

**Why the routing prefix, which names the tenant in clear.** In multi-tenant the session row lives
**inside** the tenant's container and there is no global index of sessions, so the container has
to be chosen before anything can be read, from something that arrives with the request. The tenant
id is not a secret (every access token carries it in `tid`) and the prefix is not proof: it says
where to look, it is checked against the tenant the request resolved to, and a mismatch is
`403 TENANT_MISMATCH`, the same refusal the access token meets.

A malformed credential is a refusal and never an exception. The parser answers null for anything
that does not have those well-formed segments, because it runs on a string a stranger chose.

### 9.2 Rotation, and the window that keeps honest tabs alive

A rotation writes a new secret as the current generation, keeps the spent one in
`previous_secret_hash`, increments `generation` and moves `last_used_at` and the idle clock, in
**both** modes and on **both** planes: a bearer client has no reason to carry a weaker session than a
browser.

Rotation does not prevent theft. What it buys is that a stolen copy stops working once the owner has
renewed, and that the theft becomes visible instead of silent.

**One rotation in a window, whoever asks and however many times.** Several tabs of one browser renew in
the same instant with the same secret, and an answer can be lost on the way. So for `graceSeconds` (10
by default) from `rotated_at` the session does not rotate again, and every renewal is answered with a
fresh access token **and the credential to keep**: the spent secret gets its successor, the current
one gets itself. The window opens on the generation just replaced alone, and the comparison is
strict, so `graceSeconds: 0` really means no tolerance.

The successor is a function of the secret it replaces, an HMAC of the `sid` and the spent secret under
a key of its own derived from `JWT_SECRET`: the server hands it again without having kept it, the row
still holds hashes only, and nobody computes it without the key. If `JWT_SECRET` changes inside the
window, the successor cannot be told again and the answer carries the access token alone, with
`refreshToken: null`: the caller keeps the credential it holds, which the window still accepts.

Two consequences. The idle clock lags by one window at the most, so `graceSeconds` belongs in seconds
and `idleTtl` far above it. And whoever steals a spent secret and presents it inside the window
receives the successor, the same the owner holds, because the server cannot tell the two apart: it is
worth what a stolen current secret is worth. After the window the first of the two to renew spends it,
and the next renewal of the other is a reuse, which closes the session (§9.3).

### 9.3 Reuse detection

A spent secret that arrives **outside** the window is a credential nobody should hold any more. The
server cannot tell which of the two holders is the thief, so it does not try: the whole session is
revoked with the reason written in the row, a warning is logged, and the answer is
`401 SESSION_REUSE_DETECTED`. The legitimate user logs in again; the thief gets nothing.

**It holds for every generation, not only for the last one.** The row remembers two hashes, the
current and the previous. An older secret matches neither, and its tag is what recognises it:
`HMAC-SHA256(key, sid + '.' + random)`, compared in constant time. When no hash matches, a tag that
verifies proves the server minted that secret for the session it names, so it is one of its spent
secrets and the session is revoked. A tag that does not verify revokes nothing: a `sid` is not a
secret (`GET /auth/sessions` lists it), and knowing one must not be enough to end somebody's
session.

The key is derived from `JWT_SECRET` with HKDF under a label of its own, so there is no other secret
to configure. **Rotating `JWT_SECRET`** makes the tags already issued unverifiable. The sessions go
on renewing, because a renewal matches a hash, and the next one mints a tag under the new key. The
previous generation is still recognised, by its hash. Older secrets issued before the rotation
answer `REFRESH_REQUIRED` and close nothing.

Everything else the renewal refuses (an unknown secret, an expired session, a revoked one) answers
the same `401 REFRESH_REQUIRED`. They are one actionable fact, "log in again", and telling them
apart tells whoever holds a stolen credential which of the three it is.

### 9.4 Two clocks

Each row carries inactivity and an absolute lifetime, and a renewal moves only the first, never
past the second. One clock alone is the wrong answer in either direction: a deadline that always
moves forward is a session that never ends, and a fixed one throws out someone in the middle of
their work. The values come from the `sessions` block (`docs/CONFIGURATION_V5.md` §4), 30 and 180
days by default.

The row is **read** at every request that carries a session token, by its unique `sid`, and
**written** only at renewal. The read is what makes a logout a logout: a session closed or run out
answers 401 `SESSION_ENDED` at the next request, whoever holds a copy of the access token and however
long its signature still lasts. On a public route the request goes on as anonymous, and in cookie mode
the cookies of the plane are cleared. The row is not written there, because touching `last_used_at` on
every request would make one row of every active session the hottest and most contended row in the
container.

Three credentials carry no `sid` and are decided by a row of their own, read at every request too: an
integration token, an impersonation, and the token of a deployment without the registry, where only
the account is read and the token lasts until it expires.

### 9.5 Revocation, at three levels

| Level | How | What it ends | When it is the right one |
|---|---|---|---|
| one session | `POST /auth/logout`, or `DELETE /auth/sessions/:id` with a `sid` read from `GET /auth/sessions` | that one session, by `sid` | the everyday case: this device now, or a device left logged in somewhere else |
| every session of a subject | `POST /auth/invalidate-tokens`, a password change, a password reset by email or by an administrator | every live row of that `external_id`, each with a reason | "log me out everywhere", a password somebody else may know, a support call |
| the identity itself | the same operations, immediately after | rotates `external_id`, so every access token already signed for it stops resolving | a compromised account |

A password change spares one session, the one it is asked from: its row moves to the new
`external_id` and the answer carries a new access token (`docs/API_V5.md` §2.3). A reset spares none.

The new password, the end of the sessions, the new `external_id` and the end of the logins in progress
(docs/AUTH_FLOW_V5.md §5.4) are one transaction, the user manager's `within`: a failure in between
leaves the old password and every session as they were. A custom manager without `within` gets the
other order, the sessions first and the password after, so a failure in between signs everybody out
and leaves nobody inside.

The first level is a surface of its own, on both planes (`docs/API_V5.md` §2.4): a caller lists
its own sessions and closes one by `sid`. Two rules make that safe to expose. A `sid` is a handle
and not an authorisation, so ownership is checked by looking it up among the caller's own rows,
and a session belonging to somebody else answers the same 404 as one that never existed, which is
what keeps the identifier from becoming an oracle. And the rows handed out carry no secret and no
hash: `sid`, the two clocks, `ip` and `userAgent` are what a device list needs, and nothing there
can renew anything.

The order of the last two is not cosmetic. The sessions are closed **first**, by name, so the
registry records when each one ended and why; rotating the identity first would leave the rows
keyed to an `external_id` nobody carries any more, live until their own expiry and pointing at
nothing. The hammer stays available because a compromised account really needs it, but it stops
being the only tool and stops being the routine: `external_id` is a public identifier, serialised
in responses and stored by integrations, and using it as a session seal breaks references that
have nothing to do with the session.

### 9.6 Without a registry there is no renewal

The registry is on wherever a data layer is injected. Where there is none, the renewal routes
answer `404` instead of pretending: a refresh credential nobody can consume is a credential that
never expires, and shipping that under the name of a session would be the worse of the two
failures. `JWT_REFRESH=false` keeps its old meaning and turns renewal off deliberately, for a
deployment that wants the session to end with the access token. The listing and the closing of
sessions answer `404` under the same three conditions, because without a registry there is
nothing to list and nothing to close.

### 9.7 What removes a dead row

Expiry is a comparison, not a deletion: a session past either clock is refused from that moment
on, whatever is still written in the container. Removing the rows is separate housekeeping, and it
happens in three places. Where the scheduler is on, the built-in `retention` job does it every hour
(docs/CONFIGURATION_V5.md §4). The renewal purges opportunistically, on roughly one call in fifty, so a
deployment that never runs anything by hand does not grow the table for ever; the work is awaited
rather than fired and forgotten, because the container is released once the handler has settled and
the response is over, and a query outliving both would run on a container that may be closed. A
failure there is logged and never charged to the renewal, which has a user waiting. An operator can
also ask for it: `npx volcanic sessions --purge`, and `--tenants` to pass over every active
container as well as the control plane. The command does nothing unless `--purge` is spelled out, because deleting rows
is the only thing it does.

What is removed is what no renewal could use any more, which means a clock has run out. **Revoking
a session does not delete it**: the row keeps its moment and its reason and goes only when it
expires on its own, so "when did this session end, and why" outlives the ending itself rather than
disappearing with it.

---

## 10. Second factor and single sign-on

How a subject proves who it is is the business of the login flow (docs/AUTH_FLOW_V5.md); four of
its rules are authorization rules and are stated here.

**The MFA policy is a floor the configuration cannot lower.** Under `MANDATORY` the flow engine
demands a second factor of every login on that plane, whatever `authFlows.ts` says, and enrols a
subject that has none inside the login (docs/AUTH_FLOW_V5.md §8.2). The policy of each plane and
tenant is the one of docs/SECURITY_MFA.md. The methods a login satisfied are written on the session
row (`auth_methods`), so "this session was opened without a second factor" stays a fact that can be
read later.

**A provider's second factor counts only where the deployment trusts it.** An OIDC login satisfies
the pseudo-method `idp-mfa` only when its provider is declared with `mfa: { trust: 'amr' | 'acr',
values }` and the ID token carries one of the values. By default it does not count: `amr` and `acr`
are a third party's claims, and a misconfigured provider must not lower the floor.

**A provider login never mints an administrator.** Just-in-time provisioning exists on the tenant
plane only, its roles can never include `admin` (checked when the provider is written and again at
the login), and it obeys the tenant's account creation mode (docs/API_V5.md §2.5). On the control
plane there is none: platform identities are provisioned. Linking by address is opt-in per provider
and limited to its `emailDomains` (docs/AUTH_FLOW_V5.md §7).

**A tenant's identity providers belong to the platform.** They are rows of the control plane,
written with the `tenants` capability (reading them too: they describe the customer's IdP, which a
read-only oversight role does not need), with the client secret encrypted and never returned. A
tenant's administrator cannot add a provider to its own tenant: an SSO configuration that lets
people in is a decision of whoever runs the platform.

**An operation that outlives the session asks for a fresh proof.** A route declared with
`freshAuth: true`, top-level like `requireCapability`, answers only to a session whose `auth_time`
falls within `STEP_UP_MAX_AGE` seconds (300 by default). The check runs after the role gate and
reads the signed claim, no query; a stale session gets 403 `STEP_UP_REQUIRED` with `maxAge`, and a
credential no step-up can make fresh (an impersonation, an integration token, a token without
`sid`) gets 403 `STEP_UP_NOT_AVAILABLE`. The boot refuses `freshAuth` on a route that needs no
authentication: `roles: []` alone is public, `roles: []` with `global.isAuthenticated` is not. The
framework marks impersonation, the factor management routes, the export and download routes of
both planes (§4) and the token routes of both planes that give, widen or bring back a credential
(create, update, reissue, unblock, at `/token` and at `/system/tokens`; block and removal stay
unmarked, so an access is taken away at once), and by the same rule the routes that create a
system user, change one, unblock one or reset its second factor (`/system/users`), and those that give
somebody else's account a credential (`/users/:id/password/reset`, `/users/:id/mfa/reset`, `POST
/users/:id/identities`), so no token reaches them; the flow
that makes a session fresh again is docs/AUTH_FLOW_V5.md §8.5.

```typescript
{
  method: 'POST',
  path: '/:id/transfer-ownership',
  handler: 'account.transferOwnership',
  roles: [roles.admin],
  freshAuth: true // 403 STEP_UP_REQUIRED unless the person proved to be there in the last 5 minutes
}
```

