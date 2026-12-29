import { createHmac, timingSafeEqual } from 'crypto'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { deviceCookieOf, isCookieMode, setDeviceCookie, type Plane } from './credential.js'
import { derivedKey } from './derivedKey.js'
import { normalizeEmail } from './email.js'
import { randomSecret } from './session.js'

//
// A browser the owner of an address has signed in from.
//
// Its cookie says one thing, "the last address signed in here is this one", and authorises nothing:
// it only counts the passwords tried from the browsers of that address apart from everybody else's
// (`passwordPace.ts`). So it is read without a database, it survives the logout, and a new password
// does not end it. The address is never in it in clear, only a keyed digest that also covers the
// plane, the tenant and the device: the cookie of another address, tenant or plane is the same as none.
//
// Cookie mode only: a bearer client keeps nothing this server can recognise it by.
//

/** The tenant is the one this request resolved to, never one the cookie names. */
function digestOf(req: FastifyRequest, plane: Plane, email: string, device: string): Buffer {
  const tenantId = plane === 'tenant' ? (req.tenantInfo?.id ?? null) : null
  return createHmac('sha256', derivedKey('volcanic known device'))
    .update(JSON.stringify([device, plane, tenantId, normalizeEmail(email)]))
    .digest()
}

/** Marks this browser as one `email` has signed in from. A new device id each time: it follows nobody. */
export function rememberDevice(reply: FastifyReply, plane: Plane, email: string): void {
  if (!isCookieMode()) return
  const device = randomSecret()
  setDeviceCookie(reply, plane, `${device}.${digestOf(reply.request, plane, email, device).toString('base64url')}`)
}

/** Whether the cookie of this browser names `email`: false for any other cookie and for none. */
export function isKnownDevice(req: FastifyRequest, plane: Plane, email: string): boolean {
  const [device, digest, ...rest] = (deviceCookieOf(req, plane) ?? '').split('.')
  if (!device || !digest || rest.length) return false
  const held = Buffer.from(digest, 'base64url')
  const expected = digestOf(req, plane, email, device)
  return held.length === expected.length && timingSafeEqual(held, expected)
}
