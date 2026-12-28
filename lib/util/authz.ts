import type { FastifyRequest } from 'fastify'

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

/** Whether the target holds `admin` and the caller does not: no capability reaches the apex. */
export function isAboveCaller(req: Pick<FastifyRequest, 'hasRole'>, target: { roles?: unknown } | null | undefined): boolean {
  const { admin } = global.roles
  return includesRole(target?.roles, admin.code) && !req.hasRole(admin)
}

/**
 * Why the caller may not do `act` to the account `target`, or null when it may.
 *
 * The one question a route that writes an account asks, whatever it writes: the founder's rule and
 * the rule that only an admin acts on an admin are answered together, so a route cannot apply one
 * and miss the other. `target` is the row as stored, never what the request says of it.
 */
export function accountActRefusal(
  req: Pick<FastifyRequest, 'hasRole' | 'user'>,
  target: { roles?: unknown } | null | undefined,
  act: AccountAct
): string | null {
  if (isFounder(target)) {
    const who = FOUNDER_ACCEPTS[act]
    if (who === 'nobody' || (who === 'itself' && !isFounder(req.user))) return `Cannot ${act} the sovereign admin`
  }
  return isAboveCaller(req, target) ? `Cannot ${act} an admin user` : null
}
