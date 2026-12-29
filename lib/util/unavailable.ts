//
// The failures that are nobody's fault and pass by themselves: the database gives no connection, a
// statement runs out of its time, every container this process may open is in use. They answer 503
// with `Retry-After` and a code of their own, in production as well: a client that reads "internal
// error" does not know it may try again, and one that reads 401 throws its credential away.
//

/** What `Retry-After` says, in seconds. */
export const RETRY_AFTER = 5

/** The codes of the data layer, and the SQLSTATE of a server that is full, going down, or out of time. */
const MESSAGES: Record<string, string> = {
  TENANT_CONTAINERS_BUSY: 'This instance is serving as many tenants as it may at once',
  DATABASE_UNAVAILABLE: 'The database is not available right now'
}
const OF_THE_SERVER = new Set(['53200', '53300', '57P01', '57P02', '57P03', '57P05', '57014', '25P03', '55P03'])
/**
 * Class 08, connection exception. A code of the socket (`ECONNRESET`) is not here on purpose: an
 * HTTP call of the application fails with the same one. The data layer names its own.
 */
const OF_THE_CONNECTION = /^08[0-9A-Z]{3}$/

/** The answer to such a failure, or null for any other error. Drizzle wraps the driver's, so the cause chain is read. */
export function unavailable(error: unknown): { code: string; message: string } | null {
  let link = error as { code?: unknown; cause?: unknown } | undefined
  for (let depth = 0; link && depth < 5; depth++, link = link.cause as typeof link) {
    if (typeof link.code !== 'string') continue
    const code = OF_THE_SERVER.has(link.code) || OF_THE_CONNECTION.test(link.code) ? 'DATABASE_UNAVAILABLE' : link.code
    if (Object.hasOwn(MESSAGES, code)) return { code, message: MESSAGES[code] }
  }
  return null
}
