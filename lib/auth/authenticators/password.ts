import type { AuthContext, AuthInput, AuthResult, Authenticator, ControlHandle } from '../../../types/global.js'
import { passwordPace } from '../../util/passwordPace.js'
import * as regExp from '../../util/regexp.js'
import { tenantRefusal, toSubject } from '../subjects.js'

//
// `password` as an identifier: the login of both planes, in one place.
//
// Every failure before a verified password is the one uniform refusal: an unknown address, a wrong
// password, an invalid, unconfirmed or blocked account all answer `AUTH_INVALID_CREDENTIALS`, and
// the cause goes to the log only. `PASSWORD_TO_BE_CHANGED` stays distinct because it is reached
// after the password verified, and it belongs to this method: a subject who identifies another way
// has proven nothing about a password.
//
// Failures in a row on one address slow its next answers down, whether or not the address exists
// (`../../util/passwordPace.ts`). The wait comes before the first row is read.
//

/** Upper bounds, not policies: a cheap guard against oversized payloads, per plane as before. */
const MAX_PASSWORD_LENGTH = { tenant: 256, control: 128 } as const

/** The account is named by its id, and the address that was typed never: a log is shipped and kept. */
const refused = (cause: string, account?: { id?: unknown } | null): AuthResult => {
  if (log.w) log.warn(`Login refused (${cause})${account?.id ? ` for account ${account.id}` : ''}`)
  return { outcome: 'fail', reason: 'AUTH_INVALID_CREDENTIALS' }
}

async function verifyTenant(ctx: AuthContext, email: string, password: string): Promise<AuthResult> {
  const users = ctx.managers.userManager
  const user = await users.retrieveUserByPassword(ctx.handle, email, password)
  if (!user) {
    // The manager compares against a dummy hash for an unknown address, so the answer costs the
    // same either way; the lookup that tells the two apart runs on the failure path, for the log.
    const known = await users.retrieveUserByEmail(ctx.handle, email)
    return refused(known ? 'AUTH_BAD_PASSWORD' : 'AUTH_UNKNOWN_EMAIL', known)
  }
  // Before the expiry, so a blocked or waiting account never learns that its password aged out.
  const cause = await tenantRefusal(users, user)
  if (cause) return refused(cause, user)
  if (users.isPasswordToBeChanged(user)) return { outcome: 'fail', reason: 'PASSWORD_TO_BE_CHANGED' }
  return { outcome: 'success', subject: toSubject('tenant', user) }
}

async function verifyControl(ctx: AuthContext, email: string, password: string): Promise<AuthResult> {
  const user = await ctx.managers.systemUserManager.retrieveSystemUserByPassword(ctx.handle as ControlHandle, email, password)
  if (!user) return refused('AUTH_BAD_CREDENTIALS')
  if (user.blocked) return refused('AUTH_BLOCKED', user)
  return { outcome: 'success', subject: toSubject('control', user) }
}

export const passwordAuthenticator: Authenticator = {
  id: 'password',
  kind: 'identifier',
  planes: ['tenant', 'control'],
  async verify(ctx: AuthContext, input: AuthInput): Promise<AuthResult> {
    const { email, password } = input
    if (typeof email !== 'string' || !regExp.isEmail(email)) return { outcome: 'fail', reason: 'AUTH_INPUT_INVALID' }
    if (typeof password !== 'string' || !password || password.length > MAX_PASSWORD_LENGTH[ctx.plane]) {
      return { outcome: 'fail', reason: 'AUTH_INPUT_INVALID' }
    }
    const answer = await passwordPace.run(
      { plane: ctx.plane, tenantId: ctx.tenant?.id ?? null, email, client: ctx.client, device: ctx.knownDevice?.(email), gone: ctx.gone },
      () => (ctx.plane === 'control' ? verifyControl(ctx, email, password) : verifyTenant(ctx, email, password)),
      // The refusal a blocked account gets with its right password counts too: a count it cleared
      // would tell that the password was right.
      (result) => result.outcome === 'fail' && result.reason === 'AUTH_INVALID_CREDENTIALS'
    )
    if (!answer.paced) return answer.result
    if (log.w) log.warn(`Login refused (AUTH_TOO_MANY_ATTEMPTS) on the ${ctx.plane} plane`)
    return { outcome: 'fail', reason: 'AUTH_TOO_MANY_ATTEMPTS', retryAt: answer.retryAt.toISOString() }
  }
}
