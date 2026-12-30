# HTTP API (v5)

> **Status: specification. Implement exactly this.**
> Target: `@volcanicminds/backend` v5. It is the route inventory the framework ships; a consumer
> adds its own on top. Scope, roles and capabilities follow `docs/AUTHORIZATION_V5.md`; query
> parameters follow `docs/MAGIC_QUERY_V5.md`.
> Legend: **scope** is `tenant` (default) or `control`; **auth** is `public` (no token),
> `authenticated` (any valid token of that scope), or a capability name.

## 1. Map of the surface

| Group | Scope | What it is |
|---|---|---|
| `/auth/*` | tenant | authentication of application users |
| `/users/*` | tenant | user management inside a tenant |
| `/settings/*` | tenant | choices of the tenant's administrator, inside what the platform allows (§2.5) |
| `/token/*` | tenant | machine credentials inside a tenant |
| `/governance-log/*` | tenant | what was done to the tenant's integration tokens, read by its administrator (§4) |
| `/change-log/*` | tenant | what the tracked routes changed, by whom and when (§4) |
| `/notices/*` | tenant | what the packages tell the tenant's administrators, and which notices each has seen (§4, §5.2) |
| `/exports/*` | tenant | the tenant administrator's copy of the tenant's data, mounted only with tenants (§4.1) |
| `/health`, `/health/ready` | control | liveness and readiness (§7) |
| `/admin/manifest` | tenant | description of the manageable API, for a customer's console |
| `/system/manifest` | control | description of the manageable API, for the platform console |
| `/system/auth/*` | control | authentication of platform administrators |
| `/system/users/*` | control | management of platform administrators |
| `/system/tokens/*` | control | machine credentials of the platform, managed by the superuser (§5) |
| `/system/notices/*` | control | what the packages tell the platform's administrators, and which notices each has seen (§5.2) |
| `/tenants/*` | control | the tenant registry and container life cycle |

**`/tool/*` does not exist in v5.** Its only route, `POST /tool/synchronize-schemas`, rebuilt a
schema from entity metadata; that is incompatible with versioned migrations and is
removed with no replacement.

---

## 2. `/auth` (tenant scope)

| Method | Path | Auth | Notes |
|---|---|---|---|
| POST | `/auth/register` | public | follows the tenant's account creation mode (§2.5): 403 `REGISTRATION_CLOSED` under `invite`, a waiting account under `approval`. Creates `confirmed: false` and the role `public`, always: no field of the body gives a role. Rate limited |
| POST | `/auth/unregister` | authenticated, `freshAuth` | no body: the account is the caller's. It is blocked, its tokens stop at the next request and, in cookie mode, the session cookies are cleared. 403 for the founder (`Cannot unregister the sovereign admin`) and for the last admin who can sign in (`Cannot unregister the last admin`). Rate limited |
| GET | `/auth/flow/options` | public | the identifiers of the plane, the provider keys of `oidc`, the account creation mode. Writes nothing. 60/min per IP |
| POST | `/auth/flow/start` | public | the login (§2.6): runs the identifier named by `method`. **200** with the session, or **202** with the next stage. Rate limited like the other credential routes. The session travels as before: in cookie mode, the default, it is written into `auth_token` and `refresh_token` and the body carries `token: null`, `refreshToken: null` (MIGRATION §24) |
| POST | `/auth/flow/step-up` | authenticated | confirms the session of the request with a fresh proof (§2.6): same body and answers as `start`, but the 200 is `{ token, authenticatedAt, maxAge }`, a new access token with the same `sid`, and no new session. Rate limited like `start` |
| POST | `/auth/flow/step` | flow credential | answers the current stage, or starts an in-flow enrolment with `action: 'enrol'`. 200 or 202. 10/min per IP |
| POST | `/auth/flow/challenge` | flow credential | sends the code of a method of the current stage again, within the ceilings of the flow. 5/min per IP |
| POST | `/auth/flow/cancel` | public | ends the flow of the credential, if there is one; always 200 |
| GET | `/auth/flow/return/:method` | public (flow `state`) | the browser's return from a provider: records the answer in the flow and redirects 303 to the plane's `returnUrl`, with a one-time `returnCode` in the fragment that the next `step` must send (docs/AUTH_FLOW_V5.md §5.5). Issues nothing. The tenant comes from the `state` (§2.2). 20/min per IP |
| GET | `/auth/identities` | authenticated | the provider accounts linked to the caller |
| DELETE | `/auth/identities/:id` | authenticated | unlinks one of them; one of somebody else answers 404 |
| POST | `/auth/logout` | authenticated | **revokes the session row** of the presenting token, then clears the cookies (§2.3) |
| POST | `/auth/refresh-token` | public (valid refresh credential) | rotates the session: §2.3. **Verifies the routing segment** against the resolved tenant. 60/min per IP |
| POST | `/auth/invalidate-tokens` | authenticated | revokes **every** session of the user, then rotates `external_id` |
| GET | `/auth/sessions` | authenticated | where this account is logged in, with the current session marked (§2.4) |
| DELETE | `/auth/sessions/:id` | authenticated | closes one session of the caller; somebody else's answers **404** (§2.4) |
| POST | `/auth/validate-password` | public | |
| POST | `/auth/change-password` | authenticated | rate limited; answers `{ ok, token, refreshToken }` and ends every other session (§2.3) |
| POST | `/auth/confirm-email` | public | spends the `confirmationToken` minted with every account created unconfirmed (§2.5). Rate limited |
| POST | `/auth/resend-confirmation` | public | body `{ email }`: another `confirmationToken` for an account that waits for one (§2.5). Rate limited. 200 for every well-formed address |
| POST | `/auth/forgot-password` | public | rate limited. Always 200 |
| POST | `/auth/reset-password` | public | rate limited |
| POST | `/auth/mfa/setup` | authenticated, fresh | account management, with a complete session proven in the last `STEP_UP_MAX_AGE` seconds (§2.6). 409 `MFA_ALREADY_ENABLED` when a factor is already active: replacing one goes through disable |
| POST | `/auth/mfa/enable` | authenticated, fresh | body `{ token }`, the first code of the secret `setup` left on the server; 400 `MFA_SETUP_EXPIRED` ten minutes after it, or with no setup. Rate limited 10/60s; 409 `MFA_ALREADY_ENABLED` as above. Answers `defaultResponse` and **issues no session**: the enrolment a `MANDATORY` policy forces happens inside the flow (§2.6) |
| POST | `/auth/mfa/disable` | authenticated, fresh | only where the policy lets a subject remove its own factor (`OPTIONAL`) |

**Removed in 5.0**: the one-shot login route and the separate MFA verification route, with the
five-minute temporary token that connected them. The login is `/auth/flow/*`, and a JWT carrying a
`role` claim is refused on every route with 401 (docs/MIGRATION_V4_V5.md §29 lists the old paths).

### 2.1 Uniform failure messages

`POST /auth/flow/start` with `password` and `POST /auth/register` answer with **one** message for
every rejection that happens before a successful password verification, on both planes:

| Situation | v4 response | v5 response |
|---|---|---|
| unknown email | `Invalid user` | `AUTH_INVALID_CREDENTIALS`, 401 |
| wrong password | `Wrong credentials` | `AUTH_INVALID_CREDENTIALS`, 401 |
| unconfirmed user | `User email unconfirmed` | `AUTH_INVALID_CREDENTIALS`, 401 |
| blocked user | `User blocked` | `AUTH_INVALID_CREDENTIALS`, 401 |
| account waiting for approval (§2.5) | did not exist | `AUTH_INVALID_CREDENTIALS`, 401 |
| email already registered | `Email already registered` | 200 with the same body as a successful registration, and no account created; every answer of `/auth/register` leaves after `AUTH_REGISTER_MIN_TIME`, so the time does not tell the two apart either |
| username already registered | 500 | 200 as above: the account is created **without** a username, which the answer does not say, and its owner picks another with `PUT /users/me` |
| password expired | `Password is expired` | `PASSWORD_TO_BE_CHANGED`, 403 — **stays distinct**, because it happens *after* the password verified |

The routes that take a secret outside the login (`change-password`, `confirm-email`,
`reset-password`) answer 403 `Wrong credentials` to a wrong secret and to a blocked account alike.
On success they answer `{ ok: true }`, as `invalidate-tokens` does, and never the user's row. The old
password of `change-password` is checked at the pace of a login, so it can answer 429
`AUTH_TOO_MANY_ATTEMPTS` with `retryAt` and `Retry-After` too (docs/AUTH_FLOW_V5.md §2.2).

A new password that the rule refuses is a 400: `Password not valid` (`New password not valid` on a
change), followed by `: longer than 72 bytes` when that is the reason. The rule is one for the whole
framework: 8 characters or more, with an upper case letter, a lower case letter, a digit and a
special character, and at most 72 bytes in UTF-8, because bcrypt ignores what follows. Spaces and
letters of any alphabet are accepted.

The real cause is written to the log with a distinct internal code (`AUTH_UNKNOWN_EMAIL`,
`AUTH_BAD_PASSWORD`, `AUTH_UNCONFIRMED`, `AUTH_BLOCKED`, `AUTH_PENDING_APPROVAL`) and the `id` of the
account, when there is one. The address that was typed is never in the log.

### 2.2 Tenant resolution for these routes

They are the only routes where the tenant **cannot** come from a token, so it comes from the
resolver: header or subdomain, whichever is configured, never both. If no tenant is
resolved and tenancy is enabled, the response is 400 `TENANT_REQUIRED`.

The return from a provider is the one exception: a navigation from another site carries neither a
token nor, with the header resolver, a header. Its tenant comes from the flow `state` the protocol
gives back (`st1.<routing>.<secret>`), an address checked against a live flow row and not a
declaration believed; a subdomain or header that disagrees answers 403 `TENANT_MISMATCH`, and a
return with no `state` answers 400 `FLOW_REQUIRED`.

### 2.3 Renewal, logout and revocation

The refresh token is not a JWT: it is an opaque credential, `vs1.<routing>.<sid>.<secret>`,
backed by a row in the `session` table of the subject's container. The mechanism and the reasons
are in `docs/AUTHORIZATION_V5.md` §9; what a client has to know is here.

**The request.** In cookie mode the body is empty and the credential is read from the
`refresh_token` cookie, which the browser sends only to this path. In bearer mode the body is
`{ refreshToken }` and nothing else: the access token is no longer part of the request, because
everything the old bearer renewal checked by comparing two JWTs (same subject, same tenant, issued
recently enough) is a property of the row, which names one subject, lives in one container and
carries its own clocks.

**The answer.** `200` with `{ token, refreshToken }` in bearer mode, both of them new and both
declared by the response schema, so both really reach the client: **a renewal rotates the
credential**, and a client must store what it receives and present that next time. In cookie mode
both fields are `null` and the two cookies are rewritten.

**Renewals that meet are answered alike.** The session rotates once in `SESSION_GRACE_SECONDS`, and
every other renewal in that window, several tabs together or a client whose answer was lost on the
way, gets the same credential the first one got. So a client always stores the `refreshToken` of the
answer, whatever it asked with. `refreshToken: null` next to a `token`, in bearer mode, means "keep the
one you hold": it happens only when `JWT_SECRET` was changed inside that window.

**The refusals**, all of them on both planes:

| Code | Status | When |
|---|---|---|
| `REFRESH_REQUIRED` | 401 | no credential on the request, or one that is malformed, unknown, expired or revoked. Deliberately one answer for all of them |
| `SESSION_REUSE_DETECTED` | 401 | a spent credential of this session, of any age, came back outside the grace window. **The whole session is revoked** and the reason is written in the row |
| `TENANT_MISMATCH` | 403 | the routing segment names a tenant other than the one the request resolved to |
| `SCOPE_MISMATCH` | 403 | a tenant session presented to the control plane's renewal, or the reverse |
| `NOT_FOUND` | 404 | this deployment keeps no session registry, or `JWT_REFRESH=false`. There is no renewal to offer, and saying so is honest |

**Logout ends the session, not the browser's memory of it.** `POST /auth/logout` revokes the row
named by the `sid` claim of the presenting token before clearing the cookies. In v4 it cleared the
cookies only, so whoever had copied the refresh cookie kept renewing after the user believed they
were out. The signature of that token is verified and its expiry is not: a token this server did
not sign names nobody's session, and one that has expired still means its own. In cookie mode the
access cookie lives as long as the session, longer than the token inside it, so a logout after a night
of inactivity still names what to close; everywhere else an expired token in the cookie counts as no
token. The answer is 200 in every case, and the access log gets a row only when a session was really
closed. The platform's logout is the same code.

**`/auth/invalidate-tokens` is the level above**: it revokes every live session of the user and
then rotates `external_id`, in that order. The second act is the emergency one, and it also
invalidates every access token already signed, at the cost of changing a public identifier that
integrations may have stored. The identities linked at a provider follow the new identifier, and the
logins and step-ups in progress end with the sessions (docs/AUTH_FLOW_V5.md §5.4).

**A new password does the same**, because the old one may be in somebody else's hands: a reset by
email (`/auth/reset-password`) and one by an administrator (`POST /users/:id/password/reset`) end
every session of the account. `/auth/change-password` ends all the others and keeps the one it is
called from, with new credentials, because a copy of the old ones may be in somebody else's hands too:
its answer is `{ ok, token, refreshToken }`. In bearer mode **the client must store both in place of the
ones it has**: the old refresh token renews nothing. `refreshToken` is `null` in a deployment without a
registry. In cookie mode both are `null` and the cookies are rewritten. An impersonation has no session
to carry on: the answer still says `ok: true`, and with no `token` in bearer mode the client goes back to
the login. The password and the sessions change
together: a failure between the two leaves both as they were (docs/AUTHORIZATION_V5.md §9.5).

**A change of password loses to a reset that lands while it runs.** It writes only over the password it
checked, on an account that is neither blocked nor deleted; otherwise nothing changes and it answers as
for a wrong old password.

**A block ends the sessions for good, on both planes.** It renews the identifier and closes every session
with the reason `blocked`: an unblock brings back the account, not the sessions and tokens of before.

**What was mailed ends with what it was mailed for.** A new identifier (a change of password,
`/auth/invalidate-tokens`, a block, a login with `reset_external_id_on_login`) clears a pending reset
code, and leaves the confirmation token alone. A new address clears both, and an account not confirmed yet
asks for another token with `POST /auth/resend-confirmation`; the same address saved again clears nothing.
The new address keeps the confirmed state of the account, because the administrator who writes it vouches
for it.

**`/auth/forgot-password` makes one token a minute for an address, and five good at once.** Past either
limit no other is made and `global.postForgotPassword` finds none to deliver. The answer is the same
either way. A new token ends none of those mailed before: each lasts until its own deadline, so whoever
knows an address cannot take away the link its owner is about to open. The first one spent ends them
all. A request by an administrator always gets a new one, in place of the oldest past five. Deliver the token to the address
the account holds, read with the same lookup, never to the one in the request: the two can be written
differently. An `email` that is not valid answers 400, with a `username` beside it too.

**A cookie left behind does not close a public route.** On a public route a cookie that names nobody, or
somebody who may not act, or an impersonation that has ended, does not count and the request goes on as
anonymous, so a browser whose session was closed signs in at the first attempt. An `Authorization` header
keeps its refusal, and so does every route that is not public. The cookies are cleared once their session
has ended. While it goes on they stay: a request sent just before a change of password carries the old
identifier, and must not take away the cookies the change has written.

**A renewal does not undo a logout.** In both modes it reads the session again before it answers, and one
that ended meanwhile gets 401, no tokens and no cookies.

**A closed session ends its access token too.** After a logout, the closing of one session or the end of
its time, a request with the access token of that session gets 401 `SESSION_ENDED`; on a public route it
goes on as anonymous. The other sessions of the account are not touched.

### 2.4 Listing and closing sessions

With the session registry, "where am I logged in" is a question with an answer, and the framework
answers it so that no consuming project has to.

`GET /auth/sessions` returns the caller's own live sessions, one object each: `sid`, `current`,
`createdAt`, `lastUsedAt`, `idleExpiresAt`, `absoluteExpiresAt`, `ip` and `userAgent`. `current`
is true for the session the request itself arrived on, so a console can label "this device"
without comparing anything it holds. No secret and no hash leaves the process: the only handle a
client is given is the `sid`, which is also what it sends back to close one.

`DELETE /auth/sessions/:id` closes one. Ownership is decided by looking the `sid` up among the
caller's own sessions and never by trusting the path, and a session belonging to somebody else
answers the **same 404** as one that does not exist. Distinguishing the two would turn the
identifier into an oracle for "is this a live session somewhere on this deployment". Closing the
session the call is made from is a logout, so the cookies are cleared with it.

Both routes need an authenticated caller and both answer `404 NOT_FOUND` wherever the deployment
keeps no registry (no data layer, `sessions.enabled: false`, or `JWT_REFRESH=false`), for the same
reason the renewal does: there is nothing to list and nothing to close.

### 2.5 Who may create an account

Three modes, from the most closed: `invite` (accounts are created by an administrator, or by the
just-in-time provisioning of a provider that lists `emailDomains`), `approval` (self-registration,
then an administrator approves the account) and `open` (self-registration). Two levels decide which
one applies, each writing its own data:

- **the platform decides the set** a tenant may choose from. For every tenant with
  `PUT /system/account-creation` (§5), or, without a stored rule, the deployment's
  `accountCreation` (docs/CONFIGURATION_V5.md). For one tenant with `config.account_creation` on
  its registry row (§6.1), which **replaces** the global set for that tenant;
- **the tenant's administrator picks one mode** inside the set:

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/settings/account-creation` | role `admin` | `{ allowed, allowedFrom, default, choice, mode }`: the set and who wrote it, the global default, what this tenant chose and what applies |
| PUT | `/settings/account-creation` | role `admin` | body `{ mode }`. A mode outside the set is 403 `ACCOUNT_CREATION_NOT_ALLOWED`; 503 `SETTINGS_NOT_AVAILABLE` in a build without the settings table |

What applies is the tenant's choice while it is in the set, otherwise the global default while
that is in the set, otherwise the most closed mode of the set: a set narrowed after the choice
takes effect at once and never opens more than it allows. `GET /auth/flow/options` carries the
mode as `accountCreation`, so a client knows whether to show a registration and what to say
after it.

It governs both doors. `POST /auth/register` answers 403 `REGISTRATION_CLOSED` under `invite`
(the rule of the tenant, the same for every address); under `approval` it creates the account with
`approved: false` and writes `account.pending` in the access log. The just-in-time provisioning of
a provider (`docs/AUTH_FLOW_V5.md` §7) under `invite` creates accounts only for an address in the
provider's `emailDomains`; under `approval` it creates a waiting account, already linked, and the
login answers `ACCOUNT_PENDING_APPROVAL` until the approval: a distinct code there, because the
provider has just authenticated the person who owns the account. A password or `email-otp` login
of a waiting account gets the uniform answer of §2.1. Administrators list the waiting accounts with
`GET /users?approved=false` and approve them with `POST /users/:id/approve` (§3), which writes
`account.approved`.

Confirming the address is separate from approval. Every account created unconfirmed gets a
`confirmationToken`, and `POST /auth/register` hands it to the `global.postAuth` middleware as
`req.confirmationToken`, never in the response: the consumer overrides that middleware to deliver
it (for example a link that calls `POST /auth/confirm-email` with `{ code }`), as it does for the
reset token of `forgot-password`. A registration on a taken address leaves it unset, so deliver
after the response, or the two differ in latency.

Both tokens exist in clear only there: the row keeps their deadline and their SHA-256, so a copy of the database
confirms no address and resets no password. Each works once and for a time, `CONFIRMATION_TOKEN_TTL`
(a day) and `RESET_PASSWORD_TOKEN_TTL` (an hour); after that the answer is 403.

**A confirmation token that expired, or a mail that never arrived, is asked again** with
`POST /auth/resend-confirmation` and `{ email }`. The answer is `{ ok: true }` for every address. An
account that exists, is not confirmed and is not blocked gets a new token beside those still good, and
it reaches the project as the first did: `req.confirmationToken` in `global.postAuth`, set only
when there is something to deliver, to the address in `req.data().email`. An account gets one token a
minute at the most and five good at once, the one of its creation included; past either limit nothing is
minted and the answer does not say so. The first one used confirms the address and ends the others. An administrator can still confirm the account by hand.

### 2.6 The login flow

A login is a sequence of stages, specified in full in docs/AUTH_FLOW_V5.md; this is what a client
needs. `POST /auth/flow/start { method, ...fields }` runs an identifier (`password` with `email` and
`password`, `email-otp` with `email`, `oidc` with `provider` and an optional `returnTo` path).
The answer is either **200** with the session body above, or **202**:

```json
{ "flow": "vf1....", "expiresAt": "...", "stage": { "options": [{ "id": "totp", "kind": "verifier" }] } }
```

The client answers with `POST /auth/flow/step { method, ...fields }` (for example `{ method:
'totp', code }`) until a 200 arrives. `flow` is the flow credential in bearer mode, sent back as the
`flow` field of the body, **never** in `Authorization`; in cookie mode it is `null` and the
credential travels in the `auth_flow` cookie (path `/auth/flow`). An option may carry `challenge`
(a code was sent: channel, masked destination, expiry, next send), `enrol` (`true`, then the setup
after `action: 'enrol'`) or `action` (`{ type: 'redirect', url }` for a provider). Codes and
identifiers only: the labels are the console's.

**Step-up.** A route declared `freshAuth` (docs/AUTHORIZATION_V5.md §10) answers 403
`STEP_UP_REQUIRED` with `maxAge` to a session whose person has not proved to be there in the last
`STEP_UP_MAX_AGE` seconds (300). The client then sends `POST /auth/flow/step-up` with the session
and the same body as `start`, follows the 202s through `step` as in a login, and on 200 repeats the
request with the new token (in cookie mode the access cookie is already replaced). The subject must
be the session's own. An impersonation or integration token, or a session closed meanwhile, gets
403 `STEP_UP_NOT_AVAILABLE`: only a new login helps. docs/AUTH_FLOW_V5.md §8.5.

The refusals of a flow, with `remaining` and `retryAt` in the body where they apply:

| Code | Status | When |
|---|---|---|
| `AUTH_INVALID_CREDENTIALS` | 401 | the identifier failed, uniformly (§2.1) |
| `AUTH_TOO_MANY_ATTEMPTS` | 429 | too many passwords already wait their turn on this address; `retryAt` and `Retry-After` say when |
| `AUTH_INPUT_INVALID` | 400 | a malformed address, password or `returnTo` |
| `FLOW_REQUIRED` | 401 | no live flow on the request: missing, unknown, retired, or lost a race |
| `FLOW_EXPIRED` | 401 | the flow outlived `AUTH_FLOW_TTL` (600 s) |
| `FLOW_METHOD_NOT_ALLOWED` | 403 | the method is not offered at this point |
| `FLOW_CODE_INVALID` / `FLOW_CODE_EXPIRED` | 401 | a wrong code, the `returnCode` of a provider login included (`remaining` left) / an expired or used one |
| `FLOW_ATTEMPTS_EXHAUSTED` | 401 | five wrong codes: the flow ends, the account is not locked. With a `retryAt`, the subject reached 10 wrong codes in 15 minutes or 50 in 24 hours across flows, and a new flow accepts no code before then |
| `FLOW_SEND_LIMIT` | 429 | a send over the ceiling of the flow (3) or of the subject (5 in 15 min, 20 a day, counted apart for the codes asked by address and for those after a proven factor) |
| `FLOW_ENROLMENT_REFUSED` | 403 | the stage demands an enrolment the policy does not allow |
| `AUTH_FLOW_NOT_AVAILABLE` | 503 | a second step in a build with no flow store |
| `TENANT_MISMATCH` | 403 | the credential belongs to another tenant |
| `IDP_UNKNOWN_PROVIDER`, `IDP_UNAVAILABLE`, `IDP_RETURN_PENDING`, `IDP_IDENTITY_NOT_LINKED`, `ACCOUNT_PENDING_APPROVAL` | 400, 502, 409, 403, 403 | provider logins (docs/AUTH_FLOW_V5.md §7) |
| `STEP_UP_NOT_AVAILABLE` | 403 | a step-up for a credential that cannot be confirmed, or for a session closed meanwhile |

---

## 3. `/users` (tenant scope)

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/users` | capability `users` | Magic Query |
| GET | `/users/count` | capability `users` | |
| GET | `/users/:id` | capability `users` | |
| POST | `/users` | capability `users` | the only route, with `PUT /users/:id`, that writes `attributes` (docs/SCHEMA_V5.md §2.1). `email` is required: 400 `Email not valid`, 409 `EMAIL_ALREADY_REGISTERED` when an account holds it in any case. `username` is optional, 409 `USERNAME_ALREADY_REGISTERED` when it is taken; an empty one is none. `password` is optional: a supplied one follows the password rule (§2.1), a missing one becomes a random secret nobody knows and the person sets theirs through `forgot-password` |
| PUT | `/users/:id` | capability `users` | writes `username`, `email`, `confirmed`, `roles` and `attributes`, and ignores any other field: a block, an approval, a password and a second factor have routes of their own. `version`, when sent, is the one the row had when it was read: 409 `VERSION_CONFLICT` when somebody changed it meanwhile, and nothing is written. Without it the last write wins. `attributes` replaces the whole map. A new `email` and `username` are checked as on a creation; a new address keeps `confirmed` as it is, since an administrator vouches for it, and ends the codes mailed to the one before. `confirmedAt` follows `confirmed` |
| DELETE | `/users/:id` | capability `users` | soft delete. An unknown id answers 404 `NOT_FOUND`, as on every route of this table that names one |
| POST | `/users/:id/block` | capability `users` | rotates the `externalId`, so the tokens already issued stop at the next request |
| POST | `/users/:id/unblock` | capability `users` | |
| POST | `/users/:id/approve` | capability `users` | ends the wait of an account created under `approval` (§2.5); 409 `USER_NOT_PENDING` when it was not waiting |
| POST | `/users/:id/mfa/reset` | capability `users`, `freshAuth` | an `admin` only, whatever the capability |
| POST | `/users/:id/password/reset` | capability `users`, `freshAuth` | an `admin` only, and 404 unless `options.allow_admin_change_password_users` is on |
| GET | `/users/:id/identities` | capability `users` | the provider accounts linked to a user (docs/AUTH_FLOW_V5.md §7) |
| POST | `/users/:id/identities` | capability `users`, `freshAuth` | links one: `{ provider, issuer, subject }`, never an address alone |
| DELETE | `/users/:id/identities/:linkId` | capability `users` | |
| GET | `/users/me` | authenticated | |
| PUT | `/users/me` | authenticated | `username` only, 409 `USERNAME_ALREADY_REGISTERED` when it is taken: roles and attributes are an administrator's to write |
| GET | `/users/roles` | authenticated | the role catalogue of the **current scope** |
| GET | `/users/is-admin` | authenticated | answers for the current scope: a tenant admin is not a platform admin |

Every route that writes somebody's account, the identity links included, refuses four things. With 403,
a caller who is not an admin acting on an admin, what the founder accepts from nobody or only from
itself (docs/AUTHORIZATION_MODEL.md §6.4), and what nobody does while impersonating
(`NOT_WHILE_IMPERSONATING`, docs/AUTHORIZATION_V5.md §6). With 409 `LAST_ADMIN`, a change that would
leave nobody who holds `admin` and can sign in; `POST /auth/unregister` answers the same.

**A write takes its values from the body.** A key of the query string never becomes one, on any route
of the framework, so a link cannot carry a change.

---

## 4. `/token` (tenant scope)

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/token` | capability `tokens` | |
| GET | `/token/count` | capability `tokens` | |
| GET | `/token/:id` | capability `tokens` | |
| POST | `/token` | capability `tokens`, `freshAuth` | `expiresAt` is required in the body: a future date, or an explicit `null` for no expiry; a past or unreadable date is 400 `TOKEN_EXPIRY_INVALID`. The bearer carries the same expiry as `exp`, and a `null` one has none, whatever `JWT_EXPIRES_IN` says. It carries `typ: 'integration'`, the label that has it looked up among the tokens and read from the `Authorization` header only (docs/AUTHORIZATION_V5.md §5). Under tenants it carries `tid`, the tenant it was created in: no header is needed, and one naming another tenant is 403 `TENANT_MISMATCH`. The `admin` role, asked by whoever does not hold it, is 403 `TOKEN_ROLE_FORBIDDEN`. Answers with the row and `token`, the bearer: shown here once and never stored (MIGRATION §33) |
| PUT | `/token/:id` | capability `tokens`, `freshAuth` | 403 `TOKEN_ROLE_FORBIDDEN` on a token that carries `admin`, for a caller who is not one; the removal, the block and the unblock answer the same. It changes `name`, `description` and `roles`, and nothing else: any other field is dropped, since block, removal, expiry and the bearer have routes of their own. `version` is a condition, as on `PUT /users/:id`: 409 `VERSION_CONFLICT`. The roles follow the rule of a creation: a code the tenant catalogue does not hold is dropped and `public` is always kept |
| DELETE | `/token/:id` | capability `tokens` | a token removed already answers `{ ok: true }` and changes nothing |
| POST | `/token/:id/block` | capability `tokens` | **path changed**: v4 was `/token/block/:id`. 404 for an unknown token |
| POST | `/token/:id/unblock` | capability `tokens`, `freshAuth` | **path changed**: v4 was `/token/unblock/:id`. 404 for an unknown token |
| POST | `/token/:id/pairing-code` | capability `tokens`, `freshAuth` | **opt-in** (`options.tokenPairing.enabled`; off, the route does not exist). A code that a machine exchanges at `/token/pair` for a reissue of the token, so the bearer is never pasted into its configuration: `{ code, expiresAt }`, the code shown once as `XXXX-XXXX-XXXX` (twelve Crockford base32 symbols, 60 bits), valid ten minutes, single use, kept only as its SHA-256. A new code voids the previous one; so do a reissue and a block, so a code issued before them cannot pair once the token is back. Refused as a reissue is: 404 for an unknown or removed token, 403 `TOKEN_ROLE_FORBIDDEN` for a token with the admin role, 409 `TOKEN_EXPIRED`. A blocked token gets a code, and its bearer is refused until the token is unblocked |
| POST | `/token/pair` | public, 10 a minute per address | **opt-in**, as above. Body `{ code, jwk }`: in the code case, dashes and spaces do not count, and O, I, L read as 0, 1, 1; `jwk` is the public half of a key pair the machine generated, Ed25519 (`{ kty: 'OKP', crv: 'Ed25519', x }`) or P-256 (`{ kty: 'EC', crv: 'P-256', x, y }`). A key missing, with a private member, or of another kind is 400 (`FST_ERR_VALIDATION`, or `PAIRING_KEY_INVALID`) and leaves the code unspent. Spends the code, then does what a reissue does: a new `externalId`, so every bearer issued before stops authenticating, and **200** `{ token }` with the new bearer and nothing else. The bearer is **bound to the key** (below, "Tokens bound to a key"): it carries the key's thumbprint as `cnf.jkt` and authenticates only beside a proof that key signed. Without a token the tenant comes from the resolver, header or subdomain, as for `/auth` (§2.2). An unknown, used, voided, expired or malformed code, or one whose token has since expired, been removed or gained the admin role, is always 401 `PAIRING_CODE_INVALID` with the same body; the code is spent either way |
| POST | `/token/:id/reissue` | capability `tokens`, `freshAuth` | a new `externalId`, then a new bearer, shown once: every bearer issued before stops authenticating. Name, roles and expiry stay; an expired token is 409 `TOKEN_EXPIRED`. A token with the admin role is 403 to whoever could not create one |

Every route that changes a token writes one row in the governance log of the container the token
lives in (§5.1, docs/SCHEMA_V5.md §2.10), in the transaction of the change: `token.created`,
`token.updated`, `token.reissued`, `token.pairing_code_issued`, `token.paired`, `token.blocked`,
`token.unblocked`, `token.deleted`. A change
that cannot be written down is not made, and a build without the governance log manager answers
these routes with 503 `GOVERNANCE_LOG_NOT_AVAILABLE`. The row names the token, its roles on a
creation, the fields a change carried and the roles it left, the reason of a block; never a bearer.
Whoever gives a credential, widens it or brings it back confirms first: a session not confirmed in
the last `STEP_UP_MAX_AGE` seconds gets 403 `STEP_UP_REQUIRED` (§2.6), and an integration token or
an impersonation gets `STEP_UP_NOT_AVAILABLE`. Block and removal ask for nothing, so an access is
taken away at once.

### Tokens bound to a key

A bearer delivered by `/token/pair` or `/system/tokens/pair` is bound to the machine's key, as RFC
9449 (DPoP) describes: the private key never leaves the machine, the server keeps nothing of it but
the thumbprint signed into the bearer, and a bearer copied out of a log, a proxy or a backup
authenticates nothing by itself. Each request sends `Authorization: DPoP <token>` and a `DPoP`
header, a proof the key signs for that request alone: a JWT typed `dpop+jwt`, signed `EdDSA` or
`ES256` with the public key in its header, whose claims are `htm` (the method), `htu` (the URL
without query), `iat`, a unique `jti` and `ath` (the base64url SHA-256 of the bearer).

The server compares `htu` on its path alone, since behind a proxy it does not see the origin the
client used. The path must be the one the client called: `COOKIE_PATH_PREFIX`, the prefix a proxy
strips before forwarding (empty without one), followed by the path the server received, both read
by the same URL parser. A proof signed for any other path is refused, a longer one ending with
this path included. `iat`
may sit up to 60 seconds from the server's clock either way, and a `jti` is spent by its first
request until that window closes; the record of spent proofs is per process, so behind several
instances a proof can be replayed once on each of the others within the window.

| Code | Status | When |
|---|---|---|
| `DPOP_REQUIRED` | 401 | a bound bearer under `Bearer` |
| `DPOP_PROOF_INVALID` | 401 | a bound bearer with no proof, or one that is malformed, signed by another key, for another method, URL or bearer, out of the window or used already; and an unbound bearer under `DPoP` |
| `PAIRING_KEY_INVALID` | 400 | `/token/pair` with a key that is not a public Ed25519 or P-256 key |

On a route open to `public` a refused credential counts as none, as any other refused credential
does. A token created with `POST /token` or reissued stays a plain bearer under `Bearer`.

### `/governance-log` (tenant scope, new in v5)

The acts on this tenant's integration tokens, by whom and when. Written by the framework and never
by a client; neither the framework nor the database lets a row be changed or removed.

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/governance-log` | capability `governance-log` | Magic Query over `action`, `actorId`, `actorKind`, `outcome`, `targetId`, `occurredAt`. Only the `token.*` acts, a condition the URL cannot relax: without tenants the operators' rows sit in the same log and are read at `/system/governance-log`. 404 `NOT_FOUND` in a build without the governance log manager |
| GET | `/governance-log/count` | capability `governance-log` | |

### `/change-log` (tenant scope, new in v5)

What the tracked routes changed, by whom and when: the rows the tracker writes in `change_log`
(docs/SCHEMA_V5.md §2.3), in the container the request works on. No route writes or removes one.

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/change-log` | capability `change-log` | Magic Query over `id`, `createdAt`, `status`, `entityName`, `entityId`, `contents`, `userId`, `tokenId`, `impersonationId`. Each row also carries `actor`, the email of the user or the name of the token, `null` when neither wrote or its row is no longer there (a removed account keeps its name); it is resolved when the log is read, so it neither filters nor sorts. 404 `NOT_FOUND` when the tracking manager is not implemented |
| GET | `/change-log/count` | capability `change-log` | |

An entry of `contents` is `{ key, old, new }`: with no `old` the previous value was not captured, and
a sensitive field is `{ key, redacted: true }`. The log holds the values of every tracked entity, so
whoever holds the capability reads them without the roles those entities ask for.

### `/access-log` (tenant scope, new in v5)

The accesses of this tenant's users (`docs/AUTH_FLOW_V5.md` §9): logins, flow steps, second
factors, logouts, session revocations, reuse of a spent refresh credential. Written by the
framework, removed by retention, never by a client. Rows carry the fields of the table and
nothing else: no user agent, no address tried for an unknown subject, never a password, a code or
a token; the IP is truncated to /24 or /48, or absent with `ACCESS_LOG_IP=none`.

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/access-log` | role `admin` | Magic Query over `id`, `occurredAt`, `scope`, `event`, `outcome`, `code`, `subjectId`, `methods`, `provider`, `flowId`, `sid`, `ip`; any other field is `QUERY_UNKNOWN_FIELD`. Only `scope: 'tenant'` rows, a condition the URL cannot relax. 404 `NOT_FOUND` in a build without the table |
| GET | `/access-log/count` | role `admin` | |

### `/notices` (tenant scope, new in v5)

What the packages registered as `noticeSources` tell this tenant's administrators, each notice as
data the console turns into a sentence (§5.2).

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/notices` | capability `notices` | every current notice of the tenant plane for the reader, seen or not, newest first, and the sources that failed: `{ notices, failed }` (§5.2) |
| POST | `/notices/seen` | capability `notices` | body `{ ids }`, 1 to 100 ids as `<source>:<id>`; marks the ones served now and ignores the others. 204 |

### 4.1 `/exports` (tenant scope, new in v5)

The tenant's administrator takes the tenant's data out, in the `client` profile and no other: the
package of §6.3 without the envelope, which is the operator's. The tenant is the one the request
was authenticated in, never a parameter or a field of the body. The routes are mounted only in a
build with tenants; without them the data is the platform's, and its backup the infrastructure's.

| Method | Path | Auth | Notes |
|---|---|---|---|
| POST | `/exports` | role `admin`, `freshAuth` | writes a `client` package of this tenant in the tenant plane's slot (§6.3) and answers as `POST /tenants/:id/exports`. 409 `EXPORT_IN_PROGRESS` while another export of this slot runs; 429 `EXPORT_QUOTA_EXCEEDED` with `Retry-After` past `TENANT_EXPORT_MAX` exports in `TENANT_EXPORT_WINDOW` seconds |
| GET | `/exports` | role `admin` | the `client` packages of this tenant on the server, the newest first, in the shape of `GET /tenants/:id/exports` (§6.3) |
| GET | `/exports/:package` | role `admin`, `freshAuth` | the package as one tar file (§6.3). A package of another tenant, an `operator` package and an unknown name all answer 404 |

On the two routes with `freshAuth`, a session older than `STEP_UP_MAX_AGE` gets 403
`STEP_UP_REQUIRED` (§2.6); an impersonation and an integration token get `STEP_UP_NOT_AVAILABLE`, so
they neither export nor download. The list asks for no fresh proof: it holds names, dates and sizes,
and no data.

---

## 5. `/system/auth`, `/system/users` and `/system/tokens` (control scope, new in v5)

Platform administrators authenticate on their own routes and receive a token carrying
`scp: 'control'` and no `tid`. There is **no public registration**: system users are provisioned.

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/system/auth/flow/options` | public | the identifiers of the control plane (§2.6) |
| POST | `/system/auth/flow/start` | public | the platform login, the same engine as §2.6 with the `control` block of `authFlows.ts`, the `control_flow` cookie (path `/system/auth/flow`) and `SYSTEM_MFA_POLICY`. A failed login is 401 `AUTH_INVALID_CREDENTIALS`, as on the tenant plane (in v4 it was 403 with no code) |
| POST | `/system/auth/flow/step-up` | authenticated (control) | the operator's step-up, as §2.6 |
| POST | `/system/auth/flow/step` | control flow credential | as §2.6 |
| POST | `/system/auth/flow/challenge` | control flow credential | as §2.6 |
| POST | `/system/auth/flow/cancel` | public | as §2.6 |
| GET | `/system/auth/flow/return/:method` | public (flow `state`) | as §2.6; there is no just-in-time provisioning on this plane |
| POST | `/system/auth/logout` | authenticated (control) | revokes the platform session, then clears the control cookies |
| POST | `/system/auth/refresh-token` | valid control refresh credential | literally the same code as `/auth/refresh-token` (§2.3), with the `control_refresh_token` cookie, the `ctl` routing segment and `scope: 'control'` on the row. A tenant session presented here is `SCOPE_MISMATCH` |
| POST | `/system/auth/mfa/setup` | any platform identity, fresh (§2.6) | starts the operator's own enrolment: every identity enrols itself, and `roles: []` here would have meant the superuser alone |
| POST | `/system/auth/mfa/enable` | any platform identity, fresh (§2.6) | finishes it with a code from the authenticator, in the terms of the tenant route, and issues no session; both answer 409 `MFA_ALREADY_ENABLED` for an operator who already has a factor |
| GET | `/system/auth/me` | any platform identity (`public` role gate plus `isAuthenticated`) | the operator behind the session with its roles, never the credential columns. A console reads it instead of `/users/me`, which refuses a control token |
| GET | `/system/auth/sessions` | any platform identity | the operator's own platform sessions, the twin of §2.4 and with the same shape |
| DELETE | `/system/auth/sessions/:id` | any platform identity | closes one of them; a session of another operator answers 404, as on the tenant side |
| GET | `/system/manifest` | capability `manifest` (control catalogue) | the platform console's manifest, §7. Mounted with tenants and `options.manifest.enabled` |
| GET | `/system/users` | capability `system-users` | |
| POST | `/system/users` | capability `system-users`, `freshAuth` | `system:admin` among the roles is 403 `SUPERUSER_ONLY` unless the caller is a superuser (docs/AUTHORIZATION_V5.md §3). `email` and `password` are both required and checked as on `/users`: 400, or 409 `EMAIL_ALREADY_REGISTERED` |
| GET | `/system/users/:id` | capability `system-users` | |
| PUT | `/system/users/:id` | capability `system-users`, `freshAuth` | 403 `SUPERUSER_ONLY` for a caller who is not a superuser, when the roles grant `system:admin` or the subject holds it; 409 `LAST_SUPERUSER` when the roles take `system:admin` from the last superuser who can sign in; 409 `EMAIL_ALREADY_REGISTERED`; 409 `VERSION_CONFLICT` when it names a `version` the row no longer has, as on `PUT /users/:id`; 404 for an unknown id |
| DELETE | `/system/users/:id` | capability `system-users` | 403 `SUPERUSER_ONLY` on a superuser, for a caller who is not one; 409 `LAST_SUPERUSER` on the last one who can sign in; 404 for an unknown id |
| POST | `/system/users/:id/block` | capability `system-users` | as DELETE |
| POST | `/system/users/:id/unblock` | capability `system-users`, `freshAuth` | 403 and 404 as DELETE |
| POST | `/system/users/:id/mfa/reset` | capability `system-users`, `freshAuth` | 403 and 404 as DELETE |
| GET | `/system/tokens` | `system:admin` | the platform's integration tokens, the twin of §4 on the control plane's `token` table |
| GET | `/system/tokens/count` | `system:admin` | |
| GET | `/system/tokens/:id` | `system:admin` | |
| POST | `/system/tokens` | `system:admin`, `freshAuth` | as `POST /token`, with roles from the control catalogue and no `public` default. The bearer is signed with `typ: 'integration'`, `scp: 'control'` and no `tid`. `system:admin` among the roles is 403 `TOKEN_ROLE_FORBIDDEN`, for the superuser too |
| PUT | `/system/tokens/:id` | `system:admin`, `freshAuth` | as `PUT /token/:id`, with the roles of the control catalogue and no `public`. `system:admin` among the roles is 403 `TOKEN_ROLE_FORBIDDEN` |
| DELETE | `/system/tokens/:id` | `system:admin` | |
| POST | `/system/tokens/:id/block` | `system:admin` | |
| POST | `/system/tokens/:id/unblock` | `system:admin`, `freshAuth` | |
| POST | `/system/tokens/:id/reissue` | `system:admin`, `freshAuth` | as `POST /token/:id/reissue` |
| POST | `/system/tokens/:id/pairing-code` | `system:admin`, `freshAuth` | as `POST /token/:id/pairing-code`, opt-in the same way |
| POST | `/system/tokens/pair` | public, 10 a minute per address | as `POST /token/pair`, `jwk` and the binding included; the bearer carries `scp: 'control'` |
| GET | `/system/access-log` | capability `access-log`, granted to `system:auditor` | Magic Query over the access log of the platform (`scope: 'control'` only, a condition the URL cannot relax) |
| GET | `/system/access-log/count` | capability `access-log` | |
| GET | `/system/governance-log` | capability `governance-log`, granted to `system:auditor` | Magic Query over what the operators did to the platform (§5.1): `tenantId`, `action`, `actorId`, `actorKind`, `outcome`, `occurredAt`. A build without the governance log manager answers 404 `NOT_FOUND` |
| GET | `/system/governance-log/count` | capability `governance-log` | |
| GET | `/system/notices` | capability `notices` (control catalogue) | the twin of `GET /notices` on the control plane (§5.2) |
| POST | `/system/notices/seen` | capability `notices` (control catalogue) | the twin of `POST /notices/seen` (§5.2). 204 |
| GET | `/system/account-creation` | capability `tenants:read` | the rule for every tenant (§2.5): `allowed`, `default`, `from` (`control` or `deployment`) and the deployment's own rule |
| PUT | `/system/account-creation` | capability `tenants` | body `{ allowed, default }`, the default inside the set; otherwise 400 `ACCOUNT_CREATION_INVALID` |
| DELETE | `/system/account-creation` | capability `tenants` | back to the deployment's rule |

### 5.1 The governance log

There is one governance log in every container (docs/SCHEMA_V5.md §2.10), and each reads its own:
the control plane's at `/system/governance-log`, a tenant's at `/governance-log` (§4). Every route
that changes the platform writes one row of `governance_log` in the control plane: the tenant routes of §6 that create, update, suspend, restore, delete,
export, ask to destroy or destroy, impersonation start and end, the `/system/users` writes, the
identity provider writes of §6 and the two writes of `/system/account-creation`. The exports and
downloads of the tenant plane (§4.1) write there too, and so does the cleanup of old packages
(§6.3). The author, the address and the request id come from the request, and `actorKind` names
the table the author comes from: an operator (`system_user`), a tenant's user (`user`) or an
integration token of either plane (`token`, its row in the same container as the log); a job
writes them all null. The acts on the platform's own tokens (`/system/tokens`, §5) are written
here, as `token.*` rows of the control plane. The row names fields and reasons, never a value, a password or a client secret. The acts on
a tenant's integration tokens are written in that tenant's container instead, and in no other log:
they belong to the tenant, travel with its package and are read by its administrator. Without
tenants the control plane is the only container, and holds both kinds. An act that belongs to the
platform written on a tenant's container is refused with `GOVERNANCE_ACTION_MISPLACED`.

The rule is the opposite of the access log's: a change that cannot be written down is not made.
A change of the registry and its row share one transaction, so a row that cannot be written
rolls the change back and the route answers 500. An export, a download and a destruction, which no
transaction reaches, write their intent first and do not start without it; their outcome
(`success` or `failure`, with `intentId` pointing at the intent) follows. A build with tenants and
no governance log manager answers every one of these routes with 503
`GOVERNANCE_LOG_NOT_AVAILABLE`, before anything is changed.

### 5.2 The administrators' notices

A package that has something to tell the administrators registers a `NoticeSource` with
`start({ noticeSources })` (llms.txt §2.8), naming the planes it is asked on: `tenant`, read at
`/notices`, `control`, read at `/system/notices`. The framework knows no source: it asks them,
merges their answers and keeps which notices each reader has seen (docs/SCHEMA_V5.md §2.11). The
server sends no text: a notice is a `kind` and its `data`, and the console composes the sentence
from its dictionary key `notice.<source>.<kind>`, interpolating `data`. Like the rest of `/system`,
the control pair is mounted only with tenants.

`GET` asks every source registered on the plane, in parallel, and each answers with the notices
current now for the reader of the request (`req.user` on the tenant plane, `req.systemUser` on the
control one), already filtered by what that reader may see:

```json
{
  "notices": [
    { "source": "backup", "id": "backup:late:2026-11-21", "kind": "late", "level": "warning",
      "at": "2026-11-21T09:30:00.000Z", "data": { "hours": 26 }, "seen": false },
    { "source": "backup", "id": "backup:retention", "kind": "retention", "level": "info", "seen": true }
  ],
  "failed": ["mailer"]
}
```

- `id` is `<source>:<id>`, the value `POST .../seen` takes back. `level` is `info` or `warning`;
  `at`, the instant of the occurrence, and `data`, the JSON values the sentence interpolates, are
  there only when the source gave them.
- Newest `at` first; the notices without `at` come last, in the order their source gave them.
- `seen` is true when the reader has marked that notice. On every read, the reader's marks of each
  source that answered and whose notice that source no longer serves are deleted, so a notice that
  clears and comes back is unseen again.
- A source that throws, or answers something outside the contract (no `id` or `kind`, an `id`
  given twice, an unknown `level`, an `at` that is not an instant, a `data` that is not an object),
  is logged as a warning with its name and listed in `failed`; the other sources still answer, and
  the reader's marks of the failed source are kept. Fields outside the contract are dropped.

`POST .../seen` takes `{ ids }`: 1 to 100 strings of the form `<source>:<id>`, each at most 512
characters; anything else is 400. It asks only the sources the ids name, keeps the ids those
sources serve now and marks them for the reader; an id already cleared, of a source not registered
on the plane, or of a source that fails is ignored, so a mark never waits for a notice that has not
happened yet. Marking a notice again keeps its first mark. A valid body is answered 204, whether
any id was kept or none.

Both routes answer:

| Status | When |
|---|---|
| 403 `FORBIDDEN` | the credential holds `notices` but is not a person, as an integration token: a notice has a reader, and a token has no marks to keep |
| 404 `NOT_FOUND` | a build without a `noticeManager` (no table of marks to keep them in) |

---

## 6. `/tenants` (control scope)

| Method | Path | Capability | Notes |
|---|---|---|---|
| GET | `/tenants` | `tenants:read` | Magic Query over the registry |
| GET | `/tenants/:id` | `tenants:read` | |
| POST | `/tenants` | `tenants` | creates the container, applies the tenant migration set, seeds the admin |
| PUT | `/tenants/:id` | `tenants` | body: `name` and `config`, one of them at least (an empty body is a 400). Any other field is a 400: the slug, the locator, the strategy and the engine are fixed at creation, and the status has its own routes |
| POST | `/tenants/:id/suspend` | `tenants` | **new**: explicit, instead of a `status` field edited by hand |
| POST | `/tenants/:id/restore` | `tenants` | back to `active` from every status but `destroyed`, `destroying` and `moving` included when the operation that wrote them is gone (§6.6). 409 `TENANT_BUSY` while it runs, 409 `TENANT_CONTAINER_GONE` when the container is not there: request the destruction instead, which completes it |
| DELETE | `/tenants/:id` | `tenants` | soft-deletes **the registry row only**. The response says so explicitly |
| GET | `/tenants/migrations` | `migrations` | which container is at which schema version |
| POST | `/tenants/:id/migrate` | `migrations` | applies the pending migrations to one container |
| POST | `/tenants/:id/exports` | role `system:admin`, `freshAuth` | body: `{ profile, move? }`, `profile` `client` or `operator`, **required** (400 `EXPORT_PROFILE_REQUIRED`). `move: true`, with `operator` only, takes the tenant out of service first and leaves it out (§6.5). Writes the tenant's package in that profile, in the control plane's slot (§6.3), and answers `{ tenant, package, manifestSha256, signed, bytes, schemaVersion, missingMigrations, profile, artifacts: [{ name, bytes }] }`, never a path on the server; `signed: false` without `PACKAGE_SIGNING_KEY`, and no instance restores that package. `missingMigrations` names the migrations of the container this installation has no file for: with one, this installation cannot restore the package. A package of `tenantLifecycles` that fails removes the whole package, and the export fails. 409 `EXPORT_IN_PROGRESS` while another export of this slot runs |
| GET | `/tenants/:id/exports` | role `system:admin` | every package of this tenant on the server, in both profiles, a destroyed tenant's included (§6.3) |
| GET | `/tenants/:id/exports/:package` | role `system:admin`, `freshAuth` | the package as one tar file, in the profile its export chose, checked against its manifest first (§6.3) |
| POST | `/tenants/import` | role `system:admin` | a new tenant from a package (§6.4) |
| POST | `/tenants/:id/move` | role `system:admin` | records that the tenant moved (§6.5) |
| POST | `/tenants/:id/impersonate` | `tenants:impersonate` | body: `{ userId, reason }`. `reason` is **required**. Fresh: an operator whose proof is older than `STEP_UP_MAX_AGE` gets 403 `STEP_UP_REQUIRED` (§2.6) |
| POST | `/tenants/impersonate/end` | `tenants:impersonate` | revokes the impersonation record. Body: `{ impersonationId }`. Not "authenticated (control)", which on a control route resolves to the superuser alone: whoever can open a session must be able to end one, and that is the capability |
| POST | `/tenants/:id/destruction-request` | `tenants:destroy` | phase 1, see §6.2 |
| DELETE | `/tenants/:id/data` | `tenants:destroy` | phase 2, see §6.2 |
| GET | `/tenants/:id/identity-providers` | `tenants` | the tenant's own identity providers (docs/AUTH_FLOW_V5.md §6.1), never their client secret. `tenants` for reading too: the rows describe the customer's IdP |
| POST | `/tenants/:id/identity-providers` | `tenants` | `{ key, type: 'oidc', status?, config, clientSecret? }`, validated in shape without calling the provider; the secret is stored encrypted |
| GET | `/tenants/:id/identity-providers/:key` | `tenants` | with `hasClientSecret`, never the secret |
| PUT | `/tenants/:id/identity-providers/:key` | `tenants` | `config` replaced whole; `clientSecret` absent keeps the stored one, `null` removes it |
| DELETE | `/tenants/:id/identity-providers/:key` | `tenants` | removes the row and its secret |

Every route here that writes reads its fields from the body alone. A query string lands in proxy and
access logs, and a link somebody follows must ask for nothing: fields given there are ignored, and
the answer is the one of a body without them.

A tenant whose data was destroyed (§6.2) keeps its row with `status: 'destroyed'`, as the record of
the destruction. Update, suspend, restore, delete, export, move and a new destruction request answer
409 `TENANT_DESTROYED`: restored to `active`, it would resolve requests into a container that no
longer exists. Its slug and locator are free again: the unique indexes on them leave `destroyed`
rows out, so a package can come back under the same names as a new row (§6.4).

### 6.1 Creation

Body: `{ name, slug, strategy, engine, locator?, config?, admin: { email, password, adminConfirmed? } }`.

- `config.account_creation` is `{ allowed: [...] }` and nothing else: the modes this tenant alone
  may choose from (§2.5), stored in their order; anything else is 400 `ACCOUNT_CREATION_INVALID`,
  on creation and on `PUT /tenants/:id` alike.
- `slug` is at most 56 characters: the locator derived from it is `tenant_` and the slug, and a
  Postgres name holds 63. A longer one is a 400, on creation and on import.
- `locator` absent is derived from the slug, then sanitised. If the sanitised value differs from
  a value the caller **did** send, the response is 400 `TENANT_LOCATOR_INVALID`. So is a locator
  that is not lowercase (`^[a-z_][a-z0-9_]{0,62}$`), a name the platform keeps for itself (the
  control schema, the control database, `public`, `postgres`, `vm_package`, whatever starts with
  `vm_scratch_` or `pg_`), a reserved word of SQL, or the name of a table or of a column of the
  tenant's container.
- `admin.password` follows the password rule (§2.1), like every password the platform sets.
- `admin.adminConfirmed` defaults to **`true`** on this route: a tenant whose administrator
  cannot log in is not provisioned, it is broken. `POST /auth/register` keeps
  creating unconfirmed users: they are different paths with different meanings.
- `strategy` is the deployment's, `tenants.strategy`: absent, it is taken from there; another one
  answers 400 `TENANT_STRATEGY_MISMATCH`, because the row would describe a container that does not
  exist in that shape.
- The container is created, migrated to the current version, and the version is recorded. If the
  migration fails, the whole creation is rolled back and the registry row is not written. Under
  `container` the container is a database named after the locator, under `schema` a schema. One
  already there, under either strategy, answers 409 `TENANT_LOCATOR_TAKEN` before anything is
  built: it is never adopted, because what is inside it is not known, and it may be another
  tenant's (two slugs can sanitise to one locator), which the undo of a failed creation would
  drop.
- Then the packages given to `start({ tenantLifecycles })` build their part, in order, on the whole
  container and before the row (`llms.txt` §2.8). A package that throws undoes every package that
  started, itself included, last first, then the container; no row is written.

### 6.2 Destruction, two phases

**Phase 1** — `POST /tenants/:id/destruction-request`

Response: `{ requestId, expiresAt, factor, preview: { locator, sizeBytes, rowCounts, lastExportAt,
containerGone } }` plus a one-time `token`, returned **once** and never stored (only its SHA-256 is
kept). `factor` names the second factor phase 2 will ask for: `{ method: 'totp' }`, or
`{ method: 'email-otp', destination }` with the masked address the code was sent to.

`containerGone: true` says that the container is not there: an earlier destruction dropped it, or
somebody removed it by hand. The size is 0 and `rowCounts` is empty, and phase 2 completes what is
left (below).

**Phase 2** — `DELETE /tenants/:id/data`

Body: `{ token, slug, otp }`, all three required, **in the body and never in the URL**: a token in
the path lands in proxy access logs, browser history and tracing systems.

- `slug` must equal the tenant's slug, typed again by the operator.
- `otp` is the operator's **TOTP MFA code** when they have MFA enabled; when they do not, phase 1
  sends a six-digit code to their address on file through `challengeDeliveryManager`, with
  `purpose: 'destruction'` and `tenantId` naming the tenant, and that code is what goes here. The
  code lives as long as the request and is stored only as an HMAC keyed by the token. Either factor
  allows `AUTH_OTP_MAX_ATTEMPTS` tries (5 by default), counted on the request; a wrong one answers
  `DESTRUCTION_OTP_INVALID` with `remaining` in the body, as a login does, and past the last the
  request is spent and only a new phase 1 helps. The factor is fixed at phase 1: a request opened
  for an emailed code does not take a TOTP, nor the reverse. Without MFA and without a delivery, or
  when the delivery fails, phase 1 answers 503 `DESTRUCTION_FACTOR_NOT_AVAILABLE` and hands out no
  token. MFA is the preferred path.
- The tenant **leaves service first** (§6.6): its row turns `destroying` in the transaction that
  records the intent, and the requests already on the container are waited for. What a user was told
  is saved is in the export.
- The framework **exports before it removes anything**, an `operator` package outside the slots (§6.3, §6 of
  `docs/SCHEMA_V5.md`). If the export fails, or produces an empty file, the destruction does not
  happen.
- The request is spent **before** execution, with the export reference.
- **The container is dropped first**, and what the tenant has outside it is removed after: its own
  identity providers (`identity_provider`, with their client secrets), its uploads, finished or not,
  in the transfer manager's store, which every tenant shares (the record counts them, `uploads`),
  and what each package of `tenantLifecycles` keeps, exported with the container. In the other order
  a drop that fails would leave a tenant with its data and without the rest.
- Each of these removals runs even when one before it failed. If one fails the answer is 500
  `DESTRUCTION_INCOMPLETE`, the row stays `destroying`, and the failure in the governance log names
  in `left` what remains: `identityProviders`, `uploads`, `packages`.
- The registry row is marked `status: 'destroyed'` once nothing is left, and stays, with the
  impersonation log and the destruction record: they are the platform's audit.
- **A destruction that did not finish is completed by a new one**, both phases and the second factor
  included. If the container is still there it runs whole, from the export; if it is gone it exports
  nothing, removes what is left and marks the row, with `exportRef` and `manifestSha256` null: the
  package is the one the governance log names on the first attempt. A `moved` tenant whose container
  somebody removed by hand is destroyed the same way.
- Idempotent: calling it again on a destroyed tenant, or on one whose row is gone, answers 200 with
  `alreadyDestroyed: true`.

Before the drop a failure gives the tenant back the status it had; from the drop on it never does,
and neither does a failure after which nobody can say whether the container is there (§6.6).

Failure modes and their codes: `DESTRUCTION_TOKEN_INVALID`, `DESTRUCTION_SLUG_MISMATCH`,
`DESTRUCTION_OTP_INVALID`, `DESTRUCTION_EXPORT_FAILED`, `DESTRUCTION_INCOMPLETE` (the drop started
and the destruction did not finish), `TENANT_BUSY` (another operation holds the tenant, or its
requests did not end in time), and on phase 1 `DESTRUCTION_FACTOR_NOT_AVAILABLE`. A data layer that
cannot say whether a container is there (`containerExists`) cannot destroy: both phases answer 503
`DESTRUCTION_NOT_AVAILABLE`.
Every refusal of phase 2 leaves a `tenant.destroyed` failure in the governance log, with its reason.
Where the project keeps the `rateLimit` plugin on, each phase allows 10 requests per minute and
address. An expired, spent or unknown token, and one opened by another
operator, all answer `DESTRUCTION_TOKEN_INVALID`: the remedy is the same, a new phase 1.

The `exportRef` of a destruction is the name of the package it wrote: after the destruction it is
the only place where the tenant's identity providers remain (§6.3). A destruction that stops after
its export leaves that package in the export directory, named in the failure's `exportRef`, and the
new destruction writes another when the container is still there. Neither has a slot, so no export
and no cleanup removes them: the operator who completes the destruction deletes by hand the ones
that are not needed.

### 6.3 The package of a tenant

An export writes one folder in `export_directory` (`./data/exports` by default), named after the
slug, the schema version, the instant and a random suffix, in one profile the body names:
`client`, the customer's copy, or `operator`, the only one a restore accepts. There is no default:
nobody gets, by distraction, a package that does not restore. The export of a destruction is
`operator`.

A tenant has one slot in each plane: the control plane's, for the exports `system:admin` asks in
any profile, and the tenant plane's, for its administrator's (§4.1). The envelope names the slot.
A new export that succeeds removes the previous package of its slot once its own is sealed, and
its `tenant.exported` event lists what it replaced (`replaced: [{ package, manifestSha256,
removed }]`); a failed export leaves the previous one, and a removal that failed is tried again by
the next export. With one slot only, the tenant's administrator would replace the operator's
package; the two slots may hold two copies of the same data, a known cost. The export of a
destruction has no slot: it never rotates and the cleanup leaves it.

Two exports of one slot at once are refused: the second answers 409 `EXPORT_IN_PROGRESS`, under a
lock the data layer holds across processes. A download does not take the lock, and a download cut
short by a rotation is asked again. The tenant plane's exports are counted on the governance log,
after the lock is taken: `TENANT_EXPORT_MAX` (3 by default) in `TENANT_EXPORT_WINDOW` seconds (an
hour by default), every one that started, failed ones included; past the quota the answer is 429
`EXPORT_QUOTA_EXCEEDED` with `Retry-After`. The control plane's exports neither count nor consume
it. Where the project keeps the `rateLimit` plugin on, the six export, list and download routes allow
ten times the quota per minute and address, a flood guard with no variable of its own.

An export needs `pg_dump` and `psql` on the server's machine, `pg_dump` no older than the database:
without them it fails with `EXPORT_TOOL_MISSING`, any other failure is `EXPORT_FAILED`, and both
leave no package. A destruction exports first, so a production image without the PostgreSQL client
can destroy no tenant either: 409 `DESTRUCTION_EXPORT_FAILED`.

| File | Holds |
|---|---|
| `tenant.sql` | the dump of the container, without credentials. Under `schema` it names `vm_package` instead of the locator, except in the text of a function that spells the locator out (§6.4) |
| `tenant.<name>` | what each package of `tenantLifecycles` keeps outside the container, a file or a folder |
| `manifest.json` | the profile, every file above with its bytes and SHA-256, the schema version, the strategy and engine, the rows per table, the names of the functions tied to the container's name (`dump.boundFunctions`, §6.4), and for each package what it says of itself (`describe`) and whether a restore has to `unpack` it |
| `envelope.json` | the operator's part: the registry row and the tenant's identity providers, bound to the manifest by its hash and signed with the platform key |

The manifest is the customer's: it names no tenant id, no locator and no path of the server. The
envelope is not: it is written on the server in both profiles, and travels only in the operator's
package.

The signature is an HMAC-SHA256 of the envelope, `signature: { alg, kid, value }`, where `kid` is
the start of the key's SHA-256 and never the key. `PACKAGE_SIGNING_KEY` signs and verifies;
`PACKAGE_VERIFY_KEYS`, comma-separated, only verify: a rotated key, or the key of the instance a
tenant comes from. The envelope binds the manifest and the manifest binds every file, so one
signature covers the package. Without a signing key the export still runs, writes the envelope
unsigned, logs a warning and answers `signed: false`.

What the dump does not carry, because it is a credential: every password (replaced by a value no
password matches, the column stays `NOT NULL`), `mfa_secret` and `mfa_enabled` (false),
`mfa_type`, `mfa_enrolment`, the reset and confirmation tokens, and every row of `session` and `auth_flow`. A
user's `external_id` stays: the external identities and the access log point at it. The identity
providers in the envelope carry no client secret. Nothing the framework encrypted leaves, so the
framework's part opens on any machine and depends on no key; the signature decides only whether a
platform restores it.

The data the application keeps in its own tables is the customer's, encrypted or not, and the
framework neither reads nor empties it: the `pack` of a package of `tenantLifecycles` treats it,
for the profile asked, writing a value in clear, emptying it or leaving it as it is, and answers
whether a restore has to encrypt again what it wrote in clear (`unpack`, §6.4). Without `pack` a
value encrypted with the backend's `encrypt()` travels as it is, and opens neither for the customer
nor on a machine with another key.

The raw dump never reaches a disk: it is loaded into a scratch database, where Postgres itself
renames the schema to `vm_package` (`ALTER SCHEMA ... RENAME TO`; the text of a dump is never
rewritten), emptied of credentials there, handed to each `pack`, its rows counted, and dumped to the
package. That file is then loaded into a second scratch database and its rows counted against the
first; a dump that does not load back to the same rows fails the export. A `pack` that throws fails
it too.

What this costs, under both strategies: the role of the data layer needs `CREATEDB`; each export
holds two temporary databases of the size of the container, one after the other; an extension the
container uses is created there as well, so the role must be able to create it, or `template1` must
hold it. A database called `vm_scratch_*` with no export running was left by a process that died, and
can be dropped. `pg_dump` and `psql` receive the connection from their environment, never as an
argument, and that environment holds nothing else of the server's: no signing key and no secret.
The package folders have mode `0700` and their files `0600`. The export directory is created with
mode `0700` too; when it exists already and other accounts of the machine can enter it, a start with
tenants logs a WARN and leaves its mode as it is.

`GET /tenants/:id/exports` and, for the tenant's administrator, `GET /exports` list what is on the
server, read from the manifests: `[{ package, createdAt, bytes, profile, schemaVersion, slot, signed,
state }]`, `createdAt` with its zone, `slot` `null` for the package of a destruction. `state` is
`ready` when every file of the manifest is there with the size it records, `damaged` otherwise, a
manifest that holds no list of files included (its `bytes` are 0); the hashes are checked by the
download, which refuses a damaged package with 422 `RESTORE_PACKAGE_INVALID`. A package still being
written is in no list. An export whose answer was lost to a closed page is found here.

`GET /tenants/:id/exports/:package` answers the package as `application/x-tar` (POSIX ustar, one
folder named after the package), in the profile its export chose and no other: a `client` package
leaves `envelope.json` out, an `operator` one keeps it, and the file is named
`<package>.<profile>.tar`. The package is checked against its manifest before a byte is sent; a
name that is not a package of this tenant answers 404. Whose a package is, the envelope's tenant
id decides: it stays on the server in both profiles, while the manifest names no tenant because it
travels in the `client` tar. On the tenant plane (§4.1) an `operator` package answers 404 as well.

Every download, of either plane, writes `tenant.downloaded` with the package, the manifest hash
and the profile: the intent before the first byte, and without it nothing is sent (503
`GOVERNANCE_LOG_NOT_AVAILABLE`); the outcome when the response ends, with the bytes sent, a
`failure` when the client cut it short.

A package stays on the server until the next export of its slot replaces it. The cleanup is a job
of the framework, `exportRetention`, which runs every hour and removes each slot's package created
more than `TENANT_EXPORT_RETENTION_DAYS` days ago, under its slot's lock, writing
`tenant.export_expired` (intent and outcome, with no author). It runs only with the variable above
zero and the `scheduler` plugin on; it is off by default, and a start with tenants and the cleanup
off logs a WARN that says which of the two is missing. Seven days is a sensible value. A package
on the server is not a backup: that stays the infrastructure's.

The export of a single-tenant deployment and of the control plane is not this route's: there the
customer owns the instance, and the infrastructure backup (`pg_dump` of the whole database, a
managed provider's snapshots) is the backup.

### 6.4 Restore from a package

`POST /tenants/import`, body `{ package, founderPassword, name?, slug?, locator? }`. The package is
a name in `export_directory`, never a path: an operator places a downloaded package there first.
`name` and `slug` default to the envelope's; `locator` is derived as on a creation. `founderPassword`
follows the password rule (§2.1): 400 `founderPassword not valid` otherwise.

In order, each refusal before anything is built:

| Status | Code | When |
|---|---|---|
| 503 | `RESTORE_NOT_AVAILABLE` | the data layer cannot restore (PGlite has no server for `psql`), cannot renew the integration tokens, or holds no key to verify with (neither `PACKAGE_SIGNING_KEY` nor `PACKAGE_VERIFY_KEYS`) |
| 404 | `RESTORE_PACKAGE_INVALID` | no package with that name |
| 422 | `RESTORE_PACKAGE_INVALID` | a manifest with no list of files or of applied migrations, a file differs from the manifest, a file is not listed, a link, a package part that is not one of its files, or an envelope of another manifest |
| 422 | `RESTORE_SIGNATURE_INVALID` | the envelope is unsigned, signed with a key this instance does not hold, or changed after the signature |
| 409 | `RESTORE_PROFILE_MISMATCH` | the package was exported in the `client` profile |
| 409 | `RESTORE_STRATEGY_MISMATCH` | the package was made under another strategy |
| 409 | `RESTORE_SCHEMA_AHEAD` | the package was made with migrations this installation does not have, by name or by content; the message lists them. The ones the package lacks are applied after the load |
| 409 | `RESTORE_PACKAGE_UNAVAILABLE` | a package of `tenantLifecycles` kept a part this build cannot restore, or asks for an `unpack` this build does not have |
| 400, 503 | the codes of a creation | the tenant's configuration breaks a policy of this deployment (§6.1) |
| 409 | `RESTORE_LOCATOR_BOUND` | functions of the package name the container it was made from, and the restore gives it another locator (below); the message lists them |
| 409 | `TENANT_EXISTS`, `TENANT_LOCATOR_TAKEN` | as on a creation |

**A function that spells out its container's name does not survive a restore under another one.**
The tables, the views, the defaults and the constraints follow the renamed schema, because the
catalog holds them by reference. The body of a function is text: `insert into tenant_acme.audit`
goes on writing in `tenant_acme`, which on the same server is another tenant's data. An export lists
in `dump.boundFunctions` the functions whose body, or whose `SET` clauses, hold the locator as a
name, quoted or not. An export and a destruction are never refused for this, and neither is a
restore under the same `locator`, which is free where the tenant was destroyed or on another server.
Under any other the answer is `RESTORE_LOCATOR_BOUND`. A name inside a comment or a string is
reported as well; a name put together at run time is not found. Under `container` a tenant is a
database whose tables sit in `public`, and nothing is tied to its name.

Two ways to write a function that survives:

- a body in standard SQL, which Postgres stores by reference:
  `create function total() returns bigint language sql begin atomic select count(*) from audit; end`;
- in `plpgsql`, the schema taken from where the function runs. In a trigger:
  `execute format('insert into %I.audit values ($1)', tg_table_schema) using new.id`.

`set search_path = tenant_acme` on the function is a name like any other, and is reported.

Then the container is created from the dump, which goes through the same reader as an export: a
line `psql` would run on the machine (a meta-command outside the data) is refused with
`RESTORE_INTEGRITY_FAILED`, which gives the number of the line, and so is a dump whose rows differ
from the manifest's. The reader does not tell the text of a function from the rest of the dump: no
line of it may start with a backslash.

The credentials are emptied again, in case the package was written by hand. The migrations bring the
container to this build's version; each package whose `pack` wrote values in clear runs its
`unpack`, which encrypts them again with this machine's key; every integration token gets a new `external_id`, so no bearer
issued before the restore authenticates (`POST /token/:id/reissue` shows a new one), and each
renewal is a `token.reissued` row in the copy's governance log, with no author and `detail:
{ cause: 'tenant.imported' }`: the operator who restored is named on the control plane only; the founder,
the user with `is_founder`, gets `founderPassword`. A package with no founder answers 422
`RESTORE_FOUNDER_MISSING`. The packages of `tenantLifecycles` restore their part, or create it
when the package holds none. Last, a new registry row with a new id, and the identity providers
of the envelope with `status: 'disabled'`: an operator enters each client secret again, then
enables it.

Any failure after the container exists undoes every package that started and drops the container;
no row is written. The event is `tenant.imported`, with `sourceTenantId`, `package`,
`manifestSha256`, `schemaVersion` and how many tokens and identity providers came back. The other
users set a password through the reset flow, or receive one from an administrator, and enrol their
second factor again.

The dump's SQL runs with the data layer's role, which is why the signature is the boundary: the
hashes say a file did not change since it was sealed, not who sealed it, and anybody can rewrite a
dump and seal it again. The reader that refuses meta-commands is a second line, not a parser of
`psql`. A signing key is a credential of the platform: whoever holds it can make an instance run
SQL, so it lives where `JWT_SECRET` lives, and it meets the same strength check at boot.

### 6.5 Move

Two calls. `POST /tenants/:id/exports` with `{ profile: 'operator', move: true }` takes the tenant
out of service (§6.6), writes the package and leaves the row `moving`: nothing is written after the
dump. Then `POST /tenants/:id/move`, body `{ destination, package }`, turns it `status: 'moved'`
with `movedTo: destination`; the tenant resolves no request and its container stays. `package` must
be a package exported from this tenant, or 409 `TENANT_PACKAGE_MISMATCH`, in the `operator`
profile, the one the destination restores, or 409 `RESTORE_PROFILE_MISMATCH`. A tenant that is not
`moving` answers 409 `TENANT_NOT_MOVING`, and a package made before the tenant left service 409
`TENANT_PACKAGE_STALE`: it may miss what was written after. The state of the tenant is read again
once the package is checked, under the lock of its operations: 409 `TENANT_BUSY` while another one
runs. A second export with `move: true` starts from the `moving` row and writes nothing on it, so
the package made before it stays good, and stays there if the second fails. The event `tenant.moved`
records the destination, the package and the manifest hash. The move writes no export of its own:
it names a package of the control plane's slot, which a later export may replace, because by then
the tenant has arrived and its container stays until a destruction exports it again.
`POST /tenants/:id/restore` makes the
tenant active again and clears `movedTo`. The destination restores the package only if it holds
the source's signing key, as its own `PACKAGE_SIGNING_KEY` or in `PACKAGE_VERIFY_KEYS`.

### 6.6 A tenant out of service

The export of a destruction and the export of a move are the last to read the container, so the
tenant serves nobody while they run. The row turns `destroying` or `moving` in the transaction that
records the intent: requests are answered as for a suspended tenant (404 `TENANT_NOT_FOUND`), and
`withTenant`, the schedules and the uploads refuse it. The operator's list shows the state. The
requests already on the container are waited for, up to `TENANT_DRAIN_TIMEOUT` seconds (30 by
default); past it the work does not start, the row gets its status back and the answer is 409
`TENANT_BUSY`. Meanwhile an update, a suspension, a deletion and a second operation on the same
tenant answer 409 `TENANT_BUSY` too.

A request holds its container until its answer is over and its handler has settled, whichever comes
last: a client that closes the page does not stop the handler, and the wait counts it. A handler
that never settles keeps the container busy until the process ends.

A failure before the container is dropped gives the row the status it had, and the failure in the
governance log says why. Three cases are left to an operator:

- **the process died halfway.** The row stays `destroying` or `moving`, and the governance log holds
  an intent with no outcome, whose `detail.from` is the status the tenant had.
  `POST /tenants/:id/restore` makes it active again (409 `TENANT_BUSY` says the operation is still
  running), or a new destruction, or a new export with `move: true`, starts from there;
- **the drop started and the destruction did not finish.** The row stays `destroying`, and the
  failure carries `exportRef` and `containerDropped`: `true` when the container is gone, `false` when
  it is still there, `null` when the data layer could not say. Request the destruction again: it
  completes this one (§6.2). With the container gone, `POST /tenants/:id/restore` answers 409
  `TENANT_CONTAINER_GONE`; the data, if it is wanted, comes back as a new tenant from the package;
- **the container is missing and no destruction dropped it**, removed by hand from a tenant in
  service. The destruction answers 409 `DESTRUCTION_EXPORT_FAILED`, since there is nothing to export,
  and the row stays `destroying`; a second request completes it, and leaves no package.

The wait covers the requests of the process that answers. With several instances, suspend the tenant
first, wait for the longest request to end, then destroy or move it.

---

## 7. `/health` and the manifests

| Method | Path | Scope | Auth | Notes |
|---|---|---|---|---|
| GET | `/health` | control | public | liveness: the process answers. Never asks the database |
| GET | `/health/ready` | control | public | readiness: 200 `{ "ok": true }` when the control database answers a trivial query within 2 seconds, else 503 `NOT_READY`. Never touches a tenant container |
| GET | `/admin/manifest` | tenant | capability `manifest` (tenant catalogue) | the manifest of a customer's console |
| GET | `/system/manifest` | control | capability `manifest` (control catalogue) | the manifest of the platform console; only with tenants |

**Which probe goes where.** `/health` decides whether to restart the process, `/health/ready` whether to
send it traffic: a restart does not bring a database back. Readiness says 503 and nothing about why, which
goes to the log; calls that arrive together share one query, so probes cannot fill the pool. Without a data
layer it is 200. While the server closes every new request gets a 503, both of these included. The settings
of a load balancer and of a container runtime are in docs/CONFIGURATION_V5.md §4.1.

**One console, one plane.** With tenants declared the two manifests describe disjoint
sets of routes: `/admin/manifest` the tenant routes, with `auth.plane: 'tenant'` and the `/auth/*`
endpoints; `/system/manifest` the control routes, with `auth.plane: 'control'` and the
`/system/auth/*` endpoints. Each plane's `auth.endpoints` names the flow routes (`flowOptions`,
`flowStart`, `flowStep`, `flowChallenge`, `flowCancel`, `flowStepUp`), `refresh`, `logout` and `sessions`; the
control plane adds `me`, `mfaSetup` and `mfaEnable`, which manage an operator already logged in.
There is no login endpoint to name: a login is the flow. A customer's users therefore never
receive the platform's route map and role codes. Without tenants there is one identity space:
`/admin/manifest` describes every route and `/system/manifest` is not mounted.

**`tenancy`.** `header` is named only on the tenant plane under the `header` resolver,
where a console must send it from the login on; `switchable` is always `false`, because the token
binds the tenant and a different one is a new login. `listEndpoint` is no longer emitted.

Within a plane the manifest is the same for every caller (`lib/api/admin/controller/manifest.ts`,
`lib/api/system/controller/systemManifest.ts`): the console hides what the caller's roles cannot
reach, and every route still enforces its own gate. Whoever holds `manifest` reads that plane's
route list and role codes, so grant it to the roles that operate the console. `MANIFEST_DUMP_PLANE`
chooses which of the two `MANIFEST_DUMP` writes; the platform one cannot be pulled in cookie mode,
where the header accepts integration tokens only and the control plane has none.

### 7.1 Action input

A custom action, a route that is not CRUD, may carry `input`: the fields a console asks for before
calling it. From the platform manifest of a deployment with tenants:

```json
{
  "name": "impersonate", "kind": "action", "method": "POST", "path": "/tenants/:id/impersonate",
  "input": {
    "fields": [
      { "name": "userId", "type": "string", "required": true, "placeholder": "input.tenant.impersonate.userId" },
      { "name": "reason", "type": "string", "required": true, "widget": "textarea" }
    ]
  }
}
```

- **Derived from the body schema** of the route (`config.body`), because that is the one description
  of the body that cannot drift from what the route accepts. One field per property, its `type` mapped
  as for resource fields, `required` from the schema's `required`. An action without a body schema has
  no `input`, and CRUD capabilities never do.
- **The route hint adds what a schema cannot say.** `config.manifest.input`, per route and never at
  file level: `exclude` (properties the dialog does not ask for), `fields.<name>` with `widget`,
  `label`, `placeholder` and `required`, and `submitLabel`.
- **`required` for a controller's own refusal.** A field whose absence the controller refuses with a
  specific code (`REASON_REQUIRED`, `USER_REQUIRED`) is not `required` in the schema, where Fastify
  would answer first with `FST_ERR_VALIDATION`; the hint marks it, and the code stays the contract.
  Such a body schema is `nullable`, so a request without a body still reaches the controller.
- **No sensitive filter**, unlike resource fields: an input is typed by the operator and never read
  back, and the destruction `token` is exactly what that dialog has to ask for.
- The contract is `ActionInput` and `ActionInputField` in `manifest.v2.schema.json` of
  `@volcanicminds/admin`, which draws the dialog. Today two registry actions use it: `suspend` and
  `impersonate`.

---

## 8. Errors

Every error body is `{ statusCode, error, code, message }`, where `code` is stable and
machine-readable and `message` is for humans. One error handler builds every body of a thrown error:
an `onError` hook of the project observes and does not answer. With `HIDE_ERROR_DETAILS` the
`message` is left out, and a thrown 5xx carries `INTERNAL_ERROR` in place of its own code, which
may be a database driver's; the log has both. The error of a failed statement never shows the
statement nor its values, with details allowed too: the message says that the log has them.

| Status | When |
|---|---|
| 400 | malformed request, invalid query, missing tenant, sanitisation mismatch; `REQUEST_ABANDONED` for a client that left before its request was read, which only the log and the `onError` hooks see |
| 401 | missing or invalid credentials, uniformly (§2.1) |
| 403 | valid identity, insufficient scope, role or capability; expired password; a `freshAuth` route with a stale session (`STEP_UP_REQUIRED`, `STEP_UP_NOT_AVAILABLE`, §2.6) |
| 404 | the addressed resource does not exist **in the caller's container** |
| 409 | a row somebody else changed meanwhile (`VERSION_CONFLICT`), a value another account holds (`EMAIL_ALREADY_REGISTERED`, `USERNAME_ALREADY_REGISTERED`), the last administrator of a plane (`LAST_ADMIN`, `LAST_SUPERUSER`), or an operation already in progress (fleet migration lock, `EXPORT_IN_PROGRESS`, `TENANT_BUSY`) |
| 429 | rate limit, or the export quota of a tenant (`EXPORT_QUOTA_EXCEEDED`, with `Retry-After`) |
| 500 | unexpected. Message and code hidden when `HIDE_ERROR_DETAILS` is on (`INTERNAL_ERROR`) |
| 503 | what passes by itself, on any route, with `Retry-After` and its code whatever `HIDE_ERROR_DETAILS` says: `DATABASE_UNAVAILABLE` (no connection in time, a connection cut, a statement or a lock past its limit), `TENANT_CONTAINERS_BUSY` (every container this instance may keep open is in use). While a credential is being checked too: a 401 always speaks of the credential. The other 503 codes are named by the routes that answer them |

**The renewal has its own codes**, listed in §2.3: `REFRESH_REQUIRED` for everything a stranger
could probe with, `SESSION_REUSE_DETECTED` when a spent credential comes back and the session is
closed because of it, and `404` where the deployment keeps no session registry at all.

**404 versus 403 across tenants.** Addressing a resource of another tenant answers **404**, never
403: 403 would confirm that the resource exists somewhere. The same rule applies to a tenant slug
that exists but is suspended, so that probing the registry from outside reveals nothing.
