/* eslint-disable @typescript-eslint/no-explicit-any */
import type { AuthPlane, AuthSubject, SystemUserRecord, UserManagement, UserRecord } from '../../types/global.js'

/** Role codes, whether a manager hands back codes or `{ code }` rows. */
export function roleCodes(roles: unknown, fallback: string[] = []): string[] {
  if (!Array.isArray(roles) || roles.length === 0) return fallback
  return roles.map((r: any) => (typeof r === 'string' ? r : r?.code)).filter((r): r is string => typeof r === 'string' && !!r)
}

/**
 * A user row of either plane as the engine sees it. `factors` is what an optional stage and the
 * MFA floor ask about: today only the TOTP flag of the row. A system user has no confirmation
 * step (it is provisioned), so it is confirmed by construction.
 */
export function toSubject(plane: AuthPlane, user: UserRecord | SystemUserRecord): AuthSubject {
  const publicRole = global.roles?.public?.code || 'public'
  return {
    id: String(user.id),
    externalId: String(user.externalId),
    email: String(user.email ?? ''),
    roles: roleCodes(user.roles, plane === 'tenant' ? [publicRole] : []),
    factors: user.mfaEnabled ? ['totp'] : [],
    confirmed: plane === 'control' ? true : user.confirmed === true,
    blocked: Boolean(user.blocked)
  }
}

/**
 * Why a tenant user may not log in, or null when it may: a row with an address and a password, the
 * address confirmed, not blocked, not waiting for an administrator. Every door asks this one
 * question, so a condition added here reaches all of them. The cause is for the log only: the
 * caller answers the uniform refusal whichever it is.
 */
export async function tenantRefusal(users: UserManagement, user: UserRecord | null | undefined): Promise<string | null> {
  if (!user || !(await users.isValidUser(user))) return 'AUTH_INVALID_USER'
  if (user.confirmed !== true) return 'AUTH_UNCONFIRMED'
  if (user.blocked) return 'AUTH_BLOCKED'
  if (user.approved === false) return 'AUTH_PENDING_APPROVAL'
  return null
}

export const mayLogIn = async (users: UserManagement, user: UserRecord | null | undefined): Promise<boolean> =>
  (await tenantRefusal(users, user)) === null

/**
 * Whether a platform user may log in and act: present, not blocked, not removed. A system user has
 * no confirmation and no approval to wait for, and `deleteSystemUser` only stamps `deletedAt`, so
 * every door of the control plane asks this one question or a removed administrator keeps its
 * sessions, its renewals and its emailed codes.
 */
export const systemUserMayLogIn = (user: SystemUserRecord | null | undefined): user is SystemUserRecord =>
  !!user && !user.blocked && !user.deletedAt
