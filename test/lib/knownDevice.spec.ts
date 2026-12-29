/* eslint-disable @typescript-eslint/no-explicit-any */
//
// The cookie of a browser its owner has signed in from: what is in it, where it is sent, and which
// cookies count as none. What it is worth to the pace of the passwords is in `passwordPace.spec.ts`
// and, over the login route, in `authFlowRoutes.spec.ts`.
//
import { expect } from 'expect'
import fastify from 'fastify'
import cookie from '@fastify/cookie'
import { loadAuthMode, type Plane } from '../../lib/util/credential.js'
import { isKnownDevice, rememberDevice } from '../../lib/util/knownDevice.js'

const EMAIL = 'anna@acme.test'
const NAMES = { tenant: 'auth_device', control: 'control_device' } as const

describe('util/knownDevice · a browser the owner of an address has signed in from', () => {
  let saved: Record<string, string | undefined>
  let server: any

  beforeEach(async () => {
    saved = { AUTH_MODE: process.env.AUTH_MODE, COOKIE_PATH_PREFIX: process.env.COOKIE_PATH_PREFIX, JWT_SECRET: process.env.JWT_SECRET }
    process.env.AUTH_MODE = 'COOKIE'
    process.env.JWT_SECRET = 'known-device-jwt-secret-32-characters'
    delete process.env.COOKIE_PATH_PREFIX
    loadAuthMode()
    server = fastify()
    await server.register(cookie, { secret: 'known-device-cookie-secret-32-chars-x' })
    server.addHook('onRequest', async (req: any) => {
      if (req.headers['x-tenant']) req.tenantInfo = { id: req.headers['x-tenant'] }
    })
    server.post('/remember/:plane', async (req: any, reply: any) => {
      rememberDevice(reply, req.params.plane, req.body.email)
      return { ok: true }
    })
    server.post('/known/:plane', async (req: any) => ({ known: isKnownDevice(req, req.params.plane, req.body.email) }))
    await server.ready()
  })
  afterEach(async () => {
    await server.close()
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    loadAuthMode()
  })

  const at = (tenant: string | null) => (tenant ? { 'x-tenant': tenant } : {})
  const remember = async (plane: Plane, email = EMAIL, tenant: string | null = 't-1') => {
    const res = await server.inject({ method: 'POST', url: `/remember/${plane}`, payload: { email }, headers: at(tenant) })
    return res.cookies.find((c: any) => c.name === NAMES[plane])
  }
  const known = async (plane: Plane, value: string, email = EMAIL, tenant: string | null = 't-1') => {
    const cookies = { [NAMES[plane]]: value }
    const res = await server.inject({ method: 'POST', url: `/known/${plane}`, payload: { email }, headers: at(tenant), cookies })
    return JSON.parse(res.body).known
  }

  for (const plane of ['tenant', 'control'] as const) {
    it(`is recognised for the address that signed in, on the ${plane} plane, and names nobody in clear`, async () => {
      const set = await remember(plane)
      expect(set).toMatchObject({ path: plane === 'tenant' ? '/auth' : '/system/auth', httpOnly: true, sameSite: 'Strict', maxAge: 90 * 86400 })
      expect(decodeURIComponent(set.value)).not.toContain('anna')
      expect(await known(plane, set.value)).toBe(true)
      expect(await known(plane, set.value, ' ANNA@Acme.test ')).toBe(true)
    })
  }

  it('is sent where a proxy publishes this API', async () => {
    process.env.COOKIE_PATH_PREFIX = '/api'
    expect((await remember('tenant')).path).toBe('/api/auth')
  })

  it('counts as none for another address, another tenant and another plane', async () => {
    const { value } = await remember('tenant')
    expect(await known('tenant', value, 'bruno@acme.test')).toBe(false)
    expect(await known('tenant', value, EMAIL, 't-2')).toBe(false)
    expect(await known('tenant', value, EMAIL, null)).toBe(false)
    // Without a tenant only the plane tells the two apart: whoever holds a cookie can rename it.
    for (const tenant of ['t-1', null]) {
      expect(await known('control', (await remember('tenant', EMAIL, tenant)).value, EMAIL, tenant)).toBe(false)
      expect(await known('tenant', (await remember('control', EMAIL, tenant)).value, EMAIL, tenant)).toBe(false)
    }
  })

  it('counts as none when it is forged, truncated or signed by another server', async () => {
    const { value } = await remember('tenant')
    const raw = server.unsignCookie(value).value as string
    const [device, digest] = raw.split('.')
    const other = Buffer.alloc(32, 7).toString('base64url')
    const forged = [`${other}.${digest}`, `${device}.${other}`, `${device}.${digest.slice(0, -2)}`, device, `${device}.`, `${raw}.x`, '.', '']
    for (const text of forged) expect([text, await known('tenant', server.signCookie(text))]).toEqual([text, false])
    for (const unsigned of [raw, value.slice(0, -3)]) expect(await known('tenant', unsigned)).toBe(false)
    process.env.JWT_SECRET = 'known-device-another-jwt-secret-32-ch'
    expect(await known('tenant', value)).toBe(false)
  })

  it('does not exist in bearer mode', async () => {
    const { value } = await remember('tenant')
    process.env.AUTH_MODE = 'BEARER'
    loadAuthMode()
    expect(await remember('tenant')).toBeUndefined()
    expect(await known('tenant', value)).toBe(false)
  })
})
