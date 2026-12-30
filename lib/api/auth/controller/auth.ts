/* eslint-disable @typescript-eslint/no-explicit-any */
import { FastifyReply, FastifyRequest } from 'fastify'
import { isEmail, passwordRefusal } from '../../../util/regexp.js'
import { normalizeEmail } from '../../../util/email.js'
import { accountActRefusal } from '../../../util/authz.js'
import { enableFactor } from '../../../util/mfaEnrolment.js'
import { allowsEnrolment, allowsSelfDisable, mfaAvailable, setupDeadline, setupExpired, tenantPolicy } from '../../../util/mfaPolicy.js'
import { httpError } from '../../../util/httpError.js'
import { dataContext, isTenancyEnabled } from '../../../util/tenancy.js'
import { EMAIL_ALREADY_REGISTERED, LAST_ROLE_HOLDER } from '../../../config/constants.js'
import { authRegisterBodySchema } from '../../../schemas/auth.js'
import { createUserWith, projectFields } from '../../../util/userCreation.js'
import { envInt } from '../../../util/env.js'
import { accessTokenOf, clearSessionCookies, deliverSession, reissueAccess, sessionClaimsOf } from '../../../util/credential.js'
import { logoutSession } from '../../../util/logout.js'
import { clientGone } from '../../../util/clientGone.js'
import { clientKey } from '../../../util/clientKey.js'
import { isKnownDevice, rememberDevice } from '../../../util/knownDevice.js'
import { confirmationTokenTtl, isMailedTokenExpired, resetPasswordTokenTtl } from '../../../util/mailedToken.js'
import { passwordPace, retryAfterSeconds } from '../../../util/passwordPace.js'
import { renew } from '../../../util/renewal.js'
import { recordTenantAccess } from '../../../util/accessLog.js'
import {
  CONTROL_ROUTING,
  composeRefreshCredential,
  endSessions,
  sessionRegistryEnabled,
  signOutAccount,
  tenantRouting
} from '../../../util/session.js'
import { mayLogIn } from '../../../auth/subjects.js'
import { accountCreationOf } from '../../../auth/accountCreation.js'
import type { ControlHandle } from '../../../../types/global.js'
// The delta-to-step conversion, one rule in one place, shared with the control plane.
import { absoluteStep as evaluateMfaResult } from '../../../util/mfaCounter.js'

const REGISTER_MIN_TIME_DEFAULT = 1000
let registerOverrunWarned = false

/**
 * Every answer of the registration leaves after the same minimum time, `AUTH_REGISTER_MIN_TIME`
 * milliseconds from its start. A taken address and a free one do different work (a lookup after
 * the collision on one side, the project's `onUserCreated` on the other), and the floor is what
 * keeps that difference off the stopwatch. A registration slower than the floor is no longer
 * covered, so the first one is reported.
 */
export async function register(req: FastifyRequest, reply: FastifyReply) {
  const started = performance.now()
  const floor = envInt('AUTH_REGISTER_MIN_TIME', REGISTER_MIN_TIME_DEFAULT, { max: 10000 })
  try {
    return await registerOnce(req, reply)
  } finally {
    const elapsed = performance.now() - started
    if (elapsed < floor) await new Promise((resolve) => setTimeout(resolve, floor - elapsed))
    else if (!registerOverrunWarned && log.w) {
      registerOverrunWarned = true
      log.warn(`A registration took ${Math.round(elapsed)} ms, over AUTH_REGISTER_MIN_TIME (${floor} ms): raise it, or the time tells a taken address from a free one`)
    }
  }
}

async function registerOnce(req: FastifyRequest, reply: FastifyReply) {
  const { password1: password, password2, ...data } = req.bodyData()

  if (!req.server['userManager'].isImplemented()) {
    throw new Error('Not implemented')
  }

  // Before anything about the request is read: under `invite` the answer is the tenant's rule,
  // the same for every address, so it says nothing about who has an account here.
  const creation = await accountCreationOf({
    settings: req.server['settingManager'],
    control: req.control as ControlHandle,
    handle: dataContext(req),
    tenant: req.tenantInfo
  })
  if (creation.mode === 'invite') {
    return reply.status(403).send(httpError(403, 'Accounts here are created by an administrator', 'REGISTRATION_CLOSED'))
  }

  if (!data.username) {
    return reply.status(400).send({ statusCode: 400, error: 'Bad Request', message: 'Username not valid' })
  }
  if (!isEmail(data.email)) {
    return reply.status(400).send({ statusCode: 400, error: 'Bad Request', message: 'Email not valid' })
  }
  const refused = passwordRefusal(password)
  if (refused) {
    return reply.status(400).send({ statusCode: 400, error: 'Bad Request', message: refused })
  }
  if (!password2 || password2 !== password) {
    return reply.status(400).send({ statusCode: 400, error: 'Bad Request', message: 'Repeated password not match' })
  }

  // The visitor never chooses a role: whoever registers holds `public`, and an administrator grants
  // the rest (docs/AUTHORIZATION_MODEL.md §6).
  data.roles = [global.roles?.public?.code || 'public']

  // No lookup before the insert, on purpose. A pre-check answers before anything expensive
  // has happened, so a taken address comes back in milliseconds and a free one comes back
  // after a bcrypt hash: the two are one stopwatch apart, and the uniform body
  // would be undone by the latency. Letting the unique index decide means both paths hash,
  // both paths touch the database, and both cost the same.
  // Whatever the body says: only the mode decides whether the account waits for an administrator.
  data.approved = creation.mode !== 'approval'

  const hook = req.server.onUserCreated

  let user: any
  try {
    // Named field by field: the body is the visitor's, and a spread would hand them `isFounder`,
    // `confirmed` or `attributes`, which `createUser` takes from its trusted callers.
    user = await createUserWith(
      hook,
      req.server['userManager'],
      dataContext(req),
      {
        username: data.username,
        // A username somebody holds leaves the account without one: a refusal, or an answer that
        // differs, would tell a visitor who is here. The person sets another one once signed in.
        usernameOptional: true,
        email: data.email,
        password,
        roles: data.roles,
        approved: data.approved
      },
      'register',
      hook ? projectFields(req.server, 'authRegisterBodySchema', authRegisterBodySchema.properties, data) : {}
    )
  } catch (err: any) {
    if (err?.code !== EMAIL_ALREADY_REGISTERED) throw err

    // An address that is already registered gets the answer a new one gets.
    // Anything else — a different status, a different body, a different latency — walks a
    // list of addresses and learns which of them have accounts here. Nothing is created: the
    // identifiers are the ones the account would have had, which the error carries.
    if (log.w) log.warn('Registration refused (AUTH_EMAIL_TAKEN)')
    // Under `approval` a real registration writes an access row; this one writes its refusal, so
    // the two paths still touch the database the same number of times.
    if (data.approved === false) {
      await recordTenantAccess(req, { event: 'account.pending', outcome: 'failure', code: 'AUTH_EMAIL_TAKEN', methods: ['password'] })
    }
    return {
      id: err.id,
      externalId: err.externalId,
      username: data.username ?? null,
      email: normalizeEmail(data.email),
      roles: data.roles
    }
  }

  if (!user) {
    return reply.status(400).send({ statusCode: 400, error: 'Bad Request', message: 'User not registered' })
  }

  if (user.approved === false) {
    await recordTenantAccess(req, { event: 'account.pending', outcome: 'success', subjectId: String(user.externalId), methods: ['password'] })
  }

  // Handed to the `global.postAuth` middleware, which the consumer implements to deliver it, as
  // `forgot-password` does with the reset token. The response schema never carries it.
  req.confirmationToken = user.confirmationToken ?? undefined

  // The username as it was asked for, whether or not the account got it.
  return { ...user, username: data.username }
}

/**
 * The signed in person closes their own account: the target is the caller, never a name in the body.
 *
 * Closing is a block, since the framework does not delete accounts: every credential stops working
 * and an administrator can undo it.
 */
export async function unregister(req: FastifyRequest, reply: FastifyReply) {
  const user = req.user
  // An integration token passes `isAuthenticated` and has no account to close.
  if (!user) {
    return reply.status(401).send({ statusCode: 401, error: 'Unauthorized', message: 'Unauthorized' })
  }

  const refused = accountActRefusal(req, user, 'unregister')
  if (refused) return reply.status(403).send(refused)

  const users = req.server['userManager']
  try {
    await users.keepingLastHolder(dataContext(req), user.id, roles.admin.code, async (tx) => {
      await users.blockUserById(tx, user.id, 'unregistered by the user')
      // An unblock brings the account back, not the sessions and tokens of before.
      await signOutAccount(req, 'tenant', tx, user, 'blocked')
    })
  } catch (err: any) {
    if (err?.code !== LAST_ROLE_HOLDER) throw err
    return reply.status(409).send(httpError(409, 'Cannot unregister the last admin', 'LAST_ADMIN'))
  }

  clearSessionCookies(reply, 'tenant')
  return { ok: true }
}

export async function validatePassword(req: FastifyRequest, reply: FastifyReply) {
  const { password } = req.bodyData()

  if (!password) {
    return reply.status(400).send({ statusCode: 400, error: 'Bad Request', message: 'Password cannot be null' })
  }

  const refused = passwordRefusal(password)
  if (refused) {
    return reply.status(400).send({ statusCode: 400, error: 'Bad Request', message: refused })
  }

  return { ok: true }
}

/**
 * Every other session of the account ends with the old password. The one that changed it goes on with
 * new credentials: `token` and `refreshToken` in bearer mode, null in cookie mode, where the cookies
 * are rewritten, and null with the cookies cleared when there is no session to carry on. Whoever
 * holds a copy of the refresh credential of before holds nothing. An impersonation is not the
 * person's own session and ends like the others.
 */
export async function changePassword(req: FastifyRequest, reply: FastifyReply) {
  if (!req.server['userManager'].isImplemented()) {
    throw new Error('Not implemented')
  }

  const _user = req.user
  if (!_user) {
    return reply.status(401).send({ statusCode: 401, error: 'Unauthorized', message: 'Unauthorized' })
  }

  const { email, oldPassword, newPassword1, newPassword2 } = req.bodyData()

  if (normalizeEmail(_user.email) !== normalizeEmail(email)) {
    return reply.status(400).send({ statusCode: 400, error: 'Bad Request', message: 'Email not valid' })
  }

  const refused = passwordRefusal(newPassword1, 'New password')
  if (refused) {
    return reply.status(400).send({ statusCode: 400, error: 'Bad Request', message: refused })
  }

  if (!newPassword2 || newPassword2 !== newPassword1) {
    return reply.status(400).send({ statusCode: 400, error: 'Bad Request', message: 'Repeated new password not match' })
  }

  // At the pace of a login: a session somebody else got hold of is no place to guess its password from.
  const answer = await passwordPace.run(
    {
      plane: 'tenant',
      tenantId: req.tenantInfo?.id ?? null,
      email,
      client: clientKey(req.ip),
      device: isKnownDevice(req, 'tenant', email),
      gone: clientGone(reply)
    },
    () => req.server['userManager'].retrieveUserByPassword(dataContext(req), email, oldPassword),
    (found) => !found
  )
  if (answer.paced) {
    const { retryAt } = answer
    reply.header('retry-after', retryAfterSeconds(retryAt))
    const refusal = httpError(429, 'Too many passwords are waiting on this address', 'AUTH_TOO_MANY_ATTEMPTS')
    return reply.status(429).send({ ...refusal, retryAt: retryAt.toISOString() })
  }
  const user = answer.result
  const isValid = await req.server['userManager'].isValidUser(user)

  // A blocked account answers as a wrong secret does: telling the two apart tells whoever holds
  // the secret that the account exists and has been blocked.
  if (!isValid || !user || user.blocked) {
    return reply.status(403).send({ statusCode: 403, error: 'Forbidden', message: 'Wrong credentials' })
  }

  const claims = sessionClaimsOf(req, 'tenant')
  const own = claims && !claims.imp && claims.sub === _user.externalId ? claims : null
  const ended = await endSessions(req, user, 'password changed', {
    keepSid: own?.sid,
    change: (tx) => req.server['userManager'].changePassword(tx, email, newPassword1, oldPassword)
  })
  // Another password or a block landed while this one was being hashed: the old one is wrong.
  if (!ended) {
    return reply.status(403).send({ statusCode: 403, error: 'Forbidden', message: 'Wrong credentials' })
  }

  const { externalId, kept } = ended
  const identity = { sub: externalId, tid: req.tenantInfo?.id }
  if (kept) {
    const token = await accessTokenOf(reply, identity, kept.session)
    const refreshToken = composeRefreshCredential(tenantRouting(req), kept.session.sid, kept.secret).raw
    return { ok: true, ...deliverSession(reply, 'tenant', { token, refreshToken }, kept.session) }
  }
  // Without a registry the token names no session, and the proof is read from the token itself.
  if (own && !own.sid) {
    return { ok: true, token: await reissueAccess(reply, 'tenant', identity, { authenticatedAt: own.authenticatedAt }), refreshToken: null }
  }
  clearSessionCookies(reply, 'tenant')
  return { ok: true, token: null, refreshToken: null }
}

export async function forgotPassword(req: FastifyRequest, reply: FastifyReply) {
  const { username, email } = req.bodyData()

  if (!req.server['userManager'].isImplemented()) {
    throw new Error('Not implemented')
  }

  // An address is checked with a username beside it too: it is the one looked up, and a letter outside
  // ASCII whose lowercase is an ASCII one would find an account under an address that is not its own.
  if (email ? !isEmail(email) : !username) {
    return reply.status(400).send({ statusCode: 400, error: 'Bad Request', message: 'Missing a valid user identifier' })
  }

  let user = null as any
  if (email) {
    user = await req.server['userManager'].retrieveUserByEmail(dataContext(req), email)
  } else if (username) {
    user = await req.server['userManager'].retrieveUserByUsername(dataContext(req), username)
  }

  const isValid = await req.server['userManager'].isValidUser(user)

  // Account-enumeration hardening: do NOT reveal whether the account exists, is
  // invalid or is blocked. Always answer 200 with a generic body; only actually
  // trigger the reset flow when the user exists, is valid and not blocked.
  // (A residual timing side-channel remains since the valid path does a DB write.)
  if (isValid && !user?.blocked) {
    // Spaced, because anybody can ask: a stranger who repeats the request would otherwise replace the
    // token of the link in the owner's mailbox before it is opened.
    const updated = await req.server['userManager'].forgotPassword(dataContext(req), user.email, resetPasswordTokenTtl(), { spaced: true })
    // The token never reaches the response: it is handed to the
    // `global.postForgotPassword` middleware, which the consumer implements to
    // deliver it (the core has no mailer and cannot know the frontend URL).
    // `forgotPassword` answers with the token itself, not with the row: reading
    // `.resetPasswordToken` off a string yields `undefined`, and the middleware that delivers the
    // reset link would receive nothing.
    req.resetToken = updated ?? undefined
  }

  return { ok: true }
}

export async function confirmEmail(req: FastifyRequest, reply: FastifyReply) {
  const { code } = req.bodyData()

  if (!code) {
    return reply.status(400).send({ statusCode: 400, error: 'Bad Request', message: 'Missing the confirm email token' })
  }

  const user = await req.server['userManager'].retrieveUserByConfirmationToken(dataContext(req), code)
  const isValid = await req.server['userManager'].isValidUser(user)

  // A blocked account answers as a wrong secret does: telling the two apart tells whoever holds
  // the secret that the account exists and has been blocked.
  if (!isValid || !user || user.blocked) {
    return reply.status(403).send({ statusCode: 403, error: 'Forbidden', message: 'Wrong credentials' })
  }

  if (isMailedTokenExpired(code)) {
    return reply.status(403).send({ statusCode: 403, error: 'Forbidden', message: 'Confirmation token expired' })
  }

  // Of two requests with one token the first spends it, and the second holds nothing.
  if (!(await req.server['userManager'].userConfirmation(dataContext(req), user, code))) {
    return reply.status(403).send({ statusCode: 403, error: 'Forbidden', message: 'Wrong credentials' })
  }
  return { ok: true }
}

/**
 * Another confirmation token, for the person whose first one ran out or never arrived.
 *
 * The answer says nothing about the address: whether it has no account, a confirmed or a blocked
 * one, or a token less than a minute old, is known to the server alone. As with `forgotPassword`,
 * the account that gets a token costs one write more.
 */
export async function resendConfirmation(req: FastifyRequest, reply: FastifyReply) {
  const { email } = req.bodyData()
  const users = req.server['userManager']

  if (!users.isImplemented()) {
    throw new Error('Not implemented')
  }

  if (!isEmail(email)) {
    return reply.status(400).send({ statusCode: 400, error: 'Bad Request', message: 'Email not valid' })
  }

  // Delivered by `global.postAuth`, as the token of a registration is.
  req.confirmationToken = (await users.renewConfirmationToken(dataContext(req), email, confirmationTokenTtl())) ?? undefined
  return { ok: true }
}

export async function resetPassword(req: FastifyRequest, reply: FastifyReply) {
  const { code, newPassword1, newPassword2 } = req.bodyData()

  if (!req.server['userManager'].isImplemented()) {
    throw new Error('Not implemented')
  }

  const refused = passwordRefusal(newPassword1, 'New password')
  if (refused) {
    return reply.status(400).send({ statusCode: 400, error: 'Bad Request', message: refused })
  }

  if (!newPassword2 || newPassword2 !== newPassword1) {
    return reply.status(400).send({ statusCode: 400, error: 'Bad Request', message: 'Repeated new password not match' })
  }

  const user = await req.server['userManager'].retrieveUserByResetPasswordToken(dataContext(req), code)
  const isValid = await req.server['userManager'].isValidUser(user)

  // A blocked account answers as a wrong secret does: telling the two apart tells whoever holds
  // the secret that the account exists and has been blocked.
  if (!isValid || !user || user.blocked) {
    return reply.status(403).send({ statusCode: 403, error: 'Forbidden', message: 'Wrong credentials' })
  }

  // Distinct message on purpose: the caller already holds a token that matched a
  // row, so telling them it aged out reveals nothing and lets the UI offer a new link.
  if (isMailedTokenExpired(code)) {
    return reply.status(403).send({ statusCode: 403, error: 'Forbidden', message: 'Reset token expired' })
  }

  // Whoever made the person reset the password may be signed in with the old one. Of two requests
  // with one token the first spends it, and the second holds nothing.
  const ended = await endSessions(req, user, 'password reset', {
    change: (tx) => req.server['userManager'].resetPassword(tx, user, newPassword1, code)
  })
  if (!ended) {
    return reply.status(403).send({ statusCode: 403, error: 'Forbidden', message: 'Wrong credentials' })
  }
  // The token came by mail to this address, so the browser that spent it is its owner's.
  rememberDevice(reply, 'tenant', user.email)
  return { ok: true }
}

/** Ends the session of the caller, the same code as the platform's (lib/util/logout.ts). */
export async function logout(req: FastifyRequest, reply: FastifyReply) {
  return logoutSession(req, reply, 'tenant', () => dataContext(req))
}

/**
 * Renewal against the session registry.
 *
 * Both modes take the same path. The credential is opaque, so there is no signature to verify
 * and no second token to pair it with: same subject, same tenant, issued not too long ago are
 * properties of the row itself, which names one subject, lives in one container and carries two
 * clocks.
 *
 * The flow is shared with the control plane (lib/util/renewal.ts), so the two cannot drift.
 */
export async function refreshToken(req: FastifyRequest, reply: FastifyReply) {
  const users = req.server['userManager']
  if (!users.isImplemented()) {
    throw new Error('Not implemented')
  }

  return renew({
    req,
    reply,
    plane: 'tenant',
    scope: 'tenant',
    ctx: dataContext(req),
    manager: req.server['sessionManager'],
    // This is the one route where the credential arrives in the body or in a
    // cookie scoped to this path, so nothing upstream has decided which container it belongs
    // to. Renewal must not become the door through which a session of one tenant is exchanged
    // for a session in another.
    routing: isTenancyEnabled() ? (req.tenantInfo?.id ?? CONTROL_ROUTING) : null,
    claims: (user) => ({ sub: user.externalId, tid: req.tenantInfo?.id }),
    loadSubject: async (subjectId: string) => {
      const user = await users.retrieveUserByExternalId(dataContext(req), subjectId)
      return { subject: user, valid: await mayLogIn(users, user) }
    }
  })
}

export async function invalidateTokens(req: FastifyRequest, reply: FastifyReply) {
  if (!req.user || !(await req.server['userManager'].isValidUser(req.user))) {
    return reply.status(403).send({ statusCode: 403, error: 'Forbidden', message: 'User not linked' })
  }

  const ended = await endSessions(req, req.user, 'tokens invalidated by the user')
  clearSessionCookies(reply, 'tenant')
  return { ok: Boolean(ended?.externalId) }
}

/**
 * The caller's own sessions.
 *
 * Once the registry exists, "where am I logged in" is a question with an answer, and the honest
 * place to answer it is here rather than in every consuming project. The rows carry no secret and
 * no hash: the only handle a client needs is the `sid`, which is also what it sends back to close
 * one.
 */
export async function listSessions(req: FastifyRequest, reply: FastifyReply) {
  const sessions = req.server['sessionManager']
  if (!sessionRegistryEnabled(sessions)) {
    return reply.status(404).send(httpError(404, 'This build keeps no session registry', 'NOT_FOUND'))
  }
  if (!req.user?.externalId) {
    return reply.status(401).send(httpError(401, 'Unauthorized', 'UNAUTHORIZED'))
  }

  const sid = sessionClaimsOf(req, 'tenant')?.sid
  const rows = await sessions.listOfSubject(dataContext(req), req.user.externalId)
  return rows.map((row) => ({
    sid: row.sid,
    // So a console can say "this device" without the client comparing anything it holds.
    current: row.sid === sid,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    idleExpiresAt: row.idleExpiresAt,
    absoluteExpiresAt: row.absoluteExpiresAt,
    ip: row.ip ?? null,
    userAgent: row.userAgent ?? null
  }))
}

/**
 * Closes one session of the caller: the scalpel next to the hammer.
 *
 * Ownership is checked by looking the session up among the caller's own, never by trusting the
 * path: a `sid` is a handle, not an authorisation, and a session that belongs to somebody else
 * answers the same 404 as one that does not exist, because telling the two apart would turn the
 * identifier into an oracle.
 */
export async function revokeSession(req: FastifyRequest, reply: FastifyReply) {
  const sessions = req.server['sessionManager']
  if (!sessionRegistryEnabled(sessions)) {
    return reply.status(404).send(httpError(404, 'This build keeps no session registry', 'NOT_FOUND'))
  }
  if (!req.user?.externalId) {
    return reply.status(401).send(httpError(401, 'Unauthorized', 'UNAUTHORIZED'))
  }

  const { id: sid } = req.params as { id?: string }
  const ctx = dataContext(req)
  const mine = await sessions.listOfSubject(ctx, req.user.externalId)
  if (!sid || !mine.some((row) => row.sid === sid)) {
    return reply.status(404).send(httpError(404, 'Not found', 'NOT_FOUND'))
  }

  await sessions.revokeSession(ctx, sid, 'closed by the user')
  await recordTenantAccess(req, { event: 'session.revoked', outcome: 'success', subjectId: req.user.externalId, sid })
  // Closing the session you are speaking from is a logout, so it has to look like one here too.
  if (sid === sessionClaimsOf(req, 'tenant')?.sid) clearSessionCookies(reply, 'tenant')
  return { ok: true }
}

/**
 * Enrolment is for a subject without a second factor. Only a complete session reaches these
 * routes, and replacing a factor goes through disable first, so a stolen session cannot swap the
 * factor that stands behind the next login.
 */
const alreadyEnrolled = (reply: FastifyReply) =>
  reply.status(409).send(httpError(409, 'A second factor is already enabled', 'MFA_ALREADY_ENABLED'))

export async function mfaSetup(req: FastifyRequest, reply: FastifyReply) {
  const user = req.user
  if (!user) return reply.status(401).send({ statusCode: 401, error: 'Unauthorized', message: 'Unauthorized' })
  if (user.mfaEnabled) return alreadyEnrolled(reply)
  if (!allowsEnrolment(tenantPolicy(req.tenantInfo))) {
    return reply.status(403).send(httpError(403, 'This policy accepts no new second factors', 'MFA_DISABLED'))
  }
  if (!mfaAvailable(req.server['mfaManager'])) {
    return reply.status(503).send(httpError(503, 'This build has no MFA manager', 'MFA_NOT_AVAILABLE'))
  }

  try {
    // Use mfaManager (injected) for logic
    const appName = process.env.MFA_APP_NAME || 'VolcanicApp'
    const setupData = await req.server['mfaManager'].generateSetup(appName, user.email)
    await req.server['userManager'].saveMfaEnrolment(dataContext(req), user.id, setupData.secret, setupDeadline())
    return setupData
  } catch (error: any) {
    req.log.error({ err: error }, 'MFA Setup failed')
    return reply.status(500).send({ statusCode: 500, error: 'Internal Server Error', message: 'Failed to generate MFA setup' })
  }
}

/**
 * The body carries the code alone. The secret is the one the setup left on the server: taken from
 * the request, it would let whoever holds the session enrol a factor of their own choosing.
 */
export async function mfaEnable(req: FastifyRequest, reply: FastifyReply) {
  const user = req.user
  const { token } = req.bodyData()
  const mfa_policy = tenantPolicy(req.tenantInfo)

  if (!user || !token) return reply.status(400).send({ statusCode: 400, error: 'Bad Request', message: 'Missing parameters' })
  if (user.mfaEnabled) return alreadyEnrolled(reply)
  if (!allowsEnrolment(mfa_policy)) {
    return reply.status(403).send(httpError(403, 'This policy accepts no new second factors', 'MFA_DISABLED'))
  }
  if (!mfaAvailable(req.server['mfaManager'])) {
    return reply.status(503).send(httpError(503, 'This build has no MFA manager', 'MFA_NOT_AVAILABLE'))
  }

  try {
    const secret = await req.server['userManager'].retrieveMfaEnrolment(dataContext(req), user.id)
    if (!secret) return reply.status(400).send(setupExpired())

    // 1. Verify using mfaManager (tools)
    // Awaited: the contract allows a manager whose `verify` is async, and an unawaited Promise is
    // neither a number nor null, so it falls through to the legacy "valid, no step" branch: with an
    // async manager this route would accept any code at all.
    const { valid, counter } = evaluateMfaResult(await req.server['mfaManager'].verify(token, secret))
    if (!valid) {
      return reply.status(400).send({ statusCode: 400, error: 'Bad Request', message: 'Invalid token' })
    }

    // 2. Spend the time step, before the code opens anything: the same one cannot be replayed on
    // the next login, and a step already spent answers like a wrong code.
    if (counter !== null && !(await req.server['userManager'].recordMfaCounter(dataContext(req), user.id, counter))) {
      return reply.status(400).send({ statusCode: 400, error: 'Bad Request', message: 'Invalid token' })
    }

    // 3. Store the secret and turn the factor on
    if (!(await enableFactor(req.server['userManager'], dataContext(req), user, secret))) return reply.status(400).send(setupExpired())
    await recordTenantAccess(req, { event: 'mfa.enrolled', outcome: 'success', subjectId: user.externalId ?? null, methods: ['totp'] })

    // No session is issued here: the caller already holds a complete one, and the
    // enrolment forced by `MANDATORY` happens inside the login flow, which issues its own.
    return { ok: true }
  } catch (error: any) {
    req.log.error({ err: error }, 'MFA Enable failed')
    return reply.status(500).send({ statusCode: 500, error: 'Internal Server Error', message: 'Failed to enable MFA' })
  }
}

export async function mfaDisable(req: FastifyRequest, reply: FastifyReply) {
  const user = req.user
  if (!user) return reply.status(401).send({ statusCode: 401, error: 'Unauthorized', message: 'Unauthorized' })

  // Self-service removal exists only where the factor is optional: `ONE_WAY` and
  // `MANDATORY` refuse it, and under `OFF` the way out is a reset by an administrator,
  // not a switch that undoes what the policy has just frozen.
  if (!allowsSelfDisable(tenantPolicy(req.tenantInfo))) {
    return reply.status(403).send({ statusCode: 403, error: 'Forbidden', message: 'MFA disable is not allowed by security policy' })
  }

  try {
    await req.server['userManager'].disableMfa(dataContext(req), user.id)
    await recordTenantAccess(req, { event: 'mfa.disabled', outcome: 'success', subjectId: user.externalId ?? null, methods: ['totp'] })
    return { ok: true }
  } catch (error: any) {
    req.log.error({ err: error }, 'MFA Disable failed')
    return reply.status(500).send({ statusCode: 500, error: 'Internal Server Error', message: 'Failed to disable MFA' })
  }
}
