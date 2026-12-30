//
// Response log, and nothing else.
//
// The request's QueryRunner is released in ONE place, `lib/loader/tenant.ts`, never here:
// Fastify runs its onResponse hooks BEFORE the `finish` listener, and two owners of one release
// is how a connection goes back to the pool before its reset runs. No session state is kept to
// undo anyway. Logging a response is this file's whole job.
//
import type { FastifyReply, FastifyRequest } from 'fastify'
import { levelOf, withoutQuery } from '../util/logger.js'

export default async (req: FastifyRequest, reply: FastifyReply) => {
  let extraMessage = ''
  if (log.i && req.startedAt) {
    const elapsed: number = new Date().getTime() - req.startedAt.getTime()
    extraMessage = `(${elapsed}ms)`
  }
  if (log.t) {
    // What the two sides declare: a streamed or compressed answer has no length to tell.
    const sent = Number(reply.getHeader('content-length'))
    extraMessage += `[req ${Number(req.headers['content-length']) || 0}${sent > 0 ? ` res ${sent}` : ''} bytes]`
  }

  log[levelOf(reply.statusCode)](`${req.method} ${withoutQuery(req.url)} ${reply.statusCode} ${extraMessage}`.trim())
}
