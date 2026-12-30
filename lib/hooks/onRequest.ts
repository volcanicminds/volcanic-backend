/* eslint-disable @typescript-eslint/no-explicit-any */
import { getParams, getData, getQueryData, getBodyData } from '../util/common.js'
import { httpError } from '../util/httpError.js'
import type { FastifyContextConfig, FastifyReply, FastifyRequest } from 'fastify'
import type { ControlHandle, Role } from '../../types/global.js'

/** The claims this framework signs, as opposed to whatever else may verify with the same secret. */
type SessionClaims = {
  sub?: string
  tid?: string
  scp?: string
  imp?: string
  role?: string
  typ?: string
  sid?: string
  auth_time?: number
  /** The thumbprint of the key a paired token is bound to (RFC 9449, lib/util/dpop.ts). */
  cnf?: { jkt?: string }
}
import { dataContext, isPlatformRoute } from '../util/tenancy.js'
import { clearSessionCookies, credentialOf, INTEGRATION_TYP, isCookieMode, pathPrefix } from '../util/credential.js'
import type { Credential, Plane } from '../util/credential.js'
import { finishFreshness } from '../util/stepUp.js'
import { DpopError, verifyProof } from '../util/dpop.js'
import { withoutQuery } from '../util/logger.js'
import { isLiveSession, sessionRegistryEnabled } from '../util/session.js'
import { systemUserMayLogIn } from '../auth/subjects.js'

/** A refusal the catch below answers as 401, or tolerates on a public route. */
const refusal = (message: string, authCode: string) => Object.assign(new Error(message), { authCode })

/** What `jwt.verify` throws about the key and the options of this server, and not about the token. */
const JWT_SETUP_FAULTS = ['FAST_JWT_INVALID_KEY', 'FAST_JWT_MISSING_KEY', 'FAST_JWT_KEY_FETCHING_ERROR', 'FAST_JWT_INVALID_OPTION']

/**
 * The credential is at fault: a refusal of this hook, of the DPoP proof or of the JWT verifier.
 * Anything else, a database that does not answer first of all, says nothing of who is calling.
 */
const isCredentialFault = (error: unknown): error is Error & { authCode?: string; code?: string } => {
  const { authCode, code } = (error ?? {}) as { authCode?: unknown; code?: unknown }
  if (typeof authCode === 'string') return true
  return typeof code === 'string' && code.startsWith('FAST_JWT_') && !JWT_SETUP_FAULTS.includes(code)
}

/**
 * A good signature naming nobody, or somebody who may not act. A session cookie carrying it would
 * get this answer to every request the browser sends, and only the server can remove an httpOnly
 * cookie: the answer clears the plane's session cookies, and a public route serves the request as
 * anybody's, or the browser could not even log in. A header token is the client's to drop, and is
 * refused everywhere.
 *
 * The cookies stay while the session they name goes on. A password change renews the identifier and
 * keeps the session, and a request the browser sent just before it still carries the old token: the
 * browser holds the new cookies by the time this answer reaches it, and clearing would erase those.
 * Cookies that are dead all the same go at the next renewal.
 */
const refuseSubject = async (
  req: FastifyRequest,
  reply: FastifyReply,
  cfg: FastifyContextConfig,
  {
    credential,
    plane,
    claims,
    refusal
  }: { credential: Credential; plane: Plane; claims: SessionClaims; refusal: ReturnType<typeof httpError> }
) => {
  if (credential.channel === 'cookie') {
    const ctx = plane === 'control' ? (req.control as ControlHandle) : dataContext(req)
    if (!claims.sid || !(await isLiveSession(req, ctx, claims.sid))) clearSessionCookies(reply, plane)
    if (isPublicRoute(cfg)) {
      req.impersonation = undefined
      return finishGates(req, reply, cfg, null)
    }
  }
  return reply.status(refusal.statusCode).send(refusal)
}

/**
 * A session that was closed or ran out ends the access tokens made under it, at the next request and
 * not at their deadline (docs/AUTHORIZATION_V5.md §9.4). One read by the unique `sid`, and never a
 * write. An ended session is an expired credential, not a subject who may not act: a public route
 * goes on as anonymous in both modes, so a second logout and the next login are answered.
 */
const refuseEndedSession = async (req: FastifyRequest, reply: FastifyReply, credential: Credential, plane: Plane, sid?: string) => {
  if (!sid || !sessionRegistryEnabled(req.server['sessionManager'])) return
  const ctx = plane === 'control' ? (req.control as ControlHandle) : dataContext(req)
  if (await isLiveSession(req, ctx, sid)) return
  if (credential.channel === 'cookie') clearSessionCookies(reply, plane)
  throw refusal('The session has ended', 'SESSION_ENDED')
}

const isPublicRoute = (cfg: FastifyContextConfig): boolean =>
  (cfg.requiredRoles || []).some((role: Role) => role.code === roles.public.code)

const SUBJECT_NOT_FOUND = httpError(404, 'Subject not found', 'SUBJECT_NOT_FOUND')
const SUBJECT_NOT_VALID = httpError(403, 'User is not valid or blocked', 'USER_NOT_VALID')
const IMPERSONATION_ENDED = httpError(403, 'This impersonation session is over', 'IMPERSONATION_ENDED')

const normalizeRoles = (rolesArray: any[] | undefined): string[] => {
  if (!rolesArray || rolesArray.length === 0) {
    return [roles.public.code]
  }
  const firstElement = rolesArray[0]
  if (typeof firstElement === 'string') {
    return rolesArray as string[]
  }
  if (typeof firstElement === 'object' && firstElement !== null && 'code' in firstElement) {
    return rolesArray.map((role: Role) => role.code)
  }
  return [roles.public.code]
}

export default async (req: FastifyRequest, reply: FastifyReply) => {
  if (log.i) req.startedAt = new Date()

  req.data = () => getData(req)
  req.queryData = () => getQueryData(req)
  req.bodyData = () => getBodyData(req)
  req.parameters = () => getParams(req)

  const { embedded_auth = true } = global.config?.options || {}

  if (embedded_auth) {
    req.roles = () => [roles.public.code]
    req.hasRole = (r: Role) => req.roles().includes(r?.code)

    // The router always sets `routeOptions.config` on the routes it registers; `req.routeConfig`
    // does not exist in Fastify v5.
    const cfg = req.routeOptions?.config ?? {}

    // Whose identity this route answers to.
    //
    // Only where the two planes actually differ: a deployment WITHOUT tenants has one
    // container and one identity space, so its control-scope routes (`/health`,
    // `/admin/manifest`) authenticate the application's own users.
    // Demanding a platform identity there would demand a system user the deployment never
    // creates. With tenants declared the split is real, and a control route answers to a
    // system user, to a token of the control plane, or to nobody.
    const controlIdentity = isPlatformRoute(req)

    // Same reader as the tenant resolution that already ran (lib/util/credential.ts): this
    // hook identifies the subject, that one decided the container, and both must be looking
    // at the same credential. The plane picks the cookie: an operator's browser may hold a
    // control session and an impersonated tenant session at once.
    const plane: Plane = controlIdentity ? 'control' : 'tenant'
    //
    // A path no route answers is a 404 whoever asks: it has no tenant to look the subject up in.
    const credential = req.is404 ? null : credentialOf(req, plane)
    // The claims of the credential that authenticated this request, for the freshness gate.
    let claims: SessionClaims | null = null

    if (credential) {
      try {
        // The claims this framework signs (lib/util/credential.ts). `jwt.verify` answers a
        // `VerifyPayloadType`, which is a string or an unknown object.
        const tokenData = reply.server.jwt.verify(credential.token) as SessionClaims
        claims = tokenData

        // Before anything else: the framework signs no token with a `role` claim, so whatever
        // carries the claim is not a token of this framework.
        if (tokenData.role !== undefined) {
          throw refusal('This token does not authenticate a request', 'UNAUTHORIZED')
        }
        // The same for the label: a session carries none and an integration token carries its
        // own, so any other `typ` was not signed by this framework.
        if (tokenData.typ !== undefined && tokenData.typ !== INTEGRATION_TYP) {
          throw refusal('This token does not authenticate a request', 'UNAUTHORIZED')
        }

        // One kind of credential per channel, and the signed label says which kind this is
        // (lib/util/credential.ts). An integration token travels in the header and nowhere else:
        // the session cookie is written by the login, which never writes one. In cookie mode the
        // header belongs to the integration tokens, on either plane: a session there is either a
        // leftover of a bearer client or a token taken out of its cookie, and neither is a reason
        // to accept it.
        const integration = tokenData.typ === INTEGRATION_TYP
        if (integration && credential.channel !== 'header') {
          throw refusal('An integration token travels in the Authorization header only', 'CREDENTIAL_CHANNEL')
        }
        if (!integration && credential.channel === 'header' && isCookieMode()) {
          throw refusal('Sessions travel in the cookie: the Authorization header accepts integration tokens only', 'CREDENTIAL_CHANNEL')
        }

        // A token bound to a key authenticates only beside a proof that key signed for this request,
        // and the `DPoP` scheme carries nothing else: neither the token alone nor the scheme alone.
        const jkt = tokenData.cnf?.jkt
        if (jkt && !credential.dpop) {
          throw refusal('This token is bound to a key: send it under the DPoP scheme, with a proof', 'DPOP_REQUIRED')
        }
        if (credential.dpop) {
          if (typeof jkt !== 'string') throw new DpopError('Only a token bound to a key travels under the DPoP scheme')
          verifyProof(req.headers.dpop, { method: req.method, path: pathPrefix() + withoutQuery(req.url), token: credential.token, jkt })
        }

        // No tenant check here. The comparison happens before anything is opened, in
        // lib/loader/tenant.ts, so by this line `req.tenantInfo` is already the tenant the token proves. Checking
        // it twice would mean two answers to one question.

        // docs/AUTHORIZATION_V5.md §2.2, the other half of the gate: the tenant side is
        // refused during resolution, this is the control side. A token carrying `tid` on a
        // platform route is not "an admin who is admin enough", it is an identity from
        // another plane, and there is no path where it becomes one.
        if (controlIdentity && tokenData.scp !== 'control') {
          if (log.w) log.warn(`Security Block: a tenant token was presented on the control route ${withoutQuery(req.url)}`)
          return reply.status(403).send(httpError(403, 'A tenant token cannot act on the platform', 'SCOPE_MISMATCH'))
        }

        const subjectId = tokenData?.sub

        if (!subjectId) {
          throw refusal('Invalid token subject', 'UNAUTHORIZED')
        }

        // A labelled credential is a row of the tokens of the container this route works on, the
        // control plane's on a platform route, and is looked up there alone: one read, and never
        // a person. The row decides at every request, so a block or a removal takes effect at once.
        if (integration) {
          const tokens = req.server['tokenManager']
          const token = tokens?.isImplemented() ? await tokens.retrieveTokenByExternalId(dataContext(req), subjectId) : null
          if (!token) {
            return refuseSubject(req, reply, cfg, { credential, plane, claims, refusal: SUBJECT_NOT_FOUND })
          }
          if (!(await tokens.isValidToken(token))) {
            return reply.status(403).send(httpError(403, 'Token is not valid or blocked', 'TOKEN_NOT_VALID'))
          }
          req.token = token
          const tokenRoles = normalizeRoles(token.roles)
          req.roles = () => tokenRoles
          return finishGates(req, reply, cfg, claims)
        }

        // An impersonated session is checked against the RECORD, not against the signature
        // (docs/AUTHORIZATION_V5.md §6). A JWT that is still cryptographically valid
        // is not a session that is still allowed: revoking must take effect now, not in
        // thirty minutes, or "revoke" is a word for "stop issuing new ones".
        if (tokenData.imp) {
          const im = req.server['impersonationManager']
          if (!im?.isImplemented?.()) {
            return reply.status(503).send(httpError(503, 'Impersonation is not available in this build', 'IMPERSONATION_NOT_AVAILABLE'))
          }

          // The lookup costs one control-plane read per impersonated request. That is the
          // price of a session that can actually be stopped, and impersonated traffic is
          // rare by construction.
          const session = await im.getImpersonation(req.control as ControlHandle, tokenData.imp)
          if (!session) {
            if (log.w) log.warn(`Impersonation ${tokenData.imp} is revoked or expired: refusing ${req.method} ${withoutQuery(req.url)}`)
            return refuseSubject(req, reply, cfg, { credential, plane, claims, refusal: IMPERSONATION_ENDED })
          }
          if (session.tenantId !== req.tenantInfo?.id) {
            return reply.status(403).send(httpError(403, 'This impersonation session belongs to another tenant', 'TENANT_MISMATCH'))
          }

          req.impersonation = session
          // Every request made under it is logged with the record id, so the trail is not
          // only "a session was opened" but "these are the things it did".
          if (log.i) log.info(`Impersonation ${session.id}: ${req.method} ${withoutQuery(req.url)}`)
        }

        // The platform's own identity, read from the control plane through its own manager:
        // a system user is not reachable from inside a container, and the compiler says so.
        if (controlIdentity) {
          const sm = req.server['systemUserManager']
          if (!sm?.isImplemented()) {
            return reply.status(503).send(httpError(503, 'Platform identities are not available in this build', 'SYSTEM_USERS_NOT_AVAILABLE'))
          }

          const systemUser = await sm.retrieveSystemUserByExternalId(req.control as ControlHandle, subjectId)
          if (!systemUser) {
            return refuseSubject(req, reply, cfg, { credential, plane, claims, refusal: SUBJECT_NOT_FOUND })
          }
          if (!systemUserMayLogIn(systemUser)) {
            return refuseSubject(req, reply, cfg, { credential, plane, claims, refusal: SUBJECT_NOT_VALID })
          }

          await refuseEndedSession(req, reply, credential, plane, tokenData.sid)

          req.systemUser = systemUser
          const systemRoleCodes = normalizeRoles(systemUser.roles)
          req.roles = () => systemRoleCodes
          return finishGates(req, reply, cfg, claims)
        }

        const user = req.server['userManager']?.isImplemented()
          ? await req.server['userManager'].retrieveUserByExternalId(dataContext(req), subjectId)
          : null
        if (!user) {
          return refuseSubject(req, reply, cfg, { credential, plane, claims, refusal: SUBJECT_NOT_FOUND })
        }
        // The row decides at every request, whoever wrote the block and whatever was signed before it.
        if (user.blocked || !(await req.server['userManager'].isValidUser(user))) {
          return refuseSubject(req, reply, cfg, { credential, plane, claims, refusal: SUBJECT_NOT_VALID })
        }
        await refuseEndedSession(req, reply, credential, plane, tokenData.sid)
        req.user = user

        const freshNormalizedRoles = normalizeRoles(user.roles)
        req.roles = () => freshNormalizedRoles
      } catch (error) {
        // A failure of the server goes to the error handler, on a public route too: a 401 would
        // sign everybody out, and a public route would serve a logged-in person as a stranger.
        if (!isCredentialFault(error)) throw error

        // A credential that did not authenticate proves nothing, fresh or not.
        claims = null
        // Said out loud even when it is tolerated. A public route treats a bad token as no
        // token, which is right, but swallowing the reason leaves an unexplained 401 from a
        // middleware three layers down. The one ordinary case is a browser between two renewals: its
        // cookie lasts as long as the session and the token inside does not.
        const between = credential.channel === 'cookie' && error.code === 'FAST_JWT_EXPIRED'
        const line = `Authentication: ${error.message} on ${req.method} ${withoutQuery(req.url)}`
        if (between && log.d) log.debug(line)
        if (!between && log.w) log.warn(line)
        if (!isPublicRoute(cfg)) {
          return reply.status(401).send(httpError(401, error.message || 'Invalid or expired token', error.authCode || 'UNAUTHORIZED'))
        }
      }
    }

    return finishGates(req, reply, cfg, claims)
  }
}

/** No subject was authenticated on either plane: the request carries only the `public` role. */
export function isAnonymous(req: FastifyRequest): boolean {
  return !req.user && !req.token && !req.systemUser
}

/** The roles, then the freshness a `freshAuth` route asks for: a person who may not act is not asked to prove anything. */
function finishGates(req: FastifyRequest, reply: FastifyReply, cfg: FastifyContextConfig, claims: SessionClaims | null) {
  const denied = finishRoleGate(req, reply, cfg)
  if (denied || !cfg.freshAuth) return denied
  return finishFreshness(req, reply, claims)
}

/**
 * The role intersection, in one place so both identity paths end the same way.
 *
 * Shared rather than duplicated: a control-scope request resolves a different
 * subject from a different plane, but the question asked of it, "do your roles intersect
 * what this route requires", must not be a second implementation that can drift.
 */
function finishRoleGate(req: FastifyRequest, reply: FastifyReply, cfg: FastifyContextConfig): FastifyReply | undefined {
  const { method = '', url = '', requiredRoles = [] } = cfg
  if (requiredRoles.length === 0) return
  const authorizedRoles: string[] = req.roles()
  // A route open to `public` is open to EVERY caller: anonymous requests already pass (they
  // carry the `public` role), and an authenticated subject must never rank below anonymous.
  // Without this, a user whose roles don't include `public` (e.g. only a custom consumer
  // role) would get 403 on public routes such as /users/me or /auth/change-password.
  // A control route never carries `public`, so this branch simply never fires there.
  // `public` is plane-neutral: it is not a tenant identity, it is the absence of one, so a
  // control route uses the same code for "answer before anyone is authenticated".
  const isPublicRoute = requiredRoles.some((r: Role) => r.code === roles.public.code)
  const hasPermission = isPublicRoute || requiredRoles.some((r: Role) => authorizedRoles.includes(r.code))

  if (!hasPermission) {
    // 401 when there is no authenticated subject (must log in first); 403 when authenticated
    // but lacking the required role.
    const anonymous = isAnonymous(req)
    const who = req.systemUser?.externalId ?? req.user?.externalId ?? req.token?.id ?? 'anonymous'
    if (log.w) log.warn(`Denied: ${who} cannot call ${method.toUpperCase()} ${url}`)
    return anonymous
      ? reply.status(401).send(httpError(401, 'Authentication required', 'UNAUTHORIZED'))
      : reply.status(403).send(httpError(403, 'Authorization denied', 'FORBIDDEN'))
  }
  return undefined
}
