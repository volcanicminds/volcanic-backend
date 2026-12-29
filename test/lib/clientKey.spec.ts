//
// Who a rate limiter counts. The limiter itself is the plugin's; what is checked here is that the
// server hands it one client per IPv4 address and one per IPv6 /64, however the address is written.
//
import { expect } from 'expect'
import fastify from 'fastify'
import rateLimit from '@fastify/rate-limit'
import { clientKey, rateLimitOptions } from '../../lib/util/clientKey.js'

describe('util/clientKey · who a rate limiter counts', () => {
  it('reads an IPv4-mapped address as the IPv4 one', () => {
    expect(clientKey('::ffff:1.2.3.4')).toBe('1.2.3.4')
    expect(clientKey('::ffff:102:304')).toBe('1.2.3.4')
    expect(clientKey('1.2.3.4')).toBe('1.2.3.4')
    expect(clientKey('1.2.3.5')).not.toBe(clientKey('1.2.3.4'))
  })

  it('counts a whole /64 as one client, and the next /64 as another', () => {
    const one = clientKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')
    expect(clientKey('2001:db8:1:2:1:2:3:4')).toBe(one)
    expect(clientKey('2001:db8:1:3:aaaa:bbbb:cccc:dddd')).not.toBe(one)
  })

  it('reads a compressed address as the full one', () => {
    expect(clientKey('2001:db8::1')).toBe(clientKey('2001:0db8:0000:0000:0000:0000:0000:0001'))
    expect(clientKey('2001:DB8::1')).toBe(clientKey('2001:db8::1'))
    expect(clientKey('2001:db8::1')).not.toBe(clientKey('2001:db8:0:1::1'))
    expect(clientKey('::1')).not.toBe(clientKey('1.2.3.4'))
  })

  it('has a key for a client that closed its connection, whose address is gone', () => {
    const limiter = rateLimitOptions().keyGenerator as (req: unknown) => unknown
    expect([clientKey(undefined), clientKey(null), limiter({ ip: undefined })]).toEqual(['', '', ''])
  })

  it('is the key of a limiter registered with the options of the server', async () => {
    const server = fastify()
    await server.register(rateLimit, rateLimitOptions({ global: false }))
    server.get('/x', { config: { rateLimit: { max: 1, timeWindow: 60_000 } } }, async () => 'ok')
    await server.ready()
    const from = async (remoteAddress: string) => (await server.inject({ method: 'GET', url: '/x', remoteAddress })).statusCode

    expect(await from('2001:db8:1:2::1')).toBe(200)
    expect(await from('2001:db8:1:2:ffff::9')).toBe(429)
    expect(await from('2001:db8:1:3::1')).toBe(200)
    expect(await from('1.2.3.4')).toBe(200)
    expect(await from('::ffff:1.2.3.4')).toBe(429)
    await server.close()
  })

  it('leaves the key to a project that wrote its own', () => {
    const keyGenerator = () => 'one-for-all'
    expect(rateLimitOptions({ global: false, keyGenerator })).toEqual({ global: false, keyGenerator })
  })
})
