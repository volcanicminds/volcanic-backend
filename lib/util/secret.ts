'use strict'

/**
 * Startup hardening for cryptographic secrets (JWT, refresh, cookie).
 *
 * Rationale: @fastify/jwt already refuses to register with a falsy secret
 * (`assert(options.secret, 'missing secret')`), but it happily accepts a WEAK
 * one (short, default or low-entropy), which makes signed tokens forgeable.
 * For B2B/enterprise usage we fail fast with an actionable message instead.
 *
 * Policy:
 *  - missing/empty     -> always fatal (process.exit(1))
 *  - weak (short/known/low-entropy):
 *      - production     -> fatal (process.exit(1))
 *      - non-production -> warning (tolerated, must be fixed before deploy)
 */

export const MIN_SECRET_LENGTH = 32
const MIN_DISTINCT_CHARS = 8

// Well-known / placeholder values that must never reach production.
const COMMON_WEAK_SECRETS = new Set([
  'secret',
  'secretkey',
  'secret-key',
  'jwtsecret',
  'jwt_secret',
  'jwt-secret',
  'your-secret',
  'your-secret-key',
  'your_jwt_secret',
  'changeme',
  'change-me',
  'please-change-me',
  'password',
  'passw0rd',
  'admin',
  'default',
  'test',
  'testing',
  'example',
  'mysecret',
  'supersecret',
  'topsecret',
  'token',
  'volcanic',
  '123456',
  '12345678',
  '123456789',
  'qwerty',
  'letmein'
])

export type SecretCheck = { ok: boolean; missing: boolean; reason?: string }

/**
 * Pure validator: returns the verdict without side effects (testable).
 */
export function validateSecretStrength(value: string | undefined): SecretCheck {
  if (!value || value.trim().length === 0) {
    return { ok: false, missing: true, reason: 'missing or empty' }
  }

  const v = value.trim()

  // Check the denylist BEFORE the length check, using a substring match: a weak
  // value padded to reach the minimum length (e.g. "changeme" + filler) must
  // still be rejected. An exact-match-after-length check would be dead code,
  // since every denylisted token is shorter than MIN_SECRET_LENGTH.
  const lower = v.toLowerCase()
  const weak = [...COMMON_WEAK_SECRETS].find((w) => lower.includes(w))
  if (weak) {
    return { ok: false, missing: false, reason: `a well-known/default value ("${weak}")` }
  }

  if (v.length < MIN_SECRET_LENGTH) {
    return { ok: false, missing: false, reason: `too short (${v.length} chars, minimum ${MIN_SECRET_LENGTH})` }
  }

  const distinct = new Set(v).size
  if (distinct < MIN_DISTINCT_CHARS) {
    return { ok: false, missing: false, reason: `low entropy (only ${distinct} distinct characters)` }
  }

  return { ok: true, missing: false }
}

/**
 * Enforce the policy. Exits the process on a fatal condition.
 *
 * @param name human-readable env var name (for the message)
 * @param value the secret value
 * @param opts.prod whether we are running in production
 */
export function assertSecretStrength(name: string, value: string | undefined, opts: { prod: boolean }): void {
  const { ok, missing, reason } = validateSecretStrength(value)
  if (ok) return

  const hint = `Set a strong random value (>= ${MIN_SECRET_LENGTH} chars), e.g. \`openssl rand -base64 48\`.`

  // Missing is always fatal; weak is fatal only in production.
  if (missing || opts.prod) {
    if (globalThis.log?.f) globalThis.log.fatal(`Startup Security: ${name} is ${reason}. ${hint}`)
    process.exit(1)
  } else {
    if (globalThis.log?.w)
      globalThis.log.warn(
        `Startup Security: ${name} is ${reason}. Tolerated in non-production but MUST be fixed before deploying. ${hint}`
      )
  }
}

/**
 * The keys the stored secrets are sealed with: the MFA seeds and the client secrets of the identity
 * providers. The data layer reads them (`lib/database/crypto.ts`); the boot only judges them.
 *
 * `MFA_DB_SECRET` falls back to `JWT_SECRET`, so a missing one stops nothing: it is said out loud in
 * production, because it ties two keys that must change separately. A `JWT_SECRET` replaced after a
 * leak would then lock out every account with a second factor.
 */
export function checkStoredSecretKeys(opts: { prod: boolean }): void {
  const current = process.env.MFA_DB_SECRET
  if (current) assertSecretStrength('MFA_DB_SECRET', current, opts)
  else if (opts.prod && globalThis.log?.w)
    globalThis.log.warn(
      'Startup Security: MFA_DB_SECRET is not set, so the MFA secrets and the client secrets of the identity providers are encrypted with JWT_SECRET. ' +
        'Rotating JWT_SECRET would make them unreadable: set MFA_DB_SECRET to a value of its own and MFA_DB_SECRET_PREVIOUS to the present JWT_SECRET.'
    )
  ;(process.env.MFA_DB_SECRET_PREVIOUS || '')
    .split(',')
    .map((key) => key.trim())
    .filter(Boolean)
    .forEach((key, i) => assertSecretStrength(`MFA_DB_SECRET_PREVIOUS[${i}]`, key, opts))
}
