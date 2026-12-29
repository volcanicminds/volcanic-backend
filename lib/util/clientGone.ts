import type { FastifyReply } from 'fastify'

/** Aborts when the client of `reply` hangs up before its answer has left: whatever waits for it may stop. */
export function clientGone(reply: FastifyReply): AbortSignal {
  const gone = new AbortController()
  const { raw } = reply
  const closed = () => {
    if (!raw.writableFinished) gone.abort()
  }
  if (raw.closed) closed()
  else raw.once('close', closed)
  return gone.signal
}
