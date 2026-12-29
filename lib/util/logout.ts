import type { FastifyReply, FastifyRequest } from 'fastify'
import type { DataHandle } from '../../types/global.js'
import { recordAccess } from './accessLog.js'
import { clearSessionCookies, sessionClaimsOf } from './credential.js'
import type { Plane } from './credential.js'
import { sessionRegistryEnabled } from './session.js'

/**
 * Ends the session of this request, on either plane, instead of only forgetting it.
 *
 * Clearing the browser's cookies alone is not a logout: anyone holding a copy of the refresh
 * cookie keeps renewing afterwards, because nothing on the server has changed. The row is
 * revoked first, and the cookies go after: the user's belief and the server's state describe
 * the same thing.
 *
 * The route is public, so only a token this server signed names a session, and only a session
 * really closed is an access worth a row: otherwise anybody could fill the table. `handleOf` is
 * asked only when there is a session to close: a build without a data layer has no handle to give.
 */
export async function logoutSession(req: FastifyRequest, reply: FastifyReply, plane: Plane, handleOf: () => DataHandle) {
  const sessions = req.server.sessionManager
  const claims = sessionClaimsOf(req, plane)
  if (claims?.sid && sessionRegistryEnabled(sessions)) {
    const handle = handleOf()
    if (await sessions.revokeSession(handle, claims.sid, 'logout')) {
      await recordAccess(req, handle, { event: 'logout', outcome: 'success', scope: plane, subjectId: claims.sub ?? null, sid: claims.sid })
    }
  }
  clearSessionCookies(reply, plane)
  return { ok: true }
}
