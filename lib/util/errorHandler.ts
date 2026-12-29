import { STATUS_CODES } from 'node:http'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { httpError, type HttpErrorBody } from './httpError.js'
import { levelOf, withoutQuery } from './logger.js'
import { RETRY_AFTER, unavailable } from './unavailable.js'
import yn from './yn.js'

type Described = { statusCode?: number; status?: number; error?: string }
type Thrown = Described & { code?: unknown; name?: string; message?: string; query?: unknown; err?: Described }

/**
 * What the client may read of the message, when details are not hidden. The error of a failed
 * statement (it carries the `query`) has the SQL and its parameters for a message, a password hash
 * or somebody else's address among them, and no environment is a reason to answer with those.
 */
const readable = (thrown: Thrown) => (typeof thrown.query === 'string' ? 'A database statement failed: the log says which' : thrown.message)

/**
 * Turns what a request threw into its answer. The one place that does: an `onError` hook observes
 * the error and cannot answer (Fastify refuses a `send` there). Each error is logged here, once.
 *
 * `HIDE_ERROR_DETAILS` follows `NODE_ENV` when it is not set, so a production build hides. Hidden,
 * a message never leaves; and a 5xx says `INTERNAL_ERROR` whatever was thrown, because its code
 * is as likely to be a driver's (`22P02`, `ECONNREFUSED`) as one of ours. The exception is a failure
 * that passes by itself (unavailable.ts), whose code tells the client to try again. The code of a 4xx always
 * leaves: it is the contract with the client. An answer a handler writes itself with `reply.send`
 * does not pass through here.
 */
export function errorHandler(error: unknown, req: FastifyRequest, reply: FastifyReply) {
  const passing = unavailable(error)
  if (passing) {
    log.error(error)
    return reply.code(503).header('retry-after', String(RETRY_AFTER)).send(httpError(503, passing.message, passing.code))
  }

  const thrown: Thrown = typeof error === 'object' && error !== null ? error : { message: String(error) }
  // A controller may set the status before sending an Error, and Fastify derives it from the
  // error only while it is still 200: `reply.status(403).send(new Error(...))` stays a 403.
  const fromReply = reply.statusCode >= 400 ? reply.statusCode : 0
  const statusCode = thrown.statusCode || thrown.status || thrown.err?.statusCode || thrown.err?.status || fromReply || 500
  const code = typeof thrown.code === 'string' ? thrown.code : undefined
  const name = thrown.error || thrown.err?.error || code || thrown.name || 'Error'

  if (statusCode >= 500) log.error(error)
  else log[levelOf(statusCode)](`${req.method} ${withoutQuery(req.url)} refused with ${code ?? name}: ${thrown.message ?? ''}`)

  const hide = yn(process.env.HIDE_ERROR_DETAILS, process.env.NODE_ENV === 'production')
  const body: HttpErrorBody =
    hide && statusCode >= 500
      ? { ...httpError(statusCode, undefined, 'INTERNAL_ERROR'), error: STATUS_CODES[statusCode] ?? 'Error' }
      : { statusCode, error: name, ...(code ? { code } : {}), ...(!hide && thrown.message ? { message: readable(thrown) } : {}) }
  return reply.code(statusCode).send(body)
}
