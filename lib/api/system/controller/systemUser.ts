import { FastifyReply, FastifyRequest } from 'fastify'
import type { ControlHandle, SystemUserManagement } from '../../../../types/global.js'
import { httpError } from '../../../util/httpError.js'
import { EMAIL_ALREADY_REGISTERED, LAST_ROLE_HOLDER } from '../../../config/constants.js'
import { pickFields } from '../../../util/common.js'
import { conflictOf } from '../../../util/conflicts.js'
import { normalizeEmail } from '../../../util/email.js'
import { isEmail, passwordRefusal } from '../../../util/regexp.js'
import { isSystemRoleCode } from '../../../loader/roles.js'
import { includesRole } from '../../../util/authz.js'
import { present } from './systemAuth.js'
import { controlPolicy } from '../../../util/mfaPolicy.js'
import { recordControlAccess } from '../../../util/accessLog.js'
import { fieldNames, governed, type GovernanceEvent } from '../../../util/governance.js'
import { signOutAccount } from '../../../util/session.js'

//
// Platform identities, managed from the control scope.
//
// Every call takes `req.control`, and the compiler enforces it: `SystemUserManagement` only
// accepts a ControlHandle, so there is no spelling of these operations that reaches a
// customer's container.
//
const manager = (req: FastifyRequest): SystemUserManagement => req.server['systemUserManager']
const control = (req: FastifyRequest): ControlHandle => req.control as ControlHandle

function unavailable(req: FastifyRequest, reply: FastifyReply): boolean {
  if (manager(req)?.isImplemented?.() && req.control) return false
  reply.status(503).send(httpError(503, 'Platform identities are not available in this build', 'SYSTEM_USERS_NOT_AVAILABLE'))
  return true
}

/**
 * A platform identity carries control roles and nothing else.
 *
 * The check is here as well as at boot because this is the runtime door: the router refuses
 * a ROUTE that mixes the scopes, and this refuses a ROW that would. Granting `admin` to a
 * system user would create an identity whose role code means one thing in the catalogue it
 * is stored in and another in the one it is read from.
 */
function invalidRoles(roles: unknown): string[] {
  if (!Array.isArray(roles)) return []
  return roles.filter((r) => !isSystemRoleCode(r) || !(global.systemRoles || {})[String(r)]).map(String)
}

const SUPERUSER = 'system:admin'

/**
 * The apex of the control plane, as `admin` is a tenant's: only a superuser grants `system:admin`,
 * and only a superuser changes, removes, blocks, unblocks or resets one. Whoever else holds
 * `system-users` manages the other operators, and could otherwise make itself sovereign through an
 * account of its own. A token never carries `system:admin`, so it is never the superuser here.
 */
const isSuperuser = (req: FastifyRequest) => includesRole(req.roles?.() ?? [], SUPERUSER)

const apexRefused = (reply: FastifyReply, message: string) => reply.status(403).send(httpError(403, message, 'SUPERUSER_ONLY'))

/** Whether the target is a superuser and the caller is not. */
const isAboveOperator = (req: FastifyRequest, target: { roles?: unknown }) => !isSuperuser(req) && includesRole(target.roles, SUPERUSER)

const emailRegistered = (reply: FastifyReply) =>
  // The platform's own user list is not public, and this route is behind a capability, so
  // an explicit conflict is safe here in a way it would not be on a public registration.
  reply.status(409).send(httpError(409, 'A platform administrator with that email already exists', EMAIL_ALREADY_REGISTERED))

const errorCode = (err: unknown) => (err as { code?: unknown } | null)?.code

// The fields a creation and an update may write, whatever the body schema lets through: a project may
// replace the schema, and the manager writes every key it is given. A block, a password and a second
// factor have routes of their own.
const CREATABLE = ['email', 'password', 'roles'] as const
const UPDATABLE = ['email', 'roles'] as const

/**
 * Runs a write on the platform identity `id` with its governance row, and answers for the rules the
 * data layer enforces inside it: the plane always keeps a superuser who can sign in, since only a
 * superuser could bring one back, an address belongs to one identity, and a change made on a row
 * somebody else changed meanwhile is refused when it names a `version`. Every write on `change`
 * goes through the handle it receives. `last` is what the refusal says of the last superuser.
 */
async function changingAccount<T>(
  req: FastifyRequest,
  reply: FastifyReply,
  id: string,
  last: string,
  change: (tx: ControlHandle) => Promise<T>,
  event: (result: T) => GovernanceEvent | null
): Promise<{ done: T } | null> {
  try {
    return { done: await governed(req, (tx: ControlHandle) => manager(req).keepingLastHolder(tx, id, SUPERUSER, change), event) }
  } catch (err) {
    if (errorCode(err) === LAST_ROLE_HOLDER) reply.status(409).send(httpError(409, last, 'LAST_SUPERUSER'))
    else if (errorCode(err) === EMAIL_ALREADY_REGISTERED) emailRegistered(reply)
    else {
      const conflict = conflictOf(err)
      if (!conflict) throw err
      reply.status(409).send(conflict)
    }
    return null
  }
}

/**
 * The way back for an operator who lost the device.
 *
 * It belongs to whoever holds `system-users`, never to the person concerned: on a plane where
 * `MANDATORY` is the setting to recommend, a second factor its owner can remove alone is a second
 * factor the policy cannot hold. The same reason the tenant scope gives this to an admin only.
 */
export async function resetMfa(req: FastifyRequest, reply: FastifyReply) {
  if (unavailable(req, reply)) return

  const { id } = req.parameters()
  if (!id) return reply.status(400).send(httpError(400, 'Missing user id'))

  const target = await manager(req).retrieveSystemUserById(control(req), String(id))
  if (!target) return reply.status(404).send()
  if (isAboveOperator(req, target)) return apexRefused(reply, "Only a superuser resets a superuser's second factor")

  await governed(
    req,
    (tx) => manager(req).disableMfa(tx, target.id),
    () => ({ action: 'system_user.mfa_reset', targetId: target.id })
  )
  await recordControlAccess(req, { event: 'mfa.disabled', outcome: 'success', subjectId: target.externalId ?? null, methods: ['totp'] })
  if (log.i) log.info(`System MFA reset for system user ${target.id}, policy ${controlPolicy()}`)
  return { ok: true }
}

export async function find(req: FastifyRequest, reply: FastifyReply) {
  if (unavailable(req, reply)) return
  const { headers, records } = await manager(req).findQuery(control(req), req.data())
  return reply.type('application/json').headers(headers as never).send(records.map(present))
}

export async function count(req: FastifyRequest, reply: FastifyReply) {
  if (unavailable(req, reply)) return
  return reply.send(await manager(req).countQuery(control(req), req.data()))
}

export async function findOne(req: FastifyRequest, reply: FastifyReply) {
  if (unavailable(req, reply)) return
  const { id } = req.parameters()
  const user = await manager(req).retrieveSystemUserById(control(req), id)
  if (!user) return reply.status(404).send()
  return reply.send(present(user))
}

export async function create(req: FastifyRequest, reply: FastifyReply) {
  if (unavailable(req, reply)) return

  const data = pickFields(req.bodyData(), CREATABLE)
  if (!isEmail(data.email)) return reply.status(400).send(httpError(400, 'Email not valid'))
  // Required here, unlike a tenant user's: the plane has no reset for its holder to set a first one.
  const refused = passwordRefusal(data.password)
  if (refused) return reply.status(400).send(httpError(400, refused))

  const unknown = invalidRoles(data.roles)
  if (unknown.length) {
    return reply.status(400).send(httpError(400, `Not control roles: ${unknown.join(', ')}`, 'ROLE_NOT_IN_SCOPE'))
  }
  if (!isSuperuser(req) && includesRole(data.roles, SUPERUSER)) return apexRefused(reply, 'Only a superuser grants system:admin')

  try {
    const created = await governed(
      req,
      (tx) => manager(req).createSystemUser(tx, { ...data, email: data.email, password: data.password }),
      (row) => ({ action: 'system_user.created', targetId: row.id, detail: { roles: row.roles ?? [] } })
    )
    return reply.code(201).send(present(created))
  } catch (err) {
    if (errorCode(err) === EMAIL_ALREADY_REGISTERED) return emailRegistered(reply)
    throw err
  }
}

export async function update(req: FastifyRequest, reply: FastifyReply) {
  if (unavailable(req, reply)) return

  const { id } = req.parameters()
  const body = req.bodyData()
  const data = pickFields(body, UPDATABLE)

  const unknown = invalidRoles(data.roles)
  if (unknown.length) {
    return reply.status(400).send(httpError(400, `Not control roles: ${unknown.join(', ')}`, 'ROLE_NOT_IN_SCOPE'))
  }
  if (!isSuperuser(req) && includesRole(data.roles, SUPERUSER)) return apexRefused(reply, 'Only a superuser grants system:admin')

  const target = await manager(req).retrieveSystemUserById(control(req), id)
  if (!target) return reply.status(404).send()
  if (isAboveOperator(req, target)) return apexRefused(reply, 'Only a superuser changes a superuser')
  if (data.email !== undefined && normalizeEmail(data.email) !== normalizeEmail(target.email) && !isEmail(data.email)) {
    return reply.status(400).send(httpError(400, 'Email not valid'))
  }

  // The roles are kept as they became: a grant is the change an auditor looks for first.
  const updated = await changingAccount(
    req,
    reply,
    target.id,
    'The last superuser cannot give system:admin away',
    // `version` is the condition of the write and never a value of it.
    (tx) => manager(req).updateSystemUserById(tx, target.id, { ...data, ...pickFields(body, ['version']) }),
    (row) =>
      row && {
        action: 'system_user.updated',
        targetId: row.id,
        detail: { requested: fieldNames(data), ...(Array.isArray(data.roles) ? { roles: row.roles } : {}) }
      }
  )
  if (!updated) return reply
  return updated.done ? reply.send(present(updated.done)) : reply.status(404).send()
}

export async function remove(req: FastifyRequest, reply: FastifyReply) {
  if (unavailable(req, reply)) return

  const { id } = req.parameters()
  // The last door out is not one to close by accident: an instance with no administrator
  // can still be recovered, one that deleted the account it is signed in with cannot.
  if (req.systemUser?.id === id) {
    return reply.status(409).send(httpError(409, 'A platform administrator cannot delete itself', 'SELF_DELETE'))
  }
  const target = await manager(req).retrieveSystemUserById(control(req), id)
  if (!target) return reply.status(404).send()
  if (isAboveOperator(req, target)) return apexRefused(reply, 'Only a superuser removes a superuser')

  const removed = await changingAccount(
    req,
    reply,
    target.id,
    'The last superuser cannot be removed',
    (tx) => manager(req).deleteSystemUser(tx, target.id),
    (changed) => (changed ? { action: 'system_user.deleted', targetId: target.id } : null)
  )
  if (!removed) return reply
  return removed.done ? reply.send({ ok: true }) : reply.status(404).send()
}

export async function block(req: FastifyRequest, reply: FastifyReply) {
  if (unavailable(req, reply)) return

  const { id } = req.parameters()
  const { reason } = req.bodyData()
  if (req.systemUser?.id === id) {
    return reply.status(409).send(httpError(409, 'A platform administrator cannot block itself', 'SELF_BLOCK'))
  }
  // The manager answers true whether or not the row exists: this read is what tells a wrong id.
  const target = await manager(req).retrieveSystemUserById(control(req), id)
  if (!target) return reply.status(404).send()
  if (isAboveOperator(req, target)) return apexRefused(reply, 'Only a superuser blocks a superuser')

  const blocked = await changingAccount(
    req,
    reply,
    target.id,
    'The last superuser cannot be blocked',
    async (tx) => {
      await manager(req).blockSystemUserById(tx, target.id, String(reason ?? ''))
      // An unblock brings the operator back, not the sessions and tokens of before.
      await signOutAccount(req, 'control', tx, target, 'blocked')
    },
    () => ({ action: 'system_user.blocked', targetId: target.id, detail: reason ? { reason: String(reason) } : null })
  )
  if (!blocked) return reply
  return reply.send(present(await manager(req).retrieveSystemUserById(control(req), target.id)))
}

export async function unblock(req: FastifyRequest, reply: FastifyReply) {
  if (unavailable(req, reply)) return

  const { id } = req.parameters()
  const target = await manager(req).retrieveSystemUserById(control(req), id)
  if (!target) return reply.status(404).send()
  if (isAboveOperator(req, target)) return apexRefused(reply, 'Only a superuser unblocks a superuser')

  await governed(
    req,
    (tx) => manager(req).unblockSystemUserById(tx, target.id),
    () => ({ action: 'system_user.unblocked', targetId: target.id })
  )
  return reply.send(present(await manager(req).retrieveSystemUserById(control(req), target.id)))
}
