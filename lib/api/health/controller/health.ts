import { setTimeout as delay } from 'node:timers/promises'
import { FastifyReply, FastifyRequest } from 'fastify'
import type { DataProvider } from '../../../../types/global.js'
import { isClosing } from '../../../loader/shutdown.js'
import { httpError } from '../../../util/httpError.js'

/** The process is alive. Never the database: restarting this process would not bring it back. */
export function check(_req: FastifyRequest, reply: FastifyReply) {
  reply.send({ ok: true })
}

/** How long the control database may take to answer. */
const PING_LIMIT_MS = 2000

/** The query in progress, by data layer: a public route must not be a way to fill the pool. */
const pinging = new WeakMap<DataProvider, Promise<boolean>>()

function ping(provider: DataProvider): Promise<boolean> {
  const inProgress = pinging.get(provider)
  if (inProgress) return inProgress

  const answer = (async () => {
    try {
      await provider.ping?.(PING_LIMIT_MS)
      return true
    } catch (err) {
      if (log.w) log.warn({ err }, 'Not ready: the control database does not answer')
      return false
    } finally {
      pinging.delete(provider)
    }
  })()
  pinging.set(provider, answer)
  return answer
}

/** The instance can take traffic. The answer says whether, the log says why not. */
export async function ready(req: FastifyRequest, reply: FastifyReply) {
  const provider = (req.server as unknown as { provider?: DataProvider }).provider
  // The wait has a limit of its own: a pool with no free connection queues the query without one.
  const answers = !provider || (await Promise.race([ping(provider), delay(PING_LIMIT_MS, false, { ref: false })]))
  if (!answers || isClosing(req.server)) {
    return reply.status(503).send(httpError(503, 'Not ready', 'NOT_READY'))
  }
  return { ok: true }
}
