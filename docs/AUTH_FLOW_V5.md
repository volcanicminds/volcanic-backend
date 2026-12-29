# Authentication flows (v5)

> **Status: specification of what the code does.** Target: `@volcanicminds/backend` v5.
> If this document and the code disagree, the code wins and this document has a defect.

A login in v5 is a **flow**: one identify stage that says who the subject is, then the ordered
stages the configuration asks of that subject, then a session. The same engine runs on both planes
(the users of a tenant, and the platform's own identities), and every method, the built-in ones
and a consumer's, goes through the same contract. There is no other login route: the v4 login and
MFA verification routes and their `/system` twins are gone, and so is the five-minute temporary
token that connected them (docs/MIGRATION_V4_V5.md §29).

Related documents: docs/API_V5.md (§2 and §5, the route tables), docs/MANAGERS_V5.md (§13 to §17,
the five ports), docs/SCHEMA_V5.md (§2.7 to §2.9 and §3.5, the tables),
docs/CONFIGURATION_V5.md (the `accessLog` block and the variables), docs/SECURITY_MFA.md (the
second factor and its policy).

---

## 1. The model

| Term | Meaning |
|---|---|
| plane | `tenant` or `control`. Each has its own configuration block, its own routes, cookies and users |
| authenticator | one method, identified by `id` (`password`, `totp`, `email-otp`, `oidc`, or a consumer's) |
| identifier | an authenticator that establishes **who** the subject is. The first stage is always one |
| verifier | an authenticator that proves something more about a subject already known |
| flow | the stages owed after identification, chosen by the subject's roles |
| stage | `{ anyOf: [...], optional?: true }`: `anyOf` is the OR, the list of stages is the AND |
| flow row | the state of a login in progress, in the `auth_flow` table of the subject's container |
| flow credential | the opaque string that names a flow row between two requests |

A method can play both roles: `email-otp` identifies a subject from an address alone, or verifies
one that a password has already identified.

**The flow is chosen after identification, never before.** Until the first stage passes, the
engine does not know who is logging in, so it cannot know their roles; choosing a flow earlier
would mean revealing what roles an address has. After identification the engine takes the
**first** flow whose `roles` meet the subject's, and `'*'` meets everyone. A flow may restrict the
identifiers it accepts (`identifiers`): an `admin` who identified with a method that flow does not
list is refused with `FLOW_METHOD_NOT_ALLOWED`.

**An optional stage applies to a subject enrolled in one of its methods.** That is how "ask for
the TOTP code of whoever has one" is written, without an expression language: each verifier
answers `isEnrolled(subject)`, and a stage marked `optional` is skipped for a subject enrolled in
none of its methods.

**The stages are recomputed at every step** from the configuration and the policy of now, and the
subject is loaded again after every factor. A subject blocked between two factors meets the refusal
at the next one, and a configuration changed under a live flow ends that flow rather than finishing
it against rules nobody chose.

---

## 2. Configuration

### 2.1 `src/config/authFlows.ts`

Discovered like `roles.ts`: the framework's defaults in `lib/config/authFlows.ts`, the project's
under `src/config/authFlows.{ts,js}`. Typed with `AuthFlowsConfig`, exported by the package.

```ts
import type { AuthFlowsConfig } from '@volcanicminds/backend'

const authFlows: AuthFlowsConfig = {
  tenant: {
    identify: ['password', 'email-otp', 'oidc'],
    flows: [
      { roles: ['admin'], identifiers: ['password', 'oidc'], stages: [{ anyOf: ['totp', 'idp-mfa'] }] },
      { roles: ['*'], stages: [{ anyOf: ['totp', 'email-otp'], optional: true }] }
    ],
    returnUrl: 'https://app.example.com/login/return',
    providers: {
      google: {
        type: 'oidc',
        issuer: 'https://accounts.google.com',
        clientId: '1234.apps.googleusercontent.com',
        clientSecretEnv: 'GOOGLE_CLIENT_SECRET',
        redirectUri: 'https://api.example.com/auth/flow/return/oidc'
      }
    }
  },
  control: {
    identify: ['password'],
    flows: [{ roles: ['*'], stages: [{ anyOf: ['totp'], optional: true }] }]
  },
  limits: { flowTtl: 600, otpTtl: 300, otpMaxAttempts: 5, otpMaxSends: 3 }
}

export default authFlows
```

**A project's plane block replaces the framework's whole; it is never merged.** The general
configuration is merged deeply (docs/CONFIGURATION_V5.md §3), and a stage list merged with the
framework's is the quietest way to end up with a login one factor short. A file that declares only
`tenant` keeps the framework's `control` block, and the reverse. The `limits` are scalars and are
taken key by key.

**The framework's defaults are the login of v4 on both planes**: `identify: ['password']` and a
single `'*'` flow with an optional `totp` stage.

| Key | Meaning |
|---|---|
| `identify` | the identifiers the plane offers. At least one |
| `flows` | ordered list of `{ roles, identifiers?, stages }`. The last one must be `roles: ['*']`, and no other may be |
| `flows[].roles` | role codes of the plane's catalogue (`config/roles.ts`, `config/systemRoles.ts`), or `'*'` |
| `flows[].identifiers` | the identifiers this flow accepts, a subset of `identify`. Absent: all of them |
| `flows[].stages` | verifiers only. `idp-mfa` is allowed where `identify` lists `oidc` (§6.3) |
| `returnUrl` | where the return from an external provider sends the browser (§5.5): an absolute `http` or `https` address, or the boot is refused; it may already have a query or a fragment. Without it the return answers 200 `{ ok, returnCode }` and the console must be reached some other way |
| `providers` | identity providers declared by the deployment (§6.1) |

### 2.2 Limits

| Limit | Default | Variable, which wins over the file | Meaning |
|---|---|---|---|
| `flowTtl` | 600 s | `AUTH_FLOW_TTL` | absolute lifetime of a flow. Never extended |
| `otpTtl` | 300 s | `AUTH_OTP_TTL` | lifetime of one sent code |
| `otpMaxAttempts` | 5 | `AUTH_OTP_MAX_ATTEMPTS` | wrong codes (TOTP or sent) before the flow dies. The account is never locked by it |
| `otpMaxSends` | 3 | `AUTH_OTP_MAX_SENDS` | codes sent within one flow |

Two further ceilings are fixed in code: **5 sends per subject in 15 minutes and 20 in 24 hours,
across every flow**, so that starting again does not reset the count; and the code length, 6 digits
when `email-otp` verifies a known subject and 8 when the address alone asked for it. The reasoning
behind the second, an estimate and not a measurement: as an identifier an attacker needs only the
address, so they get at most 20 sends a day with 5 attempts each, 100 guesses a day; over 10⁶
six-digit codes that is about 3.6% in a year, over 10⁸ eight-digit codes about 0.04%.

The ceiling per subject is counted **twice, apart**: the codes asked by knowing the address
(`identify`) and those that follow a proven factor (`verify`). A stranger who uses up the first
leaves the second whole, so a login with the right password still receives its code.

The answer to a request by address takes the same work whether or not the address is an account:
the same writes, the same lock and the same sums, under a name no account has when it is nobody. Past
the ceiling it still answers as a send, and nothing is delivered: the flow records a code nobody
receives and counts the send on itself, so the ceiling does not say that the address is somebody's.

**Anybody who knows an address can use up its codes by address, by design.** The ceiling protects the
mailbox, and in bearer mode nothing tells the owner from a stranger. The owner still has the password
and the provider, whose codes are counted apart, and the wait: 15 minutes for the short window, up to
24 hours for the long one. Where `email-otp` is the only identifier, the wait is all that is left.

**Wrong second-factor codes have a ceiling per subject**, across every flow and on both planes: 10 in
15 minutes and 50 in 24 hours, fixed in code. `otpMaxAttempts` alone bounds no guessing, because
whoever holds the password opens as many flows as they like. At the ceiling every step with a code
answers `FLOW_ATTEMPTS_EXHAUSTED` with a `retryAt`, a right code included, and the access log has one
`mfa.blocked`: the event to alert on, since somebody holds the first factor. The first factor is still
asked before it, so a stranger without the password cannot shut the owner out. A login that succeeds
clears the short window and not the day's; removing the factor, by its owner or by an administrator's
reset, clears both. A code asked by address alone (`email-otp` as identifier) is not counted here:
the ceiling on sends bounds it, and counting it would let whoever knows an address block its owner.

**Wrong passwords slow an address down.** The first 5 failures in a row cost nothing. After them the
passwords tried on one address are checked one at a time, each at the end of a wait: 250 ms, then double
each time, up to 5 seconds. However many requests arrive together, then, an address has one check
every 5 seconds: 86,400 / 5 = 17,280 a day, per address and per process. A right password clears the
count, and waits its turn like the others. The count is kept per plane, tenant and address, whether or
not the address is an account, so the wait says nothing about it. The wait comes before any row is
read, so it holds no database connection. The old password of `POST /auth/change-password` goes
through the same count: a session left open is no place to guess it from.

At most 5 requests wait on one address; the next one gets 429 `AUTH_TOO_MANY_ATTEMPTS` with
`Retry-After` and `retryAt`. The account itself is never locked.

**The turn goes to the client that failed least on the address**, and a full queue gives its last place
up to it. A stranger who keeps failing therefore waits behind the owner, who has failed once or never. A
client is what the rate limits count (docs/TUNING.md): an IPv4 address, or an IPv6 /64. The last 1,000
clients that failed are remembered for each address; past those, the one that failed longest ago counts as
new again.

A stranger holds the turn once for each client that has not failed yet, so N fresh clients delay the owner
by at most N turns of 5 seconds: 25 of them about two minutes, 400 about half an hour. A login that
succeeds starts the count again, and with it the delay of the next one. The bound does not hold in two
cases: more than 1,000 clients in rotation, and a stranger who comes from the same client as the owner (the
same office, or a proxy that `TRUSTED_PROXIES` does not name).

**In cookie mode the browsers the owner has already used have a count of their own**, a way in that no
stranger can hold up. There are two counts for each address in all: those browsers share one, and
everybody else shares the other, so many old cookies buy no more attempts than one. A login that
completes, and a reset through the mailed token, leave a signed httpOnly cookie, `auth_device` (path
`/auth`) or `control_device` (path `/system/auth`), for 90 days. It names a random device and
carries a MAC over the device, the plane, the tenant and the address, so it is good for that address
alone; a forged one, or one of another address, counts as none. It opens nothing and lowers nothing:
the password is still asked, and what fails in one of those browsers slows them all down. A logout
leaves it.

A client that hangs up while it waits leaves its place, and its password is not checked. For the order
it counts as one that failed, so hanging up and coming back does not put it ahead of the owner; the
delay of the address does not grow for it.

**The count is per process**: two instances count apart, a restart forgets, and an attacker spread
over N instances has N times the free attempts and N times the pace (docs/TUNING.md).

### 2.3 Custom authenticators

Authenticators are not configuration: they are code that needs managers, so they arrive through
`start()`, next to the managers, and a test can inject one without writing a file.

```ts
await startServer({ ...layer, mfaManager, challengeDeliveryManager, authenticators: [myMethod] })
```

The registry is built at boot: the four built-ins first, then the injected ones. An `id` registered
twice is **replaced** on the planes the second declares, with a warning in the log, because
replacing a built-in changes how people log in. A registered method is not an offered one: a plane
offers what its block lists.

### 2.4 Refusal at boot

Everything that would otherwise be found at the first login is found at boot, one message per
cause, and the boot stops (`lib/auth/validate.ts`):

- a plane block without `identify` or `flows`, an empty `identify`, a stage with an empty `anyOf`;
- a method not registered on that plane, a verifier in `identify`, an identifier in a stage;
- a last flow that is not `'*'`, or a `'*'` flow before the last;
- a role that is not in the plane's catalogue, an `identifiers` entry that `identify` does not list;
- `idp-mfa` on a plane whose `identify` does not list `oidc`;
- a provider missing `type: 'oidc'`, `issuer`, `clientId`, `redirectUri` or `clientSecretEnv`, a
  malformed one (§6.1), or one whose `clientSecretEnv` names an empty variable;
- `email-otp` listed and no `challengeDeliveryManager` injected;
- `totp` in a stage that is not optional and no `mfaManager` injected;
- a policy of `MANDATORY` on a plane where `totp` is not registered, or with no `mfaManager`;
- a method with `initiate`, a stage that is not optional, or a `MANDATORY` policy, with no flow
  store (§10);
- `oidc` listed and `openid-client` not importable (it is an optional peer: `npm i openid-client@^6`);
- a limit that is not a positive integer.

---

## 3. The authenticator contract

The types are exported by the package (`types/global.d.ts`). The engine is the only caller of an
authenticator, and the only writer of the flow row: an authenticator reads what it is told and
answers.

```ts
interface Authenticator {
  readonly id: string
  readonly kind: 'identifier' | 'verifier' | readonly ('identifier' | 'verifier')[]
  readonly planes: readonly ('tenant' | 'control')[]
  initiate?(ctx: AuthContext, input: AuthInput): Promise<AuthResult>
  verify(ctx: AuthContext, input: AuthInput): Promise<AuthResult>
  complete?(ctx: AuthContext, input: AuthReturnInput): Promise<AuthResult>
  readonly stateParam?: string                     // default 'state'
  isEnrolled?(ctx: AuthContext, subject: AuthSubject): boolean | Promise<boolean>
  enrol?(ctx: AuthContext, subject: AuthSubject): Promise<EnrolmentSetup>
}
```

- **`verify`** checks what the client sent. A method with neither `initiate` nor `complete` closes
  in the request that calls it (`password`, `totp`).
- **`initiate`** starts what cannot finish in one request: it sends a code, or answers with the
  address of an external provider. It runs on `start` for an identifier and on `challenge` for a
  verifier.
- **`complete`** receives the return from an external provider, which arrives without the flow
  credential and is bound to the flow by `state` (§5.5). It never issues a session.
- **`isEnrolled`** decides whether an optional stage applies. Absent, the method counts as enrolled.
- **`enrol`** starts an in-flow enrolment; the secret it answers is kept in the flow row, encrypted,
  and shown only in that one response.

`AuthContext` carries everything, and nothing is implicit: `plane`, `handle` (the data handle of
the request, as for managers), `tenant` (the registry row, null on the control plane and in single
tenant), `subject` (null before identification), `policy` (the effective MFA policy), `managers`,
`flow`, `limits`, and four bound operations: `challenges` (`record`, `consume`, `nominate` a
sent code, without ever seeing the flow secret that keys it), `roundTrip` (`begin`, which stores
what a return will need and answers the `state` to send), `provider(key)` and `accountCreation()`.
`record(entry)` writes to the access log on the flow's behalf. Two more are optional and serve the pace of
the passwords (§2.2): `client`, the network client as the rate limits count it, and `knownDevice(email)`,
which answers the device this browser is known by for an address, or null.

`AuthResult` is one of:

| Outcome | Meaning |
|---|---|
| `success` | with `subject` for an identifier; `satisfied` names further methods proven (`idp-mfa`); `external` is what a `complete` validated |
| `challenge` | a code was sent: the descriptor (`channel`, masked `destination`, `expiresAt`, `resendAt`) |
| `redirect` | the browser must go elsewhere: `binding: 'redirect'` with a `url`, or `binding: 'post'` with a `url` and form `fields` (the shape SAML will need) |
| `pending` | an external round trip has not come back yet |
| `fail` | a `reason` in upper case. `recoverable` keeps the flow alive; `remaining` and `retryAt` travel to the client |

**Rules for writing one.** A refusal is a code, never a sentence: the console translates, the
backend does not. A failure before the subject is proven ends the flow unless it is `recoverable`.
The subject an identifier returns is loaded again by the engine and judged by the same rule as
every other login (§8), so a consumer's method cannot let in a blocked account by forgetting to
ask. A method whose code the store does not check (a TOTP-like one) has an attempt reserved by the
engine before `verify` runs, so parallel guesses meet the ceiling instead of racing past it.

---

## 4. The built-in methods

| `id` | Kind | Planes | Input | Notes |
|---|---|---|---|---|
| `password` | identifier | both | `email`, `password` | every failure before a verified password is `AUTH_INVALID_CREDENTIALS` (docs/API_V5.md §2.1), or 429 `AUTH_TOO_MANY_ATTEMPTS` when the address is slowed down (§2.2), which checks no password; `PASSWORD_TO_BE_CHANGED` after it |
| `totp` | verifier | both | `code` | a code presented again after it was accepted answers as a wrong one, and either counts for the ceiling of the subject (§2.2). Enrolled when the subject has `mfaEnabled` |
| `email-otp` | both | both | identifier: `email` on `start`, `code` on `step`; verifier: `code` | needs `challengeDeliveryManager`. Enrolled when the address is confirmed |
| `oidc` | identifier | both | `provider` (a key), optional `returnTo` (a path) on `start`; nothing on `step` | needs `openid-client`. PKCE `S256` and `nonce` always |

**`email-otp` as an identifier does not reveal whether an address has an account.** An unknown
address gets the same 202, the same descriptor and the same write to the flow row, with a code
nobody receives. The delivery is scheduled after the response is decided and never awaited, because
the latency of a mail server is a stopwatch. The flow is bound to the subject its first send named:
a later send for another address costs the same and delivers nothing. The destination is always
the address on file, never one taken from the body.

**`email-otp` as a verifier** sends only to a confirmed address: an address nobody proved is not a
channel a second factor may travel on.

---

## 5. The life cycle of a flow

### 5.1 Routes

| Tenant plane | Control plane | Rate limit per IP | What it does |
|---|---|---|---|
| `GET /auth/flow/options` | `GET /system/auth/flow/options` | 60/min | the identifiers of the plane, without writing anything |
| `POST /auth/flow/start` | `POST /system/auth/flow/start` | `AUTH_RATELIMIT_MAX` per `AUTH_RATELIMIT_WINDOW` (10/min) | runs the identifier named by `method` |
| `POST /auth/flow/step-up` | `POST /system/auth/flow/step-up` | as `start` | the same, for the session of the request: a step-up (§8.5) |
| `POST /auth/flow/step` | `POST /system/auth/flow/step` | 10/min | answers the current stage, or starts an enrolment with `action: 'enrol'` |
| `POST /auth/flow/challenge` | `POST /system/auth/flow/challenge` | 5/min | sends a code again, within the ceilings |
| `POST /auth/flow/cancel` | `POST /system/auth/flow/cancel` | none | ends the flow of the credential, if any. Always `{ ok: true }` |
| `GET /auth/flow/return/:method` | `GET /system/auth/flow/return/:method` | 20/min | the browser's return from a provider |

The per-IP limits sit on top of the per-flow and per-subject ceilings of §2.2, which are the real
gates. The control-plane routes exist only where `/system/*` is mounted, that is with a `tenants`
block. On the tenant plane the tenant is resolved as on any unauthenticated route: header or
subdomain (docs/API_V5.md §2.2); the return is the exception (§5.5).

A body carries `method` and, in bearer mode, `flow`; every other field goes to the method. The
query string is never read as input.

### 5.2 Answers

**200: the session.** The same body the v4 login returned: the user, `token`, `refreshToken` and
`securityPolicy: { mfaPolicy }`. In cookie mode `token` and `refreshToken` are `null` and the
session cookies are written. The flow cookie is cleared.

**202: a partial authentication**, never 200:

```json
{
  "flow": "vf1.<routing>.<flowId>.<secret>",
  "expiresAt": "2026-09-24T10:10:00.000Z",
  "stage": {
    "options": [
      { "id": "totp", "kind": "verifier" },
      { "id": "email-otp", "kind": "verifier",
        "challenge": { "channel": "email", "destination": "d***@a***.com",
                       "expiresAt": "2026-09-24T10:05:00.000Z", "resendAt": "2026-09-24T10:00:30.000Z" } }
    ]
  }
}
```

`flow` is the credential in bearer mode and `null` in cookie mode, where it travels in a cookie.
An option carries `challenge` once a code was sent, `enrol` (`true`, then the setup
`{ secret, uri, qrCode }` once the enrolment started) when the stage demands an enrolment, and
`action` (`{ type: 'redirect', url }` or `{ type: 'post', url, fields }`) when the browser must go
elsewhere. **Codes and identifiers only, never a label**: the console draws its own.

**4xx: a refusal**, the usual error body (`statusCode`, `error`, `code`, `message`) plus
`remaining` (attempts left) and `retryAt` (when a refused send may be asked again) where they
apply. A refusal that ends the flow also clears its cookie. The codes are in §11.

`GET /auth/flow/options` answers `{ options: [{ id, kind }], accountCreation }`: the `oidc` option
carries `providers`, the keys of the providers active for this plane and tenant, and the tenant
plane adds the account creation mode (docs/API_V5.md §2.5). A client draws its buttons from it.

### 5.3 A login in requests

**Password, no second factor.** `POST /auth/flow/start { method: 'password', email, password }`
answers 200 with the session. No flow row is ever written: a login that closes in one request needs
none.

**Password, then TOTP.** `start` answers 202 with `totp` in the options; the row now holds the
proven subject. `POST /auth/flow/step { method: 'totp', code }` answers 200. A wrong code answers
401 `FLOW_CODE_INVALID` with `remaining`; the fifth ends the flow with `FLOW_ATTEMPTS_EXHAUSTED`.

**Forced enrolment.** Under `MANDATORY`, a subject with no factor gets a stage whose option is
`{ id: 'totp', kind: 'verifier', enrol: true }`. `step { method: 'totp', action: 'enrol' }` answers
202 with the setup; the client shows the QR code, and `step { method: 'totp', code }` enrols the
factor and completes the login in the same request. The secret is generated on the server and waits
encrypted in the row: the client never sends one.

**Email code as identifier.** `start { method: 'email-otp', email }` answers 202 with the
challenge; `step { method: 'email-otp', code }` identifies the subject and continues with the flow
chosen for its roles. `challenge { method: 'email-otp', email }` sends again: the flow stays bound
to the subject its first send named, so a different address in a later send costs the same and
delivers nothing.

**OIDC.** `start { method: 'oidc', provider: 'google', returnTo: '/orders' }` answers 202 with
`action: { type: 'redirect', url }`. The browser goes to the provider and comes back to
`/auth/flow/return/oidc`, which records the validated claims in the row and answers **303** to the
plane's `returnUrl`, with `?returnTo=/orders` when one was given and `#returnCode=<code>` in the
fragment. The console reads the code from the fragment, removes it from the address, and calls
`step { method: 'oidc', returnCode }` with its flow credential; only there is the subject resolved
(§7) and the session issued, or the next stage asked. A step that arrives before the browser does
answers 409 `IDP_RETURN_PENDING` and may be repeated; one without the code, or with another, is a
wrong code (§5.5).

### 5.4 The flow credential

`vf1.<routing>.<flowId>.<secret>`, 32 bytes of secret from the CSPRNG, the same format family as
the refresh credential (`vs1`, docs/AUTHORIZATION_V5.md §9.1). The `routing` segment is the tenant
id, or `ctl` on the control plane and in single tenant; it is checked against the container the
request resolved and never used to choose one, so a credential of another tenant answers 403
`TENANT_MISMATCH`. Only the SHA-256 of the secret is stored.

| Mode | Where it travels |
|---|---|
| cookie (default) | a signed httpOnly cookie, `SameSite=Strict`: `auth_flow` with path `/auth/flow`, `control_flow` with path `/system/auth/flow`, both under `COOKIE_PATH_PREFIX` |
| bearer | the `flow` field of the body |

**Never the `Authorization` header.** The tenant resolution and the authentication hook both read
that header, and a flow credential is not a session. It is not a JWT, so the hook never mistakes one
for a token: this is what removed the list of routes the v4 temporary token could reach. For the
same reason every JWT that carries a `role` claim is refused everywhere with 401: the framework
signs none, and a temporary token of the old login still alive across the deploy would otherwise pass for a
session.

**One live proven flow per subject.** A flow holds its subject's slot only once the subject is
proven (the first stage passed); from then on a new proven flow of the same subject evicts the old
one in the same statement, and the old credential finds nothing. A flow not yet proven (an
`email-otp` identifier with only an address, an OIDC login waiting for the return) evicts nobody.
Every write that changes what a flow stands for moves its `version`: a stage that advances, a round
trip that begins, a `state` that is spent, the result of a return, the end and the cancellation. A
step goes on only with the row its own write returned, so two steps racing each other have one winner
and the loser gets `FLOW_REQUIRED`. The counts of sends and attempts leave `version` where it is: their
condition is the ceiling.

**A flow is good for one session.** It is retired before the session is issued, whatever happens
next. A retired row keeps no secret and no subject slot, and stays until its sends leave the
24-hour window, because deleting it would reset the count a restart must not reset.

**A flow ends with the sessions of its account.** Whatever renews the `external_id` (a new password by
any route, `invalidate-tokens`, an unregister) and the block of an account or of an operator retire
its logins and step-ups in progress in the same transaction: a stranger who had proven the old
password and still owed the second factor finds `FLOW_REQUIRED`. The sends and the wrong codes stay
counted, under the new identifier, so ending the sessions resets no ceiling.

### 5.5 The return from a provider

The return is a browser navigation from another site: it carries no token and, with the header
resolver, no tenant header, and a `SameSite=Strict` cookie is not sent on it. It is bound to its
flow by the parameter the protocol itself gives back, `state` in OIDC, in the form
`st1.<routing>.<secret>` (128 bits of secret, about 63 bytes, sized to fit the 80 bytes SAML allows
`RelayState`). The `routing` chooses the container, the secret is looked up by hash **inside** it,
so an altered routing finds nothing; a tenant the request declares by subdomain or header that
disagrees is 403 `TENANT_MISMATCH`. This is not the tenant in the query string that v5 forbids:
that was a declaration believed, this is an address checked against a row written when the tenant
was resolved the normal way.

The return **never issues a session**. It records what the method validated in the row and answers
303 to `returnUrl`. The session is issued by the next `step`, which needs two things together: the
flow credential, and the **return code** the return has just made.

**Why the credential alone is not enough.** The address of the provider can be sent to somebody
else. Whoever starts a flow, sends its address to a victim and waits holds the flow and not the code:
the victim signs in at the provider, and the code lands in the victim's browser. That browser holds
the code and no flow, so it cannot spend it either. In the other direction, a login CSRF (an attacker
landing their own provider code on the victim's browser) ends in the attacker's row. Only the browser
that started the flow and came back from the provider holds both.

**The return code** is 32 random bytes in base64url (43 characters), made by a return that succeeded.
The row keeps its SHA-256 alone, inside the encrypted `external`. It travels in the **fragment** of
the redirect, always last: `https://console/login#returnCode=<code>`. A fragment never reaches a
server, a proxy log or a `Referer`. A `returnUrl` that already has a fragment keeps it: a route takes
the code as its query (`#/login?returnCode=<code>`), a list of parameters as one more
(`#tab=1&returnCode=<code>`). The answer is never cached, and neither the flow, nor a log line, nor
the access log shows the code. `returnTo` is kept as a path only (no scheme, no `//host`, no
backslash, no control character), so the redirect cannot leave the configured console.

**Every method that comes back from a provider asks for it**, on both planes: a login, a stage after
the identifier, a step-up. The check is the engine's, before the method sees the return, so a
consumer's own authenticator with a `complete` has it without writing a line.

- A missing or wrong code answers 401 `FLOW_CODE_INVALID` with `remaining`, as a wrong OTP does, and
  is an attempt of the flow: at `otpMaxAttempts` the flow ends with `FLOW_ATTEMPTS_EXHAUSTED`. Nothing
  of the identity behind the return is read or written.
- The right code is spent before the return is looked at. Of two steps at the same instant one goes
  on and the other gets `FLOW_CODE_INVALID`.
- A page that reloads the return address gets `FLOW_REQUIRED` and no second code: the `state` is
  spent before the provider is asked, so two returns at the same instant make one exchange. It stays
  spent when the `complete` of a method of your own throws: the flow is still open, and `challenge`
  starts another round trip. If the first code is lost with the page, `challenge { method: 'oidc', provider }` with the
  same flow credential goes out again, and drops the earlier result and its code; a new `start` works
  too.

A failed return (the person declined, the provider refused, a claim did not validate) still
redirects, spends the `state` as a success does, and makes no code. The refusal is written in the
row: the next `step`, which needs no code, answers it (`IDP_DENIED`, `IDP_RETURN_INVALID`, or a
consumer method's own code) and ends the flow, and the access log has `stage.failed` at the return and
`login.failed` at the step. A console that lands without a `returnCode` therefore calls `step` all the
same, to read why. Without a `returnUrl` the return answers 200 `{ ok, returnCode }` (`{ ok: false }`
on a failure) instead of redirecting, to whoever made that request and to nobody else.

---

## 6. Identity providers

### 6.1 Where a provider is declared

**By the deployment**, in `authFlows.ts` under `providers` for a plane. It serves the single-tenant
case and the control plane (operators logging in with the company IdP). The client secret is only
the **name** of an environment variable (`clientSecretEnv`), read once at boot, kept out of every
global and every log line; it rotates with a restart.

**By tenant**, in the `identity_provider` table of the control plane, written by a platform operator
with the `tenants` capability:

| Method | Path | Notes |
|---|---|---|
| GET | `/tenants/:id/identity-providers` | never the client secret |
| POST | `/tenants/:id/identity-providers` | `{ key, type: 'oidc', status?, config, clientSecret? }`. Validated in shape, without calling the provider |
| GET | `/tenants/:id/identity-providers/:key` | with `hasClientSecret`, never the secret |
| PUT | `/tenants/:id/identity-providers/:key` | `config` is replaced whole; `clientSecret` absent keeps the stored one, `null` removes it |
| DELETE | `/tenants/:id/identity-providers/:key` | removes the row and its secret |

The secret is encrypted by the data layer with the key of the MFA secrets (`MFA_DB_SECRET`, falling
back to `JWT_SECRET`; docs/SECURITY_MFA.md says how to change it), and the manager hands it back
decrypted only to the login. **Never in
`tenant.config`**: that object is serialized to whoever reads the tenant.

The settings of a provider, the same rules for both sources:

| Setting | Rule |
|---|---|
| `issuer` | an https URL; discovery reads `/.well-known/openid-configuration` from it, cached for an hour |
| `clientId` | required |
| `redirectUri` | an absolute URL, explicit, never derived from the `Host` header: `https://<api>/auth/flow/return/oidc` |
| `scopes` | default `openid email profile` |
| `tokenAuthMethod` | `client_secret_basic` (default) or `client_secret_post`. Without a secret the client is public, and PKCE binds the code |
| `linkByEmail`, `emailDomains` | §7. `linkByEmail` needs a non-empty `emailDomains` |
| `jit` | `{ enabled, roles }`, tenant plane only, never the `admin` role |
| `mfa` | `{ trust: 'amr' \| 'acr', values: [...] }`, §6.3 |

Anything else is refused: `config` is stored in clear, so a secret put there by mistake must not be
accepted. A key is lowercase letters, digits, `-` or `_`.

### 6.2 Which provider a login gets

On the tenant plane of a multi-tenant deployment, a tenant's own **active** provider comes first,
then the deployment's of the same key. A **disabled** provider of the tenant hides the deployment's
of the same key, because the operator switched that key off for that customer. Elsewhere only the
deployment's providers exist. `GET /auth/flow/options` lists the resulting keys.

### 6.3 The provider's second factor (`idp-mfa`)

By default the provider's MFA **does not count**: `amr` and `acr` are a third party's claims, as
reliable as its configuration. A provider declared with `mfa: { trust: 'amr', values: ['mfa',
'hwk', 'otp'] }` (or `trust: 'acr'`, in which case the request asks for it with `acr_values`)
satisfies the pseudo-method `idp-mfa` when the ID token carries one of the values. `idp-mfa` counts
where a stage lists it and for the MFA floor (§8.2), nowhere else.

---

## 7. Linking and just-in-time provisioning

An identity at a provider is resolved to a subject in this order, and nothing else:

1. **An existing link** on the four keys `(plane, provider, issuer, subject)`, never on the address.
   The linked account is judged as any login judges it.
2. **A link by address**, only where the provider declares `linkByEmail`, only for an address the
   provider says it verified (`email_verified: true`), only in one of its `emailDomains`. The link is
   created and `idp.linked` is logged.
3. **An account created just in time**, only on the tenant plane, only where the provider turns
   `jit` on, only for a verified address, never with the `admin` role, never over an existing
   account, and as the tenant's account creation mode allows (docs/API_V5.md §2.5): under `invite`
   only for an address in the provider's `emailDomains`; under `approval` the account is created
   waiting and already linked, and the login answers `ACCOUNT_PENDING_APPROVAL`; under `open`
   freely. The account is born confirmed, with a password nobody knows. `idp.provisioned` is logged.
4. Otherwise 403 `IDP_IDENTITY_NOT_LINKED`, logged as `idp.rejected`.

`sub` is unique per issuer only, and an address changes, is recycled and is unverified on many
providers: linking by address is the classic door to an account takeover, which is why each step
after the first is opt-in.

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/auth/identities` | authenticated | the caller's own links |
| DELETE | `/auth/identities/:id` | authenticated | removes one; another subject's answers 404 |
| GET | `/users/:id/identities` | capability `users` | the links of a user |
| POST | `/users/:id/identities` | capability `users` | `{ provider, issuer, subject }`: never an address alone |
| DELETE | `/users/:id/identities/:linkId` | capability `users` | |

A user can see and remove their links, not add one: the self-service link is deferred (§12).

---

## 8. Sessions and the second factor

### 8.1 Who may log in

One rule, asked the same way by every door (the identifier, every step, the renewal, the resolution
of a provider login): on the tenant plane a valid row, a confirmed address, not blocked, not waiting for
approval (`mayLogIn`); on the control plane, not blocked. The cause of a refusal goes to the log;
the client gets `AUTH_INVALID_CREDENTIALS`, except after a provider login, where a waiting account
gets `ACCOUNT_PENDING_APPROVAL` because the provider has just proved the person owns it.

### 8.2 The MFA floor

The effective policy (docs/SECURITY_MFA.md) is applied **by the engine, not by the flow**. Under
`MANDATORY` a flow that would close with only the identifier gets one more stage: the factors the
subject has enrolled among those the plane names, and TOTP; with none enrolled, an enrolment in
`totp`. No configuration can lower it, because a floor a line of configuration can lower is not a
floor. `idp-mfa` from a trusted provider counts as the second factor. Under `OFF` no new factor can
be enrolled, in the flow or outside it, but whoever already has one keeps being asked for it. An
enrolment is offered inside the flow only to a subject with no factor at all, the same rule as the
409 `MFA_ALREADY_ENABLED` of the management routes; a stage that nobody can satisfy ends the flow
with 403 `FLOW_ENROLMENT_REFUSED`.

### 8.3 The session

The end of a flow issues the session **once**, the same session and refresh rotation as always
(docs/AUTHORIZATION_V5.md §9). The `session` row gains `auth_methods`, the methods the login
satisfied (for example `{password,totp}` or `{oidc,idp-mfa}`): whether a session was born without a
second factor is a fact that cannot be reconstructed afterwards. It also gains `authenticated_at`,
the moment the person last proved to be there, which the access token carries as `auth_time`
(§8.5). `reset_external_id_on_login` rotates the identifier once, at the end, on the tenant plane
only.

### 8.4 The MFA management routes

`/auth/mfa/setup`, `/auth/mfa/enable`, `/auth/mfa/disable` and the `/system/auth/mfa/*` twins remain
as account management, and they need a **complete session**: no temporary token exists any more.
`enable` no longer issues a session, because the forced enrolment it served now happens inside the
flow. Enrolling, replacing or removing a factor is an operation on an account already
authenticated; only the enrolment `MANDATORY` imposes lives in the login. All of them also need a
fresh one (§8.5). `setup` keeps its secret on the server, encrypted, for ten minutes, and `enable`
takes only the code: 400 `MFA_SETUP_EXPIRED` when no secret is waiting.

### 8.5 Step-up

A route declared with `freshAuth: true` (docs/AUTHORIZATION_V5.md §10) answers only to a session
whose person proved to be there within the last `STEP_UP_MAX_AGE` seconds (300 by default,
docs/CONFIGURATION_V5.md). The framework marks `POST /tenants/:id/impersonate`, `/auth/mfa/setup`,
`/auth/mfa/enable`, `/auth/mfa/disable` and `/system/auth/mfa/setup` and `/enable`: the operations
that give a stolen session a power that outlives it. For the same reason it marks the routes with which
an administrator gives a credential to somebody else's account: `POST /users/:id/password/reset`,
`/users/:id/mfa/reset` and `/users/:id/identities`. `POST /auth/unregister` is marked too, since
the person cannot undo it alone. Its step-up asks for the second factor of whoever has one, so the
password by itself closes no account.

**The moment.** `session.authenticated_at` is written by the login and moved only by a step-up. The
access token carries it as `auth_time`, in seconds, so the check reads a signed claim and costs no
query. A renewal copies it from the row and never moves it: renewing is not proving again.

**The refusal.** After the role gate, a stale session gets **403 `STEP_UP_REQUIRED`** with
`maxAge` (the window, in seconds) in the body. 403 and not 401: a client that reads 401 as "the
session is over" would send to the login page someone who only has to confirm. A credential no
step-up can make fresh gets **403 `STEP_UP_NOT_AVAILABLE`** instead, and only a new login helps: an
impersonation token (whoever impersonates does not know the person's credentials), an integration
token (nobody stands behind it), and a stale token with no `sid` (nothing to confirm).

**The flow.** `POST /auth/flow/step-up` (`/system/auth/flow/step-up` on the control plane) needs an
authenticated session and takes the same body as `start`. It opens a flow with `purpose: 'step-up'`,
the `sid` of the session and its subject, and goes on through the usual `step`, `challenge`,
`cancel` and `return`, with the same methods and the same MFA floor as a login: a subject with a
second factor is asked for it again. The routes after `step-up` are public and read the purpose
from the flow row, never from the request.

- The identified subject must be the session's own, or the flow ends with
  `AUTH_INVALID_CREDENTIALS`, the same uniform answer as any failed identifier.
- The end **does not open a session**: it writes `authenticated_at` and `auth_methods` on the
  session it started from and answers 200 `{ token, authenticatedAt, maxAge }`, a new access token
  with the same `sid`. The refresh credential does not rotate. In cookie mode `token` is `null` and
  only the access cookie is replaced.
- A session revoked or expired meanwhile ends the flow with 403 `STEP_UP_NOT_AVAILABLE`.
- A step-up is a flow of its subject like a login, so opening one retires the other flows of that
  subject, a login in another tab included, and the other way round.

A client that meets `STEP_UP_REQUIRED` runs the step-up and repeats the request. The manifest names
the route as `auth.flowStepUp` (docs/API_V5.md §7).

---

## 9. The access log

A table, `access_log`, in every container: the events of a tenant's users in that tenant's
container, the platform's in the control plane, with `scope` telling them apart where both share a
container. Exporting or destroying a tenant carries its accesses with it, and an operator reads a
customer's accesses only by impersonating, which leaves its own trace. A row written while an operator
acts as a user carries the `impersonation_id`, whose request names the operator.

**Events**, a closed list that the manager enforces: `login.succeeded`, `login.failed`,
`flow.started`, `stage.passed`, `stage.failed`, `challenge.sent`, `challenge.refused`,
`flow.expired`, `flow.exhausted`, `idp.linked`, `idp.unlinked`, `idp.provisioned`, `idp.rejected`,
`account.pending`, `account.approved`, `mfa.enrolled`, `mfa.disabled`, `mfa.blocked`,
`mfa.emergency_reset`, `logout`, `session.revoked`, `session.reuse_detected`, `tokens.invalidated`,
`step-up.succeeded`, `step-up.failed`. A step-up writes `step-up.*` where a login would write
`login.*`, with the `sid` it confirms. `mfa.blocked` is one row when a subject reaches the ceiling of
wrong codes across flows (§2.2), not one per refusal after it. `mfa.emergency_reset` is the reset at
boot (docs/SECURITY_MFA.md), written without an address because no request carries it. A successful
renewal is deliberately not an event: it happens every hour for every live session, and the session
row keeps `last_used_at`.

**Columns**: `id` (UUID v7), `occurred_at`, `scope`, `event`, `outcome` (`success` or `failure`),
`code`, `subject_id` (the `externalId`, null when the subject is unknown), `methods`, `provider`,
`flow_id`, `sid`, `ip`. Nothing else: no user agent, no address tried for an unknown subject, never a
password, a code, a secret, a token or a claim. The IP is truncated to /24 (IPv4) or /48 (IPv6),
which, unlike a hash, cannot be reversed by trying every address; `ACCESS_LOG_IP=none` drops it.

**A write never fails a login.** One insert on the handle of the request, awaited inside a `try`:
awaited because the tenant's handle is given back when the response ends, and a later write would
use a handle somebody else holds. The process log line is written whatever happens to the row. An
`email-otp` identifier writes on both branches, so the log does not become the stopwatch the
delivery was moved out of.

**Reading**: `GET /access-log` and `/access-log/count` for the tenant's `admin`,
`GET /system/access-log` and `/count` with the `access-log` capability (granted to
`system:auditor`, implicit for `system:admin`). Magic Query over a closed list of fields; read-only.

**Retention**: 90 days on the tenant plane, 180 on the control plane (`ACCESS_LOG_RETENTION_DAYS`,
`ACCESS_LOG_CONTROL_RETENTION_DAYS`), purged every hour by the built-in `retention` job where the
scheduler is on, by `npx volcanic access-log --purge [--tenants]`, and opportunistically on one write
in fifty (docs/CONFIGURATION_V5.md §4).

---

## 10. Without a data layer

Without an `AuthFlowManagement` only the logins that close in one request work: `password` with no
stage that applies. A second step with no memory is a second step that counts no attempts, so a
plane that lists a stage that is not optional, `email-otp`, `oidc` or a `MANDATORY` policy refuses
the boot, and an optional stage that turns out to apply at a login answers 503
`AUTH_FLOW_NOT_AVAILABLE`. The five ports (docs/MANAGERS_V5.md §13 to §17) are Null Objects by
default and `@volcanicminds/backend/db` implements four of them; `ChallengeDeliveryManagement` is
always the consumer's, because the backend emits data, not presentation.

---

## 11. Refusals

| Code | Status | Ends the flow | When |
|---|---|:---:|---|
| `AUTH_INVALID_CREDENTIALS` | 401 | yes | any failure of an identifier before the subject is proven, and a subject that may no longer log in |
| `AUTH_TOO_MANY_ATTEMPTS` | 429 | | five passwords already wait their turn on this address (§2.2); `retryAt` and `Retry-After` say when |
| `AUTH_INPUT_INVALID` | 400 | when a flow exists | a malformed address, password or `returnTo` |
| `PASSWORD_TO_BE_CHANGED` | 403 | | the password verified and has expired |
| `FLOW_REQUIRED` | 401 | yes | no credential, a malformed or unknown one, a retired flow, a race lost to another step, a configuration changed under the flow |
| `FLOW_EXPIRED` | 401 | yes | the flow outlived `flowTtl` |
| `FLOW_METHOD_NOT_ALLOWED` | 403 | on a refused identifier | a method the plane or the stage does not offer, or an identifier the chosen flow does not accept |
| `FLOW_CODE_INVALID` | 401 | | a wrong or replayed code, or a provider's return without its `returnCode` (§5.5); `remaining` says how many are left. The last one answers `FLOW_ATTEMPTS_EXHAUSTED` |
| `FLOW_CODE_EXPIRED` | 401 | | the sent code expired or was used: ask for another |
| `FLOW_SEND_LIMIT` | 429 | | a send over a ceiling; `retryAt` says when |
| `FLOW_ATTEMPTS_EXHAUSTED` | 401 | yes | `otpMaxAttempts` wrong codes in this flow, or the ceiling of the subject across flows (§2.2), and only then with a `retryAt` |
| `FLOW_ENROLMENT_REFUSED` | 403 | yes | the stage demands an enrolment the policy or the subject's factors do not allow |
| `AUTH_FLOW_NOT_AVAILABLE` | 503 | | the step needs a flow row and the build has no flow store (§10) |
| `MFA_NOT_AVAILABLE` | 503 | | a TOTP step in a build without an MFA manager |
| `TENANT_MISMATCH` | 403 | | the credential or `state` routes to another tenant than the request's |
| `IDP_UNKNOWN_PROVIDER` | 400 | yes | no active provider with that key here |
| `IDP_UNAVAILABLE` | 502 | yes | the provider's discovery failed |
| `IDP_RETURN_PENDING` | 409 | | the step arrived before the browser came back |
| `IDP_RETURN_INVALID`, `IDP_DENIED` | 401 | yes | the return failed (a claim that does not validate / the person or the provider declined); answered by the next step (§5.5) |
| `IDP_IDENTITY_NOT_LINKED` | 403 | yes | §7 |
| `ACCOUNT_PENDING_APPROVAL` | 403 | yes | the account behind a provider login awaits an administrator |
| `SYSTEM_USERS_NOT_AVAILABLE` | 503 | | a control-plane flow route in a build without platform identities |
| `STEP_UP_NOT_AVAILABLE` | 403 | yes | a step-up asked with a credential that cannot be confirmed, or for a session closed meanwhile (§8.5) |

`STEP_UP_REQUIRED` (403) is not a flow refusal: a `freshAuth` route answers it to a stale session
(§8.5).

A refusal code of a consumer's authenticator passes through as 401 with that code.

---

## 12. Deferred

**SAML.** The contract already has what it needs: `complete` with a posted form, `stateParam` for
`RelayState`, `action: { type: 'post', url, fields }`, a `state` short enough for SAML's 80 bytes,
and the `identity_provider.type` column. The method and its library do not ship yet.

**Self-service linking** (after 5.0). A user with a live session adding a provider account is a
back door for whoever steals that session for an hour: the link outlives password changes, logouts
and even a rotation of `external_id`. It will come with a flow of another purpose that asks for a
fresh re-authentication first, that is with step-up (§8.5). Until then links are created by the
three routes of §7, by an administrator, or not at all.

**SMS and social logins.** `ChallengeChannel` already has `'sms'`, and `ChallengeDeliveryManagement`
will carry it; a social login is an OIDC provider or a consumer's authenticator with `initiate` and
`complete` (the test suite has one, `test/lib/fixtures/authenticators.ts`). No built-in method ships
for either.

**Step-up.** `auth_methods` on the session is what it will read; nothing asks for it yet.
