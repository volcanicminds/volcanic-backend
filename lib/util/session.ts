/* eslint-disable @typescript-eslint/no-explicit-any */
import crypto from 'crypto'
import type { FastifyRequest } from 'fastify'
import type { ControlHandle, DataHandle, Session, SessionScope } from '../../types/global.js'
import { recordTenantAccess } from './accessLog.js'
import { derivedKey } from './derivedKey.js'
import { envInt } from './env.js'
import { dataContext, isTenancyEnabled } from './tenancy.js'

//
// The refresh credential.
//
// The refresh token is opaque and self-describing: `vs1.<routing>.<sid>.<secret>`. Only the
// secret is a credential; the first three fields are addressing, and none of them is trusted
// until the registry says the hash of the secret matches a live row.
//
// The secret is `<random>.<tag>`, the tag a MAC of the session, the identifier of its subject and the
// random part. The registry remembers two generations; the tag is what recognises an older one, so a
// credential stolen many renewals ago still closes the session it was taken from. It opens nothing:
// only a hash does. The identifier is in it because a password change moves the session that goes on
// to a new one: a copy made before the change names a row it was never minted for, and cannot close
// the session its owner has just secured.
//
// Why not a JWT. A signature is worth having when the receiver must decide alone, and here the
// receiver cannot: the renewal has to read the session row anyway, to learn whether that
// generation was already spent. So a signature would add a second secret to manage, a second
// namespace that verifies as the first whenever the two secrets coincide, and a set of claims
// that go stale. An opaque secret is worth nothing without the database, which is the property that
// actually matters here.
//
// Why the routing prefix, which looks like a leak of the tenant id. In multi-tenant the session
// row lives INSIDE the tenant's container and there is no global index of sessions: to read the
// row you must first choose the container, so the container has to be named by something that
// arrives with the request. The tenant id is not a secret (it travels in every access token
// already) and the prefix is verified against the tenant of the request, exactly as
// `TENANT_MISMATCH` does for the access token.
//
export const SESSION_TOKEN_VERSION = 'vs1'

/** The routing segment of a session that belongs to the platform rather than to a tenant. */
export const CONTROL_ROUTING = 'ctl'

/** The routing segment of a tenant session opened by this request: one container, one name, where there are no tenants. */
export const tenantRouting = (req: FastifyRequest): string =>
  isTenancyEnabled() ? (req.tenantInfo?.id ?? CONTROL_ROUTING) : CONTROL_ROUTING

export interface RefreshCredential {
  /** Tenant id, or `ctl` for the control plane. */
  routing: string
  sid: string
  /** The only part that is a credential. The registry stores its SHA-256 and nothing else. */
  secret: string
  /** The whole token, as it goes into the cookie or the body. */
  raw: string
}

const SEGMENT = /^[A-Za-z0-9_-]{1,128}$/

/** 32 bytes from the CSPRNG, base64url. Never derived from the subject or from the time. */
export function randomSecret(): string {
  return crypto.randomBytes(32).toString('base64url')
}

// Another `JWT_SECRET` makes the tags already issued unreadable: their sessions renew all the same,
// by hash.
const TAG_KEY = 'volcanic session refresh tag'
const SUCCESSOR_KEY = 'volcanic session refresh successor'

const macOf = (label: string, text: string): Buffer => crypto.createHmac('sha256', derivedKey(label)).update(text).digest()

/** What a secret is minted for: a session, and the identifier its subject has. The row of a session is one. */
export type SecretOwner = Pick<Session, 'sid' | 'subjectId'>

const tagOf = ({ sid, subjectId }: SecretOwner, random: string): Buffer => macOf(TAG_KEY, JSON.stringify([sid, subjectId, random]))

const tagged = (owner: SecretOwner, random: string): string => `${random}.${tagOf(owner, random).toString('base64url')}`

/** A secret of `owner` that comes from no other: the first of a session, and the one a password change gives it. */
export function newSessionSecret(owner: SecretOwner): string {
  return tagged(owner, randomSecret())
}

/**
 * The secret that follows `spent` in the session of `owner`: always the same one, so everybody who
 * holds `spent` is handed one successor without a copy of it being kept anywhere. Nobody computes it
 * without the key.
 */
export function successorSecret(owner: SecretOwner, spent: string): string {
  return tagged(owner, macOf(SUCCESSOR_KEY, `${owner.sid}.${spent}`).toString('base64url'))
}

/** Whether this process, or another with its `JWT_SECRET`, minted `secret` for `owner`. */
export function isSecretOf(owner: SecretOwner, secret: string): boolean {
  const [random, tag] = secret.split('.')
  const presented = Buffer.from(tag ?? '', 'base64url')
  const expected = tagOf(owner, random)
  return presented.length === expected.length && crypto.timingSafeEqual(presented, expected)
}

/** The token handed to the client. */
export function composeRefreshCredential(routing: string, sid: string, secret: string): RefreshCredential {
  return { routing, sid, secret, raw: [SESSION_TOKEN_VERSION, routing, sid, secret].join('.') }
}

/**
 * The parts of a presented token, or null.
 *
 * Null for anything that is not exactly five well-formed segments, because this runs on a
 * string a stranger chose: a malformed token is a refusal the caller writes, never an exception
 * that becomes a 500 and tells the sender something about the inside of the process.
 */
export function parseRefreshCredential(raw: unknown): RefreshCredential | null {
  if (typeof raw !== 'string' || raw.length < 8 || raw.length > 512) return null
  const parts = raw.split('.')
  if (parts.length !== 5) return null
  const [version, ...segments] = parts
  if (version !== SESSION_TOKEN_VERSION || !segments.every((segment) => SEGMENT.test(segment))) return null
  const [routing, sid, random, tag] = segments
  return { routing, sid, secret: `${random}.${tag}`, raw }
}

//
// Lifetimes.
//
// Two clocks and a tolerance, and each one answers a different question. Inactivity
// ends a session nobody is using; the absolute lifetime ends a session that renews for ever;
// the grace window is what keeps two tabs renewing in the same instant from looking like a
// theft. Seconds everywhere, because a duration written as `180d` in one place and as a number
// in another is two units nobody converts in the same direction.
//
export interface SessionLifetimes {
  idleSeconds: number
  absoluteSeconds: number
  graceSeconds: number
}

const DEFAULTS: SessionLifetimes = {
  idleSeconds: 30 * 24 * 60 * 60,
  absoluteSeconds: 180 * 24 * 60 * 60,
  graceSeconds: 10
}

/** A number of the configuration block, or the default. Zero counts only where `min` is zero. */
const configuredInt = (value: unknown, fallback: number, min = 1): number => {
  const parsed = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : NaN
  return Number.isFinite(parsed) && parsed >= min ? Math.floor(parsed) : fallback
}

function block(): Record<string, unknown> {
  const sessions = (global as any)?.config?.options?.sessions
  return sessions && typeof sessions === 'object' ? (sessions as Record<string, unknown>) : {}
}

/** Configuration first, environment as the override a deployment can turn without a release. */
export function sessionLifetimes(): SessionLifetimes {
  const configured = block()
  return {
    idleSeconds: envInt('SESSION_IDLE_TTL', configuredInt(configured.idleTtl, DEFAULTS.idleSeconds)),
    absoluteSeconds: envInt('SESSION_ABSOLUTE_TTL', configuredInt(configured.absoluteTtl, DEFAULTS.absoluteSeconds)),
    // Zero is a legitimate choice here: no tolerance at all.
    graceSeconds: envInt('SESSION_GRACE_SECONDS', configuredInt(configured.graceSeconds, DEFAULTS.graceSeconds, 0), { min: 0 })
  }
}

/** The two moments a session opened now would carry. */
export function sessionExpiries(from = new Date()): { idleExpiresAt: Date; absoluteExpiresAt: Date } {
  const { idleSeconds, absoluteSeconds } = sessionLifetimes()
  return {
    idleExpiresAt: new Date(from.getTime() + idleSeconds * 1000),
    absoluteExpiresAt: new Date(from.getTime() + absoluteSeconds * 1000)
  }
}

export interface SessionDeadlines {
  idleExpiresAt: Date | string
  absoluteExpiresAt: Date | string
}

/** The seconds a session has left: the earlier of its two deadlines, and never less than zero. */
export function sessionSecondsLeft(session: SessionDeadlines): number {
  const deadlines = [session.idleExpiresAt, session.absoluteExpiresAt].map((at) => new Date(at).getTime()).filter((at) => !Number.isNaN(at))
  return Math.max(0, Math.floor((Math.min(...deadlines) - Date.now()) / 1000))
}

/** The idle clock a renewal pushes forward, never past the absolute one. */
export function nextIdleExpiry(absoluteExpiresAt: Date | string, from = new Date()): Date {
  const { idleSeconds } = sessionLifetimes()
  const absolute = absoluteExpiresAt instanceof Date ? absoluteExpiresAt : new Date(absoluteExpiresAt)
  const candidate = new Date(from.getTime() + idleSeconds * 1000)
  return Number.isNaN(absolute.getTime()) || candidate <= absolute ? candidate : absolute
}

/**
 * Whether this deployment keeps a session registry.
 *
 * The block can turn it off explicitly, but the real switch is the manager: without a data
 * layer there is nothing to write the row in, and that means no renewal at all rather than a
 * renewal that pretends to rotate.
 */
export function sessionRegistryEnabled(manager: { isImplemented?: () => boolean } | undefined): boolean {
  if (block().enabled === false) return false
  // `JWT_REFRESH=false` kept its meaning through the change of mechanism: it is the deployment
  // that wants sessions to end when the access token does, and nothing to renew them.
  const raw = (process.env.JWT_REFRESH || '').trim().toLowerCase()
  if (raw === 'false' || raw === '0' || raw === 'no') return false
  return typeof manager?.isImplemented === 'function' && manager.isImplemented()
}

/** Whether the session `sid` goes on, under whatever identifier and secret it has now. */
export async function isLiveSession(req: FastifyRequest, ctx: DataHandle, sid: string): Promise<boolean> {
  const sessions = req.server['sessionManager']
  // No secret is empty, so the answer is about the row alone.
  return sessionRegistryEnabled(sessions) && (await sessions.findBySecret(ctx, '', 0, sid)).outcome === 'named'
}

/** An account as it was read: its identifier may have been renewed since. */
interface Account {
  id: string
  externalId?: string | null
}

/** The two acts on an account that both planes have, over the manager of each. */
function accountsOf(req: FastifyRequest, plane: SessionScope, ctx: DataHandle) {
  if (plane === 'control') {
    const users = req.server['systemUserManager']
    const control = ctx as ControlHandle
    return {
      renew: (id: string, from?: string) => users.resetExternalId(control, id, { from }),
      read: async (id: string): Promise<Account | null> => await users.retrieveSystemUserById(control, id)
    }
  }
  const users = req.server['userManager']
  return {
    renew: (id: string, from?: string) => users.resetExternalId(ctx, id, { from }),
    read: async (id: string): Promise<Account | null> => await users.retrieveUserById(ctx, id)
  }
}

/**
 * Renews the identifier of an account and closes the sessions of the one it had, all but `keepSid`,
 * for the acts that sign somebody out: a block and a new password, on the handle of their transaction.
 *
 * The identifier stops the tokens already signed and is enough without a registry; closing the rows
 * makes the list of sessions tell the truth, and keeps them closed when the account comes back. The
 * account row is written before the sessions, here as in every transaction that writes both, so no two
 * of them wait for each other.
 *
 * Null when the account does not exist.
 */
export async function signOutAccount(
  req: FastifyRequest,
  plane: SessionScope,
  ctx: DataHandle,
  account: Account,
  reason: string,
  keepSid?: string
): Promise<{ externalId: string; retired: string | null } | null> {
  const accounts = accountsOf(req, plane, ctx)
  let retired = account.externalId ?? null
  let externalId = await accounts.renew(account.id, retired ?? undefined)
  if (!externalId) {
    // Renewed by another act since it was read. The row is read again under the lock the first try
    // took, so nobody can renew it a second time.
    const standing = await accounts.read(account.id)
    if (!standing) return null
    retired = standing.externalId ?? null
    externalId = await accounts.renew(account.id, retired ?? undefined)
    if (!externalId) return null
  }
  const sessions = req.server['sessionManager']
  if (retired && sessionRegistryEnabled(sessions)) await sessions.revokeAllOfSubject(ctx, retired, reason, keepSid)
  return { externalId, retired }
}

export interface SessionEnding {
  /**
   * The one session that goes on. Its row is moved to the new identifier and gets a new secret, and
   * the caller owes that client both credentials, since the ones it holds have stopped too.
   */
  keepSid?: string
  /** The write that ends them, a new password: it works on the handle it is given, and answers false when it changed nothing. */
  change?: (ctx: DataHandle) => Promise<boolean>
}

/** `kept` is the session that goes on, with its new secret; null when none was to, or the one named was not live. */
export interface EndedSessions {
  externalId: string
  kept: { session: Session; secret: string } | null
}

/**
 * Ends every session of a user, whatever it holds: a new password, by any of its routes, and the
 * request to sign out everywhere all end here.
 *
 * The sessions and the write that ends them stand or fall together, in one transaction of the user
 * manager (`within`): `change` first and then `signOutAccount`, so the account row comes before the
 * sessions, and the session that goes on last. Null when `change` answers false, and then nothing has
 * ended.
 *
 * A manager without `within` gets the other order, every step on its own: the sessions, the
 * identifier, `change`, and the session that goes on. A failure in between signs everybody out, and
 * never leaves a stranger inside an account whose password has just been replaced; and with no
 * transaction to hold two locks, the order of the rows cannot make two requests wait for each other.
 */
export async function endSessions(
  req: FastifyRequest,
  user: Account,
  reason: string,
  { keepSid, change }: SessionEnding = {}
): Promise<EndedSessions | null> {
  const users = req.server['userManager']
  const sessions = req.server['sessionManager']
  const registry = sessionRegistryEnabled(sessions)

  // A random secret and not the successor of the one presented: whoever holds a copy of that one
  // would be handed the successor too.
  const keep = async (ctx: DataHandle, retired: string | null, externalId: string): Promise<EndedSessions> => {
    if (!registry || !retired || !keepSid) return { externalId, kept: null }
    const secret = newSessionSecret({ sid: keepSid, subjectId: externalId })
    const session = await sessions.moveSession(ctx, keepSid, retired, externalId, secret)
    return { externalId, kept: session && { session, secret } }
  }
  // Under the identifier that has ended: every row of this subject so far, here and in the log, carries it.
  const record = (retired: string | null) =>
    recordTenantAccess(req, { event: 'tokens.invalidated', outcome: 'success', subjectId: retired })

  if (users.within) {
    const ended = await users.within(dataContext(req), async (tx) => {
      if (change && !(await change(tx))) return null
      const out = await signOutAccount(req, 'tenant', tx, user, reason, keepSid)
      return out && { retired: out.retired, ...(await keep(tx, out.retired, out.externalId)) }
    })
    if (!ended) return null
    // After the commit: the access log writes on the handle of the request, which would wait for
    // the transaction that waits for it wherever the container has one connection.
    const { retired, ...answer } = ended
    await record(retired)
    return answer
  }

  const ctx = dataContext(req)
  const retired = user.externalId ?? null
  if (registry && retired) await sessions.revokeAllOfSubject(ctx, retired, reason, keepSid)
  const externalId = await users.resetExternalId(ctx, user.id)
  if (!externalId) return null
  await record(retired)
  if (change && !(await change(ctx))) return null
  return await keep(ctx, retired, externalId)
}
