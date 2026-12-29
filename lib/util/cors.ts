'use strict'

/**
 * CORS: the allowlist comes from the environment, and one combination refuses the boot.
 *
 * `origin: '*'` together with `credentials: true` is not a lax setting, it is a broken one:
 * browsers refuse to honour credentials against a wildcard origin, so cookie mode cannot work
 * cross-origin at all, and in bearer mode the wildcard leaves the API callable from any page
 * the user happens to visit.
 *
 * `CORS_ORIGINS` is a comma-separated allowlist, and `credentials` is granted only when that
 * allowlist is not a wildcard. A deployment that really wants a public API says so by writing
 * `CORS_ORIGINS=*`, which is a sentence someone typed rather than a default nobody read; in
 * production the variable is required, so the wildcard cannot arrive by omission.
 */

export type CorsOrigin = boolean | string | string[]

export type CorsCheck = { ok: boolean; fatal: boolean; reason?: string }

/** The @fastify/cors options these helpers read. Every other key passes through untouched. */
export type CorsOptionsLike = { origin?: unknown; credentials?: unknown; allowedHeaders?: unknown; exposedHeaders?: unknown }

/** True for every spelling of "any origin" that @fastify/cors accepts. */
export function isWildcardOrigin(origin: unknown): boolean {
  if (origin === true || origin === '*') return true
  if (Array.isArray(origin)) return origin.some((o) => o === '*' || o === true)
  return false
}

/**
 * The allowlist as @fastify/cors wants it.
 *
 * An unset variable yields the wildcard, so development keeps working out of the box; it is
 * `validateCorsOptions` that refuses that same wildcard in production, where the difference
 * between "not configured" and "configured as public" is the whole point.
 */
export function corsOriginFromEnv(raw?: string): CorsOrigin {
  const value = (raw ?? '').trim()
  if (!value || value === '*') return '*'

  const origins = value
    .split(',')
    .map((o) => o.trim())
    .filter((o) => o.length > 0)

  if (origins.length === 0) return '*'
  if (origins.includes('*')) return '*'
  return origins
}

/**
 * The tenant header in the preflight allowlist, wherever the backend reads one.
 *
 * A browser console on another origin sends the tenant header with its login, and a preflight
 * that does not list it blocks the request before the backend sees it: under the `header`
 * resolver no console could log in at all, and no test outside a browser could tell. Applied to
 * the effective options, so a project's own `config/plugins.ts` list gets the header too. A list
 * left unset is not touched: @fastify/cors then echoes whatever the preflight asks for.
 */
export function withTenantHeader<T extends CorsOptionsLike | null | undefined>(
  options: T,
  tenants: { strategy?: string; resolver?: string; headerKey?: string } | null
): T {
  if (!options || !tenants?.strategy || (tenants.resolver ?? 'header') !== 'header') return options
  const allowedHeaders = listing(options.allowedHeaders, [tenants.headerKey || 'x-tenant-id'])
  return allowedHeaders === options.allowedHeaders ? options : ({ ...options, allowedHeaders } as T)
}

/** `list`, a string or an array as @fastify/cors takes it, with the `names` it lacks. Unset stays unset. */
function listing(list: unknown, names: readonly string[]): unknown {
  const written = typeof list === 'string' ? list.split(',') : list
  if (!Array.isArray(written)) return list
  const present = new Set(written.map((h) => String(h).trim().toLowerCase()))
  const missing = names.filter((name) => !present.has(name.toLowerCase()))
  if (!missing.length) return list
  return typeof list === 'string' ? [list, ...missing].join(', ') : [...written, ...missing]
}

/** What a tus client sends: a preflight that does not list them stops the upload before it starts. */
const UPLOAD_REQUEST_HEADERS = [
  'Tus-Resumable',
  'Upload-Length',
  'Upload-Offset',
  'Upload-Metadata',
  'Upload-Defer-Length',
  'Upload-Concat',
  'X-HTTP-Method-Override',
  'X-Requested-With'
] as const

/** What it reads from the answers: unexposed, a browser hides them, and the client cannot resume. */
const UPLOAD_RESPONSE_HEADERS = [
  'Location',
  'Tus-Resumable',
  'Tus-Version',
  'Tus-Extension',
  'Tus-Max-Size',
  'Upload-Length',
  'Upload-Offset',
  'Upload-Metadata',
  'Upload-Defer-Length',
  'Upload-Concat',
  'Upload-Expires'
] as const

/**
 * The headers of the upload protocol in both lists, where a transfer manager is mounted: the
 * uploads follow the policy of every other route, origins included. An unset request list is not
 * touched, as above; an unset response list exposes nothing, so it is written.
 */
export function withTransferHeaders<T extends CorsOptionsLike | null | undefined>(options: T, mounted: boolean): T {
  if (!options || !mounted) return options
  return {
    ...options,
    allowedHeaders: listing(options.allowedHeaders, UPLOAD_REQUEST_HEADERS),
    exposedHeaders: listing(options.exposedHeaders ?? [], UPLOAD_RESPONSE_HEADERS)
  } as T
}

/** Whether credentials may be granted for this allowlist. Never against a wildcard. */
export function corsCredentialsFor(origin: CorsOrigin): boolean {
  return !isWildcardOrigin(origin)
}

/**
 * The verdict on the **effective** options, whoever wrote them: the framework default here,
 * or a `config/plugins.ts` in the consuming project. Pure, so it is testable without a boot.
 *
 * @param options the options handed to @fastify/cors
 * @param opts.prod production deployment
 * @param opts.configured whether `CORS_ORIGINS` was set (an explicit wildcard is a decision,
 *        an absent variable is an omission)
 */
export function validateCorsOptions(options: CorsOptionsLike | null | undefined, opts: { prod: boolean; configured: boolean }): CorsCheck {
  const origin = options?.origin
  const credentials = options?.credentials === true
  const wildcard = isWildcardOrigin(origin)

  if (wildcard && credentials) {
    return {
      ok: false,
      fatal: opts.prod,
      reason:
        '`origin: "*"` with `credentials: true` is refused by every browser, so cookie mode cannot work, ' +
        'and in bearer mode it leaves the API callable from any origin'
    }
  }

  if (wildcard && !opts.configured) {
    return {
      ok: false,
      fatal: opts.prod,
      reason: 'CORS_ORIGINS is not set, so every origin is allowed by omission rather than by decision'
    }
  }

  return { ok: true, fatal: false }
}

/**
 * Enforce the verdict. Fatal in production, a warning elsewhere: a developer running against
 * localhost must not be stopped by a variable that only matters once the API is reachable
 * from a browser that is not theirs.
 */
export function assertCorsOptions(options: CorsOptionsLike | null | undefined, opts: { prod: boolean }): void {
  const configured = (process.env.CORS_ORIGINS ?? '').trim().length > 0
  const { ok, fatal, reason } = validateCorsOptions(options, { prod: opts.prod, configured })
  if (ok) return

  const hint = 'Set CORS_ORIGINS to the comma-separated list of origins allowed to call this API.'

  if (fatal) {
    if (globalThis.log?.f) globalThis.log.fatal(`Startup Security: CORS is unsafe: ${reason}. ${hint}`)
    process.exit(1)
  } else if (globalThis.log?.w) {
    globalThis.log.warn(`Startup Security: CORS is unsafe: ${reason}. Refused in production. ${hint}`)
  }
}
