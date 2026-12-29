import type { FastifyReply, FastifyRequest } from 'fastify'

export async function preHandler(req: FastifyRequest, reply: FastifyReply) {
  if (req.headers['x-api-key'] !== 'right') return reply.code(403).send({ statusCode: 403, error: 'Forbidden' })
}
