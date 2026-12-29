import type { FastifyReply, FastifyRequest } from 'fastify'

export async function preHandler(req: FastifyRequest, reply: FastifyReply) {
  if (req.headers['x-api-key'] !== 'right') return reply.code(403).send({ statusCode: 403, error: 'Forbidden' })
}

/** Marks every answer, and gives a cookie to the caller that asks for one. */
export async function onSend(req: FastifyRequest, reply: FastifyReply, payload: unknown) {
  reply.header('x-gate', 'passed')
  if (req.headers['x-visitor']) reply.header('set-cookie', `visitor=${req.headers['x-visitor']}`)
  return payload
}
