/* eslint-disable @typescript-eslint/no-explicit-any */
//
// Telling a connection that is not there from a statement that is wrong.
//
// A socket that breaks under a statement fails it with an error of the socket or with a message of
// the driver, and neither has a SQLSTATE. Read as an ordinary failure it becomes a 500, or a refused
// credential where the statement was looking one up. It is named here, where the statement was sent:
// further up, the same `ECONNRESET` may come from an HTTP call of the application.
//
import { errorMonitor } from 'node:events'

/** No connection could be had, or the one in use was cut: what the core answers with a 503 (lib/util/unavailable.ts). */
export class DatabaseUnavailableError extends Error {
  readonly statusCode = 503
  readonly code = 'DATABASE_UNAVAILABLE'
  constructor(cause: unknown) {
    super(`The database gave no connection: ${(cause as Error)?.message || (cause as { code?: string })?.code || 'no reason given'}`, { cause })
    this.name = 'DatabaseUnavailableError'
  }
}

/**
 * The errors a client emitted. It emits one only when its connection is over, and fails the statement
 * in flight with the same object: the reason needs no list of codes, which would never be complete.
 */
const ofAConnection = new WeakSet<Error>()

/** Notes what `client` emits. Through the monitor, which handles nothing: who has to listen still has to. */
export function watchForLoss(client: { on?: (event: symbol, listener: (error: Error) => void) => unknown }): void {
  client.on?.(errorMonitor, (error) => ofAConnection.add(error))
}

/** SQLSTATE class 08, connection exception. */
const OF_THE_SERVER = /^08[0-9A-Z]{3}$/

/**
 * What `pg` and `pg-pool` say when the connection ended, was closed, or never came. The driver gives
 * these no code: `test/lib/connectionLoss.spec.ts` reads them again in the installed packages.
 */
const OF_THE_DRIVER =
  /^(?:Connection terminated(?: unexpectedly| due to connection timeout)?|Client has encountered a connection error and is not queryable|Client was closed and is not queryable|timeout exceeded when trying to connect|timeout expired)$/

const isLoss = (error: any): boolean =>
  ofAConnection.has(error) || OF_THE_SERVER.test(String(error?.code ?? '')) || (!error?.code && OF_THE_DRIVER.test(String(error?.message ?? '')))

/** The error of a statement as its caller is to read it: a lost connection by its name, any other as it is. */
export const namingLoss = (error: unknown): unknown => (isLoss(error) ? new DatabaseUnavailableError(error) : error)

/**
 * Sends a statement in whichever form it was asked for, a promise or a callback in the second or
 * the third place, and names the loss of the connection in its failure.
 */
export function sendNamingLoss(send: (values: any, cb: any) => any, values: any, cb: any): any {
  const naming = (callback: any) =>
    function (this: unknown, error: unknown, ...rest: unknown[]) {
      return callback.call(this, error && namingLoss(error), ...rest)
    }
  if (typeof values === 'function') return send(naming(values), cb)
  if (typeof cb === 'function') return send(values, naming(cb))
  const answer = send(values, cb)
  if (typeof answer?.then !== 'function') return answer
  return answer.then(undefined, (error: unknown) => {
    throw namingLoss(error)
  })
}
