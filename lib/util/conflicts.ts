import { EMAIL_ALREADY_REGISTERED, USERNAME_ALREADY_REGISTERED, VERSION_CONFLICT } from '../config/constants.js'
import { httpError, type HttpErrorBody } from './httpError.js'

//
// The conflicts the data layer reports by a code, as the 409 a route answers with. The routes that
// use it are behind a capability or act on the caller's own account: a public one says nothing of
// who holds an address or a username.
//
const MESSAGES: Record<string, string> = {
  [EMAIL_ALREADY_REGISTERED]: 'Email already registered',
  [USERNAME_ALREADY_REGISTERED]: 'Username already registered',
  [VERSION_CONFLICT]: 'Somebody changed it since it was read: read it again, then change it'
}

/** The 409 of an error that is a conflict, or null for any other error, which the caller rethrows. */
export function conflictOf(err: unknown): HttpErrorBody | null {
  const code = String((err as { code?: unknown } | null)?.code ?? '')
  return Object.hasOwn(MESSAGES, code) ? httpError(409, MESSAGES[code], code) : null
}
