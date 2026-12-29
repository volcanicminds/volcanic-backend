import type { FastifyReply, FastifyRequest } from 'fastify'
import * as tracking from '../util/tracker.js'

//
// Fastify skips `preSerialization` for an answer it does not serialize: a 204, a string, a stream.
// The change behind it is recorded here, while the answer can still become an error. The payload
// is already what goes on the wire, so there is no object to compare.
//
export default async (req: FastifyRequest, reply: FastifyReply, payload: unknown) => {
  await tracking.track(req, reply, undefined)
  return payload
}
