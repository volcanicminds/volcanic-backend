export enum MfaPolicy {
  /**
   * No new enrolments. Whoever already has a second factor keeps being asked for it,
   * and only a reset by an administrator takes it away: flipping a switch must not lower the
   * protection of the accounts that had it.
   */
  OFF = 'OFF',
  OPTIONAL = 'OPTIONAL',
  MANDATORY = 'MANDATORY',
  ONE_WAY = 'ONE_WAY'
}

/**
 * Code the user manager puts on the error it raises when a registration collides with an
 * account that already exists.
 *
 * A string literal and not a shared symbol on purpose: the data layer raises it and the core
 * reads it, and the boundary checked in CI keeps the two from importing each other's runtime
 * values, so there is nowhere a shared module could live that both may reach.
 * `lib/database/managers/user.ts` carries the same literal with a pointer back here.
 */
export const EMAIL_ALREADY_REGISTERED = 'EMAIL_ALREADY_REGISTERED'

/**
 * Code of the error `keepingLastHolder` raises when a change would leave a container with nobody
 * who holds the role and can sign in. A literal for the reason above, repeated in
 * `lib/database/managers/lastHolder.ts`.
 */
export const LAST_ROLE_HOLDER = 'LAST_ROLE_HOLDER'
