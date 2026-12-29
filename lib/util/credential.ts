//
// Where the request's credential is, how it is read, and how a session is written.
//
// One module, because the readers and the writers must agree: the tenant is resolved from
// the token before the authentication hook runs, the hook then reads the same token to
// identify the subject, and the login writes it where both will look. Two readers of one
// credential is fine; two ways of finding it is how they drift apart.
//
// Two channels, one kind of credential each.
//
// `AUTH_MODE=COOKIE`, the default, keeps the browser session in a signed httpOnly cookie that
// no script of the page can read, and leaves the `Authorization` header to the integration
// tokens (`/token`), which are issued to programs, not to browsers. The rule is "one source
// per kind of credential", and it is enforced by the authentication hook, not only described
// here: a session token presented in the header of a cookie deployment is refused.
//
// `AUTH_MODE=BEARER` is the explicit choice for clients that cannot hold a cookie: every
// credential travels in the header and is returned in the body.
//
// Each plane has its own pair of cookies. A browser of a platform operator holds the control
// session and, while impersonating, a tenant session at the same time: one cookie for both
// would make opening an impersonation the same act as losing the session that can end it.
//
import type { FastifyReply, FastifyRequest } from 'fastify'
import type { DataHandle, SessionManagement, SessionScope } from '../../types/global.js'
import { authTimeClaim } from './stepUp.js'
import { uuidv7 } from './uuid.js'
import yn from './yn.js'
import {
  CONTROL_ROUTING,
  composeRefreshCredential,
  newSessionSecret,
  sessionExpiries,
  sessionRegistryEnabled,
  sessionSecondsLeft,
  type SessionDeadlines
} from './session.js'

export type AuthMode = 'COOKIE' | 'BEARER'
export type Plane = 'tenant' | 'control'
export type Channel = 'cookie' | 'header'

export interface Credential {
  token: string
  channel: Channel
  /** The header named the `DPoP` scheme: a token bound to a key, with its proof beside it (lib/util/dpop.ts). */
  dpop?: true
}

/**
 * The label of an integration token, signed into it as `typ`, on every plane. A session never
 * carries it, so the label alone says where the subject is looked up: a labelled credential
 * among the tokens only, any other among the persons only. Not the absence of `sid`: a session
 * opened without the registry has none, and would be looked up among the tokens.
 */
export const INTEGRATION_TYP = 'integration'

export const SESSION_COOKIES: Record<Plane, { access: string; refresh: string; refreshRoute: string }> = {
  tenant: { access: 'auth_token', refresh: 'refresh_token', refreshRoute: '/auth/refresh-token' },
  control: { access: 'control_token', refresh: 'control_refresh_token', refreshRoute: '/system/auth/refresh-token' }
}

let loadedMode: AuthMode | undefined

/**
 * Reads `AUTH_MODE` and keeps it for `authMode()`. Unset means `COOKIE`; anything that is not
 * one of the two modes is refused, never read as the other one. `index.ts` calls this before
 * registering anything, so a bad value stops the boot instead of the first request. A test
 * that changes `AUTH_MODE` calls it again.
 */
export function loadAuthMode(): AuthMode {
  loadedMode = undefined
  const raw = process.env.AUTH_MODE
  if (raw === undefined || raw.trim() === '') return (loadedMode = 'COOKIE')
  const mode = raw.trim().toUpperCase()
  if (mode === 'COOKIE' || mode === 'BEARER') return (loadedMode = mode)
  throw new Error(`AUTH_MODE='${raw}' is not an authentication mode: write COOKIE or BEARER`)
}

/**
 * The mode read by `loadAuthMode()`, loaded on first use if nothing has loaded it. Every
 * request asks for it, and reading `process.env` costs a call into the runtime each time.
 */
export function authMode(): AuthMode {
  return loadedMode ?? loadAuthMode()
}

export function isCookieMode(): boolean {
  return authMode() === 'COOKIE'
}

/** The token of the `Authorization` header, under `Bearer` or, for a token bound to a key, `DPoP` (RFC 9449). */
function headerCredential(req: FastifyRequest): { token: string; dpop: boolean } | undefined {
  const auth = (req.headers?.authorization as string) || ''
  const [prefix, token] = auth.split(' ')
  return (prefix === 'Bearer' || prefix === 'DPoP') && token ? { token, dpop: prefix === 'DPoP' } : undefined
}

const headerToken = (req: FastifyRequest): string | undefined => headerCredential(req)?.token

function signedCookie(req: FastifyRequest, name: string): string | undefined {
  const raw = req.cookies?.[name]
  if (!raw || typeof req.unsignCookie !== 'function') return undefined
  const unsigned = req.unsignCookie(raw)
  return unsigned?.valid && unsigned.value ? unsigned.value : undefined
}

/**
 * The raw, still unverified access credential of a request on `plane`, and the channel it
 * came from, or undefined.
 *
 * In cookie mode the header is read first when it is present: it is the explicit credential
 * of a program, the cookie is the ambient one of a browser, and a program that sends a
 * header means it. Which kinds of token each channel may carry is decided by the
 * authentication hook, which is the one place that knows what the subject turned out to be.
 */
export function credentialOf(req: FastifyRequest, plane: Plane = 'tenant'): Credential | undefined {
  const header = headerCredential(req)
  if (header) return header.dpop ? { token: header.token, channel: 'header', dpop: true } : { token: header.token, channel: 'header' }
  if (!isCookieMode()) return undefined

  const cookie = signedCookie(req, SESSION_COOKIES[plane].access)
  return cookie ? { token: cookie, channel: 'cookie' } : undefined
}

/** The refresh token held in the cookie of `plane`, unverified. Cookie mode only. */
export function refreshCookieOf(req: FastifyRequest, plane: Plane): string | undefined {
  return isCookieMode() ? signedCookie(req, SESSION_COOKIES[plane].refresh) : undefined
}

/** The access token held in the cookie of `plane`, unverified, whatever the header says. */
export function accessCookieOf(req: FastifyRequest, plane: Plane): string | undefined {
  return isCookieMode() ? signedCookie(req, SESSION_COOKIES[plane].access) : undefined
}

/**
 * The session token of a handler that reads it by itself (the `sid` of the current session):
 * the cookie in cookie mode, the header in bearer mode, never the other channel. Reading
 * `credentialOf` here would let the header carry a session in cookie mode after all.
 */
function sessionTokenOf(req: FastifyRequest, plane: Plane): string | undefined {
  return isCookieMode() ? accessCookieOf(req, plane) : headerToken(req)
}

/** What a session token says of its session. */
export interface SessionTokenClaims {
  sub?: string
  sid?: string
  imp?: string
  /** `auth_time`: the moment of the proof, when the token carries it. */
  authenticatedAt?: Date
}

/**
 * The claims of the session token of this request, or null for one this server did not sign. The
 * signature is always checked: a public route is reached with any string in the header, and an
 * unchecked `sid` would name somebody else's session. The expiry is not: whoever leaves with a
 * token that has just expired still means the session it belongs to.
 */
export function sessionClaimsOf(req: FastifyRequest, plane: Plane): SessionTokenClaims | null {
  const raw = sessionTokenOf(req, plane)
  if (!raw) return null
  try {
    const { sub, sid, imp, auth_time: provenAt } = req.server.jwt.verify<Record<string, unknown>>(raw, { ignoreExpiration: true })
    const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined)
    const authenticatedAt = typeof provenAt === 'number' ? new Date(provenAt * 1000) : undefined
    return { sub: text(sub), sid: text(sid), imp: text(imp), authenticatedAt }
  } catch {
    return null
  }
}

//
// Writing.
//
// The cookies of a session live as long as the session: both carry the earlier of the two deadlines
// of its row. The token in the access cookie expires by itself, long before, and from then on it
// authenticates nothing; what it still does is name the session, so that a logout closes the row it
// belongs to whenever it comes. A session without a row has only its token, and the cookie lives
// exactly as long as that. A token that cannot expire is never written here.
//

/**
 * Where a proxy publishes this API, when it strips that prefix before forwarding
 * (`COOKIE_PATH_PREFIX=/api`). The refresh cookie is limited to the renewal route, and the
 * browser matches that path against the URL it sees, not the one this process receives; a DPoP
 * proof names that URL too.
 */
export function pathPrefix(): string {
  const raw = (process.env.COOKIE_PATH_PREFIX || '').trim()
  if (!raw || raw === '/') return ''
  return ('/' + raw.replace(/^\/+|\/+$/g, '')).replace(/\/{2,}/g, '/')
}

export function refreshCookiePath(plane: Plane): string {
  return pathPrefix() + SESSION_COOKIES[plane].refreshRoute
}

/**
 * The flow credential's own cookie: a name and a path per plane, so a browser sends it to the
 * flow routes of that plane and to nothing else, and it is never read as a session.
 */
export const FLOW_COOKIES: Record<Plane, { name: string; route: string }> = {
  tenant: { name: 'auth_flow', route: '/auth/flow' },
  control: { name: 'control_flow', route: '/system/auth/flow' }
}

export function flowCookiePath(plane: Plane): string {
  return pathPrefix() + FLOW_COOKIES[plane].route
}

/** The flow credential held in the cookie of `plane`, unverified. Cookie mode only. */
export function flowCookieOf(req: FastifyRequest, plane: Plane): string | undefined {
  return isCookieMode() ? signedCookie(req, FLOW_COOKIES[plane].name) : undefined
}

/**
 * The cookie of a known device (`knownDevice.ts`), sent to every authentication route of its plane:
 * it is not a credential, and no route takes it for one.
 */
export const DEVICE_COOKIES: Record<Plane, { name: string; route: string }> = {
  tenant: { name: 'auth_device', route: '/auth' },
  control: { name: 'control_device', route: '/system/auth' }
}
const DEVICE_COOKIE_SECONDS = 90 * 24 * 60 * 60

/** What the device cookie of `plane` holds, unverified. Cookie mode only. */
export function deviceCookieOf(req: FastifyRequest, plane: Plane): string | undefined {
  return isCookieMode() ? signedCookie(req, DEVICE_COOKIES[plane].name) : undefined
}

/** The seconds a token has left, read from its own `exp`. It refuses a token without one. */
function secondsLeft(reply: FastifyReply, token: string): number {
  const claims = reply.server.jwt.decode<{ exp?: number }>(token)
  if (!claims?.exp) throw new Error('A session cookie must carry a token that expires')
  return Math.max(0, claims.exp - Math.floor(Date.now() / 1000))
}

/** The environments served over plain HTTP, on the developer's machine or in a test. */
const PLAIN_HTTP_ENVIRONMENTS = ['development', 'memory', 'test']

/**
 * `Secure` unless this is one of the environments above, so that a deployment named in any other
 * way, or not named at all, never sends a session in clear. `COOKIE_INSECURE=true` is the one way
 * out, for a deployment that knows it is served over plain HTTP.
 */
function secureCookies(): boolean {
  if (yn(process.env.COOKIE_INSECURE, false)) return false
  return !PLAIN_HTTP_ENVIRONMENTS.includes(process.env.NODE_ENV ?? '')
}

function write(reply: FastifyReply, name: string, token: string, path: string, maxAge: number) {
  reply.setCookie(name, token, {
    path,
    httpOnly: true,
    secure: secureCookies(),
    sameSite: 'strict',
    signed: true,
    maxAge
  })
}

/**
 * The access cookie. `session` is the row the token names, and the cookie lasts as long as it does.
 * Without one (no registry, or an impersonation, which nothing renews) it lasts as long as the token.
 */
export function setAccessCookie(reply: FastifyReply, plane: Plane, token: string, session?: SessionDeadlines | null) {
  const ofToken = secondsLeft(reply, token)
  write(reply, SESSION_COOKIES[plane].access, token, '/', session ? sessionSecondsLeft(session) : ofToken)
}

/**
 * The refresh cookie. The credential inside is opaque and says nothing of its deadline, which is in
 * the row of its session: the caller reads it from there.
 */
export function setRefreshCookie(reply: FastifyReply, plane: Plane, refreshToken: string, maxAgeSeconds: number) {
  write(reply, SESSION_COOKIES[plane].refresh, refreshToken, refreshCookiePath(plane), Math.max(0, Math.floor(maxAgeSeconds)))
}

export function clearAccessCookie(reply: FastifyReply, plane: Plane) {
  reply.clearCookie(SESSION_COOKIES[plane].access, { path: '/' })
}

export function clearRefreshCookie(reply: FastifyReply, plane: Plane) {
  reply.clearCookie(SESSION_COOKIES[plane].refresh, { path: refreshCookiePath(plane) })
}

export function setFlowCookie(reply: FastifyReply, plane: Plane, credential: string, maxAgeSeconds: number) {
  write(reply, FLOW_COOKIES[plane].name, credential, flowCookiePath(plane), Math.max(0, Math.floor(maxAgeSeconds)))
}

export function clearFlowCookie(reply: FastifyReply, plane: Plane) {
  if (isCookieMode()) reply.clearCookie(FLOW_COOKIES[plane].name, { path: flowCookiePath(plane) })
}

export function setDeviceCookie(reply: FastifyReply, plane: Plane, value: string) {
  const { name, route } = DEVICE_COOKIES[plane]
  write(reply, name, value, pathPrefix() + route, DEVICE_COOKIE_SECONDS)
}

export function clearSessionCookies(reply: FastifyReply, plane: Plane) {
  if (!isCookieMode()) return
  clearAccessCookie(reply, plane)
  clearRefreshCookie(reply, plane)
}

/**
 * Where a session is written down, and for whom.
 *
 * The handle is the caller's decision and never this module's: a tenant user's session belongs
 * in the tenant container, a platform identity's in the control plane. `routing` is the
 * segment the refresh token carries so that a later renewal can find that container again
 * before it can read anything.
 */
export interface SessionOrigin {
  ctx: DataHandle
  manager: SessionManagement
  subjectId: string
  scope: SessionScope
  /** Tenant id, or `ctl` for the control plane. */
  routing?: string | null
  ip?: string | null
  userAgent?: string | null
  /** The methods the flow satisfied, kept on the row for a later step-up. */
  authMethods?: string[] | null
}

/**
 * Opens a session for `claims` and hands the credentials over the channel of the configured mode.
 *
 * The refresh token is an opaque secret written into the registry, not a second JWT. What comes
 * back to the client is worthless without the row, the row says which generation is current,
 * and that is what makes rotation and reuse detection possible at all.
 *
 * Without a registry there is **no refresh token**, and that is a decision rather than an
 * omission: a refresh credential nobody can consume is a credential that never expires, and
 * shipping one while calling it a session would be the worse of the two failures.
 *
 * The access token carries `sid`, so an action can be attributed to a session and not only to a
 * subject, and `auth_time`, the moment of this login's proof, which a `freshAuth` route reads;
 * it is there without a registry too, where only a new login can move it. In cookie mode the
 * body carries `null` in place of both tokens: the fields stay, so a client can tell "the
 * session is in the cookie" from "this build has no refresh tokens".
 */
export async function issueSession(
  reply: FastifyReply,
  plane: Plane,
  claims: Record<string, unknown>,
  origin?: SessionOrigin
): Promise<{ token: string | null; refreshToken: string | null | undefined }> {
  let refreshToken: string | undefined
  let deadlines: SessionDeadlines | undefined
  let sid: string | undefined
  const authenticatedAt = new Date()

  if (origin && sessionRegistryEnabled(origin.manager)) {
    // Minted here and not by the store, because the secret carries a tag of it.
    sid = uuidv7()
    const secret = newSessionSecret({ sid, subjectId: origin.subjectId })
    deadlines = sessionExpiries()
    await origin.manager.openSession(origin.ctx, {
      sid,
      subjectId: origin.subjectId,
      scope: origin.scope,
      secret,
      ...deadlines,
      ip: origin.ip ?? null,
      userAgent: origin.userAgent ?? null,
      authMethods: origin.authMethods ?? null,
      authenticatedAt
    })
    refreshToken = composeRefreshCredential(origin.routing || CONTROL_ROUTING, sid, secret).raw
  }

  const token = await reply.jwtSign({ ...claims, ...authTimeClaim(authenticatedAt), ...(sid ? { sid } : {}) })

  if (!isCookieMode()) return { token, refreshToken }

  setAccessCookie(reply, plane, token, deadlines)
  if (refreshToken && deadlines) setRefreshCookie(reply, plane, refreshToken, sessionSecondsLeft(deadlines))
  else clearRefreshCookie(reply, plane)
  return { token: null, refreshToken: null }
}

/** The access token of a session that goes on: its `sid`, when it has a row, and the `auth_time` of its last proof. */
export async function accessTokenOf(
  reply: FastifyReply,
  claims: Record<string, unknown>,
  { sid, authenticatedAt }: { sid?: string; authenticatedAt?: Date | string | null }
): Promise<string> {
  return await reply.jwtSign({ ...claims, ...authTimeClaim(authenticatedAt), ...(sid ? { sid } : {}) })
}

/**
 * Hands the credentials of a session that goes on over the channel of the configured mode: the
 * cookies, which last as long as its row, and null for both fields, or the two tokens for the body.
 * A null `refreshToken` leaves the client the one it holds.
 */
export function deliverSession(
  reply: FastifyReply,
  plane: Plane,
  { token, refreshToken }: { token: string; refreshToken: string | null },
  session: SessionDeadlines
): { token: string | null; refreshToken: string | null } {
  if (!isCookieMode()) return { token, refreshToken }
  setAccessCookie(reply, plane, token, session)
  if (refreshToken) setRefreshCookie(reply, plane, refreshToken, sessionSecondsLeft(session))
  return { token: null, refreshToken: null }
}

/**
 * A new access token, and nothing else, for a session that goes on: one just proven again by a
 * step-up, whose refresh credential does not rotate, because nothing about its ownership changed, or
 * one of a deployment without a registry, which has no `sid` and no refresh credential.
 */
export async function reissueAccess(
  reply: FastifyReply,
  plane: Plane,
  claims: Record<string, unknown>,
  session: { authenticatedAt?: Date | string | null } & ({ sid?: undefined } | ({ sid: string } & SessionDeadlines))
): Promise<string | null> {
  const token = await accessTokenOf(reply, claims, session)
  if (!isCookieMode()) return token
  setAccessCookie(reply, plane, token, session.sid ? session : null)
  return null
}
