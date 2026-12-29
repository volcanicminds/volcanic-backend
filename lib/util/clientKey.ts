import type { FastifyRequest } from 'fastify'
import { normalizeIP, type RateLimitPluginOptions } from '@fastify/rate-limit'

//
// Who a rate limiter counts: one rule for every limiter of the server.
//
// One IPv6 customer is handed a whole /64, so a limit keyed on the full address is met by nobody who
// rotates the last 64 bits. An IPv4 client reaching a dual-stack socket arrives as `::ffff:1.2.3.4`,
// and is the same client as `1.2.3.4`.
//
// `req.ip` is already the client and not the proxy, where `TRUSTED_PROXIES` names the proxy (`proxies.ts`).
//

const IPV6_CLIENT_PREFIX = 64

/**
 * The client behind an address: an IPv6 one is its /64, an IPv4-mapped one is the IPv4 address. Empty
 * without an address: `req.ip` has none for a client that closed its connection.
 */
export const clientKey = (ip: string | null | undefined): string => (ip ? normalizeIP(ip, IPV6_CLIENT_PREFIX) : '')

/**
 * The options the limiter is registered with. A project's `config/plugins.ts` replaces the framework's
 * options whole, so the key goes under whatever the project wrote; a `keyGenerator` of its own wins.
 */
export const rateLimitOptions = (options: RateLimitPluginOptions = {}): RateLimitPluginOptions => ({
  keyGenerator: (req: FastifyRequest) => clientKey(req.ip),
  ...options
})
