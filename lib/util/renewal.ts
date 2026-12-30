import type { FastifyReply, FastifyRequest } from 'fastify'
import type { DataHandle, SessionManagement, SessionScope, Session } from '../../types/global.js'
import { httpError } from './httpError.js'
import { recordAccess } from './accessLog.js'
import { accessTokenOf, clearSessionCookies, deliverSession, isCookieMode, refreshCookieOf, type Plane } from './credential.js'
import {
  composeRefreshCredential,
  isSecretOf,
  nextIdleExpiry,
  parseRefreshCredential,
  sessionLifetimes,
  sessionRegistryEnabled,
  successorSecret,
  type RefreshCredential
} from './session.js'

//
// Renewal against the session registry.
//
// One implementation for both planes, on purpose: a renewal written twice drifts twice. The parts
// that genuinely differ between a tenant session and a platform one are three (which container
// holds the row, what the routing segment must match, and how the subject is loaded), so they are
// parameters, and everything else is the same code.
//
// What this function refuses, and why it does not explain itself to the caller: an unknown
// secret, an expired session and a revoked one all answer the same 401. They are the same
// actionable fact ("log in again"), and telling them apart tells whoever is holding a stolen
// token which of the three it is.
//
// One rotation in a window of `graceSeconds`, whoever asks and however many times. The next secret is
// a function of the spent one (`successorSecret`), so several tabs, or a client whose answer was lost
// on the way, all end with the same credential, and nobody is left two generations behind, where an
// honest client looks like a thief. The idle clock moves with a rotation only: it lags by one window
// at the most, which is nothing against an idle time counted in days.
//
// What it gives a thief who holds a spent secret inside the window: the successor, the same the owner
// holds. That is what a tolerance costs however it is built, since the server cannot tell the two
// apart, and it is worth a session no longer than a stolen current secret is: after the window the
// first of the two to renew spends the secret they share, and the other one's next renewal is a
// reuse, which closes the session.
//
// A renewal that meets the end of its session. Another request of the same browser may close the
// session (a logout) or give it other credentials (a password change) while this one is under way. This
// one then answers 401: a client that stored its answer would lose the credentials of the other, and
// the cookies of a browser are that request's to write, so they are left alone. The row is read again
// right before the answer, so what is left is the time between that read and the arrival of the two
// answers. A renewal that slips through it hands out credentials that renew nothing, and an access
// token that lives until its own expiry.
//

export interface RenewalContext<S = unknown> {
  req: FastifyRequest
  reply: FastifyReply
  plane: Plane
  scope: SessionScope
  /** The container the session row lives in. */
  ctx: DataHandle
  manager: SessionManagement
  /** The routing segment the credential must carry, or null to accept any. */
  routing: string | null
  /** The claims of the renewed access token, given the subject that was loaded. */
  claims: (subject: S) => Record<string, unknown>
  /** Loads the subject and says whether it may still renew. */
  loadSubject: (subjectId: string) => Promise<{ subject: S | null; valid: boolean }>
}

/** The credential presented on this request: the cookie in cookie mode, the body in bearer mode. */
function presented(req: FastifyRequest, plane: Plane): string | undefined {
  if (isCookieMode()) return refreshCookieOf(req, plane)
  const body = req.bodyData() as { refreshToken?: unknown } | undefined
  return typeof body?.refreshToken === 'string' ? body.refreshToken : undefined
}

export async function renew<S>(context: RenewalContext<S>) {
  const { req, reply, plane, manager, routing } = context

  // Without a registry there is no renewal. A refresh credential nobody can consume is a
  // credential that never expires, so the honest answer is that the route does not exist here.
  if (!sessionRegistryEnabled(manager)) {
    return reply.status(404).send(httpError(404, 'Refresh tokens are disabled', 'NOT_FOUND'))
  }

  const raw = presented(req, plane)
  if (!raw) {
    return reply.status(401).send(httpError(401, 'No refresh credential on this request', 'REFRESH_REQUIRED'))
  }

  const credential = parseRefreshCredential(raw)
  if (!credential) return expired(context)

  // The renewal is the one route where the credential arrives in the body or in a cookie scoped
  // to this path, so nothing upstream has checked which container it belongs to.
  // The routing segment is addressing, not proof: it says where to look, and the row found there
  // is what decides anything.
  if (routing !== null && credential.routing !== routing) {
    return reply.status(403).send(httpError(403, 'The token does not belong to this tenant', 'TENANT_MISMATCH'))
  }

  // A lost race is not a failure: another request rotated this secret first, closed the session or gave
  // it other credentials, and a second look says which. That look cannot lose again, because a secret
  // that has stopped being the current one never is again.
  return (await attempt(context, credential)) ?? (await attempt(context, credential, true)) ?? expired(context, true)
}

/** The 401 of a session that renews no more. `raced`: another request has just changed it, and the cookies are its own to write. */
function expired({ reply, plane }: { reply: FastifyReply; plane: Plane }, raced = false) {
  if (!raced) clearSessionCookies(reply, plane)
  return reply.status(401).send(httpError(401, 'The session has expired', 'REFRESH_REQUIRED'))
}

/** One look at the credential and what follows from it. Null when another request changed the row in between. */
async function attempt<S>(context: RenewalContext<S>, credential: RefreshCredential, raced = false) {
  const { req, reply, plane, scope, ctx, manager } = context
  const { graceSeconds } = sessionLifetimes()
  const lookup = await manager.findBySecret(ctx, credential.secret, graceSeconds, credential.sid)

  // The tag proves a secret was minted for this session and for the identifier it has. That names a
  // session to close when the secret turns out to be spent, and never one to open. A secret whose tag
  // does not verify closes nothing, or a `sid` alone would be enough to throw its owner out. The
  // session is alive, so its cookies stay: a copy from before a password change ends here too.
  if (lookup.outcome === 'named' && !isSecretOf(lookup.session, credential.secret)) return expired(context, true)

  if (lookup.outcome === 'reused' || lookup.outcome === 'named') {
    // Two holders of one secret, and the server cannot tell which is the owner. Closing the
    // session is the only honest move: the legitimate user logs in again, the thief gets
    // nothing, and the event is written down where it can be counted.
    await manager.revokeSession(ctx, lookup.session.sid, 'reuse detected')
    // The scope of the row, not of the route: a platform credential replayed on the tenant route
    // is still a platform session that was stolen.
    await recordAccess(req, ctx, {
      event: 'session.reuse_detected',
      outcome: 'failure',
      code: 'SESSION_REUSE_DETECTED',
      scope: lookup.session.scope,
      subjectId: lookup.session.subjectId,
      sid: lookup.session.sid
    })
    clearSessionCookies(reply, plane)
    if (log.w) log.warn(`Session ${lookup.session.sid} closed: a spent refresh credential came back`)
    return reply
      .status(401)
      .send(httpError(401, 'This session was closed because a spent credential was presented', 'SESSION_REUSE_DETECTED'))
  }

  if (lookup.outcome !== 'current' && lookup.outcome !== 'grace') return expired(context, raced)

  const session = lookup.session
  // A session opened on one plane must not be renewable on the other: in a single-tenant
  // deployment both kinds of row live in the same container, and the scope column is what keeps
  // a platform session from being renewed as a tenant one.
  if (session.scope !== scope) {
    clearSessionCookies(reply, plane)
    return reply.status(403).send(httpError(403, 'A tenant token cannot act on the platform', 'SCOPE_MISMATCH'))
  }

  const { subject, valid } = await context.loadSubject(session.subjectId)
  if (!valid || !subject) {
    // Only while the row names the subject that was looked up: a password change moves the session that
    // goes on to a new identifier, and nobody has the old one then.
    if (!(await manager.revokeSession(ctx, session.sid, 'subject is no longer valid', session.subjectId))) return null
    clearSessionCookies(reply, plane)
    return reply.status(403).send(httpError(403, 'Wrong refresh token'))
  }

  const held = await credentialToKeep(context, session, credential.secret, lookup.outcome, graceSeconds)
  if (!held) return null

  // The proof is copied from the row and never moved: renewing is not proving again.
  const token = await accessTokenOf(reply, context.claims(subject), session)
  const refreshToken = held.secret ? composeRefreshCredential(credential.routing, session.sid, held.secret).raw : null
  const standing = await manager.findBySecret(ctx, held.secret ?? credential.secret, graceSeconds)
  if (standing.outcome !== 'current' && standing.outcome !== 'grace') return expired(context, true)
  return deliverSession(reply, plane, { token, refreshToken }, held.session)
}

/**
 * The secret the caller holds from here on, and the row that says how long. Null when a rotation
 * lost its race.
 */
async function credentialToKeep<S>(
  { ctx, manager }: RenewalContext<S>,
  session: Session,
  secret: string,
  outcome: 'current' | 'grace',
  graceSeconds: number
): Promise<{ secret: string | null; session: Session } | null> {
  const next = successorSecret(session, secret)
  if (outcome === 'grace') {
    // Asked of the registry, which is the one that knows the hash of the current secret. It is
    // another one when the two renewals ran under different keys: the caller gets its access token,
    // and the credential to keep is the one the other request answered with.
    const current = await manager.findBySecret(ctx, next, graceSeconds)
    return { secret: current.outcome === 'current' && current.session.sid === session.sid ? next : null, session }
  }

  // Rotated inside the window: whoever holds the current secret keeps it until the window is over.
  const rotatedAt = session.rotatedAt ? new Date(session.rotatedAt).getTime() : -Infinity
  if (Date.now() - rotatedAt < graceSeconds * 1000) return { secret, session }

  const rotated = await manager.rotate(ctx, session.sid, session.generation, {
    secret: next,
    idleExpiresAt: nextIdleExpiry(session.absoluteExpiresAt)
  })
  if (!rotated) return null
  await maybePurge(ctx, manager)
  return { secret: next, session: rotated }
}

/**
 * Housekeeping, on one renewal in fifty. Rows nobody can use any more pile up otherwise, and a
 * deployment that never runs the CLI command would grow the table for ever. Awaited rather than
 * fired and forgotten: the container is released when the response ends, and a query that outlives
 * it would be a query on a handle somebody else already has.
 */
async function maybePurge(ctx: DataHandle, manager: SessionManagement): Promise<void> {
  if (Math.random() >= 0.02) return
  try {
    const removed = await manager.purgeExpired(ctx)
    if (removed && log.d) log.debug(`Sessions: ${removed} expired rows purged`)
  } catch (error) {
    // Never at the expense of the renewal: the operator's CLI command is the one that must
    // report a failure, this one is opportunistic.
    if (log.w) log.warn(`Sessions: the opportunistic purge failed (${(error as Error)?.message})`)
  }
}
