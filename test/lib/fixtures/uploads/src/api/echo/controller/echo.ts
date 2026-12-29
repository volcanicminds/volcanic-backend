import type { FastifyRequest } from 'fastify'

export const answer = (req: FastifyRequest) => ({ received: req.body })
