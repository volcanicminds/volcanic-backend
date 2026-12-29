import type { FastifyRequest } from 'fastify'
import { httpError, type HttpErrorBody } from './httpError.js'

// Helpers for the admin-apex guards of every route that writes an account or a token. Role values
// may arrive as string codes (`['admin']`) or as `{ code }` objects; both are normalized here.

/** De-duped list of role codes from a roles value (accepts strings or `{ code }`). */
export function roleCodes(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const codes = value
    .map((r) => (typeof r === 'string' ? r : (r as { code?: string } | null)?.code))
    .filter((c): c is string => !!c)
  return [...new Set(codes)]
}

/** Whether a roles value grants the given role code. */
export function includesRole(value: unknown, code: string): boolean {
  return roleCodes(value).includes(code)
}

/**
 * Whether a user row is the sovereign founder of ITS OWN container.
 *
 * It is a column of the row, so the question is answered by the container the row lives in,
 * and two tenants can each have their own founder without knowing about each other. Asked of
 * the process environment, the same address would be the sovereign inside EVERY tenant, and
 * the answer would depend on how the process happened to be started rather than on anything
 * written down. `ADMIN_EMAIL` serves exactly one job, seeding the first identity on an empty
 * plane at boot (see lib/loader/genesis.ts); after that write nothing reads it again.
 */
export function isFounder(user: unknown): boolean {
  return (user as { isFounder?: unknown } | null)?.isFounder === true
}

/**
 * Every act on somebody's account, and who may do it to the sovereign founder: any admin, the
 * founder alone (its credentials), or nobody (what would end its sovereignty).
 *
 * An act is named by the words its refusal is written with.
 */
const FOUNDER_ACCEPTS = {
  modify: 'admin',
  approve: 'admin',
  unblock: 'admin',
  'reset the MFA of': 'itself',
  'reset the password of': 'itself',
  'change the identities of': 'itself',
  demote: 'nobody',
  'change the email of': 'nobody',
  unconfirm: 'nobody',
  block: 'nobody',
  delete: 'nobody',
  unregister: 'nobody'
} as const satisfies Record<string, 'admin' | 'itself' | 'nobody'>

export type AccountAct = keyof typeof FOUNDER_ACCEPTS

/**
 * What an operator acting as a user does to no account at all: an address receives the reset link,
 * so whoever moves one has a way in that outlives the impersonation. Setting a password, resetting
 * a second factor and linking an identity ask for a fresh login, which an impersonation never has.
 */
const NEVER_IMPERSONATING: ReadonlySet<AccountAct> = new Set<AccountAct>(['change the email of'])

const impersonating = (what: string) => httpError(403, `Cannot ${what} while impersonating`, 'NOT_WHILE_IMPERSONATING')

/** Whether the target holds `admin` and the caller does not: no capability reaches the apex. */
export function isAboveCaller(req: Pick<FastifyRequest, 'hasRole'>, target: { roles?: unknown } | null | undefined): boolean {
  const { admin } = global.roles
  return includesRole(target?.roles, admin.code) && !req.hasRole(admin)
}

/**
 * The 403 for a caller who may not do `act` to the account `target`, or null when it may.
 *
 * The one question a route that writes an account asks, whatever it writes: the founder's rule, the
 * rule that only an admin acts on an admin and what an impersonation never does are answered
 * together, so a route cannot apply one and miss another. `target` is the row as stored, never what
 * the request says of it. The founder is itself only in a session of its own: whoever impersonates
 * it signed in as somebody else.
 */
export function accountActRefusal(
  req: Pick<FastifyRequest, 'hasRole' | 'user' | 'impersonation'>,
  target: { roles?: unknown } | null | undefined,
  act: AccountAct
): HttpErrorBody | null {
  if (req.impersonation && NEVER_IMPERSONATING.has(act)) return impersonating(`${act} an account`)
  if (isFounder(target)) {
    const who = FOUNDER_ACCEPTS[act]
    const itself = !req.impersonation && isFounder(req.user)
    if (who === 'nobody' || (who === 'itself' && !itself)) return httpError(403, `Cannot ${act} the sovereign admin`, 'FORBIDDEN')
  }
  return isAboveCaller(req, target) ? httpError(403, `Cannot ${act} an admin user`, 'FORBIDDEN') : null
}

/**
 * Rule A, on a creation and on an update alike: the 403 for a caller who may not give an account
 * these `roles`, or null. The admin role takes an admin caller and `allow_multiple_admin`, so the
 * `users` capability alone never mints one, and nobody grants it while impersonating.
 */
export function adminGrantRefusal(req: Pick<FastifyRequest, 'hasRole' | 'impersonation'>, roles: unknown): HttpErrorBody | null {
  const { admin } = global.roles
  if (!includesRole(roles, admin.code)) return null
  if (req.impersonation) return impersonating('grant the admin role')
  const allowed = req.hasRole(admin) && global.config.options?.allow_multiple_admin === true
  return allowed ? null : httpError(403, 'Cannot assign the admin role', 'FORBIDDEN')
}
