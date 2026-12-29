/** The SQLSTATE of a failed statement: Drizzle wraps the driver's error, so it is looked for down the cause chain. */
export function sqlStateOf(error: unknown): string | undefined {
  let link = error as { code?: unknown; cause?: unknown } | undefined
  for (let depth = 0; link && depth < 5; depth++, link = link.cause as typeof link) {
    if (typeof link.code === 'string') return link.code
  }
  return undefined
}

/** A statement gave up waiting for a lock (`lock_timeout`): nothing was done, and it can be tried again. */
export const LOCK_NOT_AVAILABLE = '55P03'
