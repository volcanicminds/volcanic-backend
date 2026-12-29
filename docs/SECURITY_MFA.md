# Security: multi-factor authentication (v5)

`@volcanicminds/backend` ships a native second factor, TOTP, on both planes, and a code sent by email
(`email-otp`) that can serve as a second factor too. Both are methods of the login flow: how a
login asks for them, and how a consumer adds its own, is in docs/AUTH_FLOW_V5.md. This document is
about the **policy** that decides when a second factor is owed, and about the recovery paths.

## The policy

Four values, from the most permissive:

| Value | Enrolling a factor | Removing one's own factor | A login |
|---|---|---|---|
| `OFF` | refused, in the login and outside it | refused: an administrator resets it | whoever already has a factor is still asked for it |
| `OPTIONAL` (default) | allowed | allowed | asks for the factor of whoever has one |
| `ONE_WAY` | allowed | refused: an administrator resets it | as `OPTIONAL` |
| `MANDATORY` | allowed, and imposed | refused | **every** login needs a second factor; a subject with none enrols inside the login |

Three levels, and the first is a floor the others may only tighten (docs/CONFIGURATION_V5.md §4):

- `MFA_POLICY` (or `mfa_policy` in `config/general.ts`) for the deployment, which is the tenant
  plane's policy unless a tenant tightens it;
- `SYSTEM_MFA_POLICY` for the control plane, the platform's own operators; it defaults to
  `MFA_POLICY`;
- `config.mfa_policy` on a tenant's registry row, written by a platform operator with `PUT
  /tenants/:id`. A value weaker than the floor is refused with `MFA_POLICY_WEAKER`, an unknown one
  with `MFA_POLICY_INVALID`.

The effective policy of the caller travels back in `securityPolicy.mfaPolicy` of `/users/me`,
`/system/auth/me` and the body of a completed login, which is where a console decides what to offer.

**`MANDATORY` is applied by the flow engine, not by the flow configuration.** A project's
`config/authFlows.ts` cannot write a login without a second factor on a plane whose policy demands
one: the engine adds the stage, offering the factors the subject has enrolled or, with none, an
enrolment in TOTP (docs/AUTH_FLOW_V5.md §8.2). An OIDC login counts as having a second factor only
when its provider is declared trusted for it (`idp-mfa`).

**A policy nothing can honour refuses the boot.** `MANDATORY` with no `mfaManager` injected stops
the start, and so does `MANDATORY` on a plane where the `totp` method is not registered, because
the first login would lock everybody out. A tenant that asks for `MANDATORY` in such a build is
refused with `MFA_NOT_AVAILABLE`.

## The login

There is no second login step outside the flow and no temporary token. A login that owes a second
factor answers **202** with the stage it waits on, and the client answers it on the same flow:

```text
POST /auth/flow/start  { method: 'password', email, password }  -> 202, stage: [{ id: 'totp', kind: 'verifier' }]
POST /auth/flow/step   { method: 'totp', code: '123456' }        -> 200, the session
```

The flow credential travels in the `auth_flow` cookie (cookie mode) or in the `flow` field of the
body (bearer mode), never in `Authorization`. Five wrong codes end the flow with
`FLOW_ATTEMPTS_EXHAUSTED`. The wrong codes of a person are counted across flows too: after 10 in 15
minutes, or 50 in 24 hours, every step with a code answers `FLOW_ATTEMPTS_EXHAUSTED` with `retryAt`,
the right code included, until the window lets them in again (docs/AUTH_FLOW_V5.md §2.2). A TOTP code
presented again after it was accepted answers as a wrong one.

**Forced enrolment.** Under `MANDATORY`, a subject with no factor is offered
`{ id: 'totp', kind: 'verifier', enrol: true }`. `step { method: 'totp', action: 'enrol' }` answers
202 with `{ secret, uri, qrCode }`; the first right code enrols the factor and completes the login.
The secret is generated on the server and kept encrypted in the flow row until then: the client
never sends one. An enrolment inside a login is offered only to a subject with no factor at all, so
a stolen password can never replace a victim's factor.

## Managing one's own factor

With a complete session confirmed in the last `STEP_UP_MAX_AGE` seconds (403 `STEP_UP_REQUIRED`
otherwise), and never during a login:

| Tenant plane | Control plane | |
|---|---|---|
| `POST /auth/mfa/setup` | `POST /system/auth/mfa/setup` | generates a secret and a QR code; 409 `MFA_ALREADY_ENABLED` when a factor is active |
| `POST /auth/mfa/enable` | `POST /system/auth/mfa/enable` | `{ token }`: confirms with a code. 400 `MFA_SETUP_EXPIRED` when no setup of the last ten minutes is waiting. Issues no session |
| `POST /auth/mfa/disable` | | only under `OPTIONAL` |

Between the two calls the secret stays on the server, encrypted, and a second setup replaces it.
`enable` reads no secret from the request: whoever holds a session could otherwise enrol a factor of
their own choosing.

Replacing a factor goes through disable, or through a reset by an administrator.

## The key of the stored secrets

The TOTP secrets of both planes and the client secrets of the per-tenant identity providers are
encrypted with `MFA_DB_SECRET`. To change it:

1. set `MFA_DB_SECRET` to the new value and `MFA_DB_SECRET_PREVIOUS` to the old one, and restart;
2. leave both. A value read with a previous key is encrypted again with the current one at that
   moment: an MFA secret at the next login with a TOTP code, a client secret at the next login through
   that provider. The write replaces only the value that was read, and one that fails is a WARN in the
   log and never a failed login;
3. remove `MFA_DB_SECRET_PREVIOUS` when every enrolled person has logged in once and every provider has
   been used. A value still under the old key is unreadable from then on: reset that person's factor,
   or write that provider's client secret again.

`MFA_DB_SECRET_PREVIOUS` takes several keys, separated by commas, and only decrypts: nothing is ever
written with one. **Without `MFA_DB_SECRET` the key is `JWT_SECRET`**, and the boot says so with a
WARN in production, since replacing `JWT_SECRET` after a leak would make every second factor
unreadable. To give the stored secrets a key of their own, set `MFA_DB_SECRET` to a new value and
`MFA_DB_SECRET_PREVIOUS` to the present `JWT_SECRET`. If a leak is the reason for the change, the old
key stays able to read the values not yet encrypted again: reset the factors instead of waiting.

A project that encrypts values of its own with `encrypt` from `@volcanicminds/backend/db` reads them
with the previous keys too, and has to write them again itself: `encrypt(await decrypt(value))`. The
logins in progress across the restart are read with the previous key and need nothing.

## Recovery

**An administrator resets a user's factor**: `POST /users/:id/mfa/reset` with the `users`
capability on the tenant plane, `POST /system/users/:id/mfa/reset` with `system-users` on the
control plane. Grant that capability to whoever answers the support call.

**Emergency reset at boot.** For a deployment whose only administrator lost the device:

```bash
MFA_ADMIN_FORCED_RESET_EMAIL=admin@example.com
MFA_ADMIN_FORCED_RESET_UNTIL=2026-09-24T15:00:00.000Z
```

On start, if `UNTIL` is in the future and no more than ten minutes away, the framework disables the
factor of the identity with that address, looked up where the genesis puts the administrator: with
a `tenants` block, the **platform identity** (`system_user`) of the control plane; without, the
**user** of the control container. Further away than ten minutes, the boot stops; in the past, or
not a date, the variables are ignored. The reset writes an `mfa.emergency_reset` row in the access
log of the control container, under the scope of the identity it looked for (`control` with
tenants, `tenant` without): `success` with the subject, or `failure` with `NOT_FOUND` when the
address matches nobody. A row that cannot be written does not undo the reset; the process log keeps
the line. Remove both variables immediately after the recovery. A
tenant's own administrator is not reset this way: another administrator of that tenant resets it
with `POST /users/:id/mfa/reset`.
