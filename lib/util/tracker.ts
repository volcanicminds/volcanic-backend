/* eslint-disable @typescript-eslint/no-explicit-any */
import { isDeepStrictEqual } from 'node:util'
import type { ChangedField, FastifyRequest, FastifyReply, TrackChanges } from '../../types/global.js'
import { dataContext } from './tenancy.js'
import { withoutQuery } from './logger.js'

//
// The audit trail, and what happens when it cannot be written.
//
// A system that promises an audit trail and silently does not keep one is worse than one that
// fails visibly.
//
// So, in order:
//
//   1. the tracker passes `dataContext(req)`, so the change lands inside the tenant's own
//      container, next to the row it describes;
//   2. a tracking failure FAILS THE REQUEST, with `TRACKING_FAILED` and a 500. That is the
//      default and it is deliberate;
//   3. a route that considers tracking accessory declares `tracking: { strict: false }`, and
//      then the failure is logged and the response proceeds.
//
// One consequence, stated rather than hidden: the change is written after the handler has
// already written its own row, and the two are not in one transaction. Strict mode therefore
// answers 500 on a request whose data change DID happen. Making them atomic means running
// the handler inside the tracker's transaction, which is a different design; a visible
// inconsistency beats an invisible one.
//
export class TrackingError extends Error {
  readonly statusCode = 500
  readonly error = 'Internal Server Error'
  readonly code = 'TRACKING_FAILED'
  constructor(what: string, cause: unknown) {
    super(`Tracking changes: ${what} failed, and this route tracks in strict mode`)
    this.name = 'TrackingError'
    this.cause = cause
  }
}

/**
 * Reads the row as it stands before the handler touches it, so the diff has a baseline.
 *
 * The framework can only do this for tables it knows. A consumer's own entity is not
 * registered anywhere (there is no `global.entity`), so for those the consumer sets
 * `req.trackingData` in a hook of its own; when nobody does, the change is still recorded,
 * with the previous values simply absent rather than invented.
 */
export async function initialize(req: FastifyRequest, _reply: FastifyReply) {
  const tc = getTrackingConfigIfEnabled(req)
  if (!tc || !req.server['trackingManager']?.isImplemented()) return
  if (req.trackingData !== undefined) return // the consumer already supplied the baseline

  const key = idInUrl(req, tc)
  if (!tc.entity || key === undefined) return

  try {
    req.trackingData = await req.server['trackingManager'].retrieveBy(dataContext(req), tc.entity, key)
    if (log.t) log.trace(`Tracking changes: baseline for ${tc.entity} ${key} ${req.trackingData ? 'loaded' : 'not available'}`)
  } catch (error) {
    onFailure(req, tc, 'reading the previous state', error)
  }
}

const recorded = new WeakSet<object>()

/**
 * Records what a successful request changed, once per request: `preSerialization` calls it with
 * the object the handler answered, and `onSend` for the answers that never reach
 * `preSerialization` (a 204, a string, a stream).
 */
export async function track(req: FastifyRequest, reply: FastifyReply, answer: unknown) {
  const tc = getTrackingConfigIfEnabled(req)
  if (!tc || !req.server['trackingManager']?.isImplemented()) return

  if (recorded.has(req)) return
  recorded.add(req)

  // A request that did not succeed changed nothing worth recording.
  if (reply.statusCode >= 400) return

  try {
    const { entity } = tc
    const payload = asRecord(answer)
    const oldData = asRecord(req.trackingData)
    const method = req.method?.toUpperCase()
    const status = method === 'POST' ? 'create' : method === 'DELETE' ? 'delete' : 'update'

    // The URL says which row an update or a delete is about. A create has no row to name, and
    // its answer says which one it made.
    const [fromUrl, fromBaseline, fromAnswer] = [idInUrl(req, tc), oldData?.[tc.primaryKey], payload?.[tc.primaryKey]]
    const id = status === 'create' ? (fromAnswer ?? fromBaseline ?? fromUrl) : (fromUrl ?? fromBaseline ?? fromAnswer)

    if (id == null || id === '') {
      // Not a tracking failure: neither the URL nor the response carries an identifier, so there
      // is nothing to attach a change to. It stays a log line even in strict mode.
      if (log.w) log.warn(`Tracking changes: no ${tc.primaryKey} in the URL or the response of ${req.method} ${withoutQuery(req.url)}`)
      return
    }

    const ctx = dataContext(req)
    const contents: ChangedField[] = []

    if (status !== 'delete') {
      if (!payload) {
        if (log.w) log.warn(`Tracking changes: ${req.method} ${withoutQuery(req.url)} answered no object, so there is nothing to compare`)
        return
      }
      const manager = req.server['trackingManager']
      const sensitive = new Set(await manager.sensitiveFields(ctx, entity))
      // What a field carries inside may be a row of any table, whose secrets this entity does not declare.
      const inside = new Set([...sensitive, ...(await manager.sensitiveFields(ctx))])
      const fields: string[] = tc.fields?.includes || Object.keys(payload)
      // The primary key identifies the row, it is not one of its changes. With a baseline
      // it filters itself out because old and new match; without one it would be
      // recorded as if the row had just acquired its own id.
      const excludes: string[] = [...(tc.fields?.excludes || []), tc.primaryKey]

      for (const field of fields) {
        const newValue = payload[field]
        if (excludes.includes(field) || newValue === undefined) continue

        if (sensitive.has(field)) {
          // That a password changed is worth knowing, and what it changed to is not. Without the
          // previous value nobody can say it changed, and nothing is written.
          if (oldData && field in oldData && isFieldChanged(oldData[field], newValue)) contents.push({ key: field, redacted: true })
          continue
        }

        // No baseline: the entry records what the field became and omits `old` entirely,
        // so a reader can tell "the previous value was not captured" from "it was empty".
        if (!oldData) {
          contents.push({ key: field, new: withoutSensitive(newValue, inside) })
        } else if (isFieldChanged(oldData[field], newValue)) {
          contents.push({ key: field, old: withoutSensitive(oldData[field], inside), new: withoutSensitive(newValue, inside) })
        }
      }
      if (!contents.length) return
    }

    if (log.t) log.trace(`Tracking changes: add change for ${entity}, ${id}, ${status}`)
    await req.server['trackingManager'].addChange(ctx, {
      entityName: entity,
      entityId: String(id),
      status,
      userId: req.user?.id ?? null,
      tokenId: req.token?.id ?? null,
      // Which impersonation session wrote this, when one did. Without it the trail
      // would say a tenant user made the change, which is true of the credential and false
      // of the person.
      impersonationId: req.impersonation?.id ?? null,
      contents
    })
  } catch (error) {
    onFailure(req, tc, 'writing the change', error)
  }
}

/** The identifier the URL names. Never the body or the query: they would choose which row the trail talks about. */
const idInUrl = (req: FastifyRequest, tc: TrackedRoute): string | undefined =>
  (req.parameters() as Record<string, string | undefined>)[tc.primaryKey]

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null

/** `value` as it is written to the trail: a related row carried inside a field keeps its secrets out too. */
function withoutSensitive(value: unknown, sensitive: Set<string>): unknown {
  if (Array.isArray(value)) return value.map((item) => withoutSensitive(item, sensitive))
  const record = value instanceof Date ? null : asRecord(value)
  if (!record) return value
  if (typeof record.toJSON === 'function') return withoutSensitive(record.toJSON(), sensitive)
  return Object.fromEntries(
    Object.entries(record)
      .filter(([key]) => !sensitive.has(key))
      .map(([key, item]) => [key, withoutSensitive(item, sensitive)])
  )
}

/**
 * Strict is the default: the failure is either visible in the response or it is a lie of
 * omission. The error handler logs what is thrown here, with its cause.
 */
function onFailure(req: FastifyRequest, tc: TrackedRoute, what: string, error: unknown): void {
  if (isStrict(req)) throw new TrackingError(what, error)
  if (log.e) log.error(error, `Tracking changes: ${what} failed on ${tc.code}`)
}

/** Route declaration wins, then the deployment default in `config/tracking.ts`, then strict. */
export function isStrict(req: FastifyRequest): boolean {
  const onRoute = (req.routeOptions?.config as any)?.tracking?.strict
  if (typeof onRoute === 'boolean') return onRoute

  const deployment = (global as any).trackingConfig?.strict
  if (typeof deployment === 'boolean') return deployment

  return true
}

type TrackedRoute = TrackChanges & { code: string; primaryKey: string }

/** The name every row is identified by, unless a tracked route says its own. */
const defaultKey = (): string => global.trackingConfig?.primaryKey ?? 'id'

function getTrackingConfigIfEnabled(req: FastifyRequest): TrackedRoute | null {
  try {
    // The router writes the route's url into `routeOptions.config`; `req.routeConfig` does not
    // exist in Fastify v5.
    const code = `${req.method?.toUpperCase()}::${req.routeOptions?.config?.url || req.url}`
    const tc = global.tracking[code]
    return tc?.enable ? { ...tc, code, primaryKey: tc.primaryKey ?? defaultKey() } : null
  } catch (error) {
    if (log.e) log.error(error)
    return null
  }
}

/**
 * Whether two values of a field differ. A related row is compared by its primary key, whether each
 * side carries the row or the key alone; an array, a JSON value and a date by what they contain.
 * `null` and `undefined` are the same absence.
 *
 * A JSON object with a property named like the primary key reads as a related row.
 */
export function isFieldChanged(oldValue: unknown, newValue: unknown): boolean {
  if (oldValue == null || newValue == null) return oldValue != newValue
  if (oldValue instanceof Date || newValue instanceof Date) return timeOf(oldValue) !== timeOf(newValue)

  if (typeof oldValue === 'object' || typeof newValue === 'object') {
    const [oldKey, newKey] = [relationKey(oldValue), relationKey(newValue)]
    return oldKey !== undefined && newKey !== undefined ? oldKey !== newKey : !isDeepStrictEqual(oldValue, newValue)
  }

  return oldValue != newValue
}

/** The instant of a date, or of what the other side holds for it: an ISO string, a number of milliseconds. */
const timeOf = (value: unknown): number => new Date(value as Date | string | number).getTime()

/** The primary key of a related row, or the key itself when the value is one. */
function relationKey(value: unknown): string | undefined {
  const key = typeof value === 'object' ? asRecord(value)?.[defaultKey()] : value
  return typeof key === 'string' || typeof key === 'number' ? String(key) : undefined
}
