import { FastifyReply, FastifyRequest } from 'fastify'
import type { AuthenticatedUser, DataHandle } from '../../../../types/global.js'
import { LAST_ROLE_HOLDER } from '../../../config/constants.js'
import { tenantPolicy } from '../../../util/mfaPolicy.js'
import { accountActRefusal, adminGrantRefusal, includesRole, type AccountAct } from '../../../util/authz.js'
import { pickFields } from '../../../util/common.js'
import { conflictOf } from '../../../util/conflicts.js'
import { normalizeEmail } from '../../../util/email.js'
import { isEmail, passwordRefusal } from '../../../util/regexp.js'
import { dataContext } from '../../../util/tenancy.js'
import { recordTenantAccess } from '../../../util/accessLog.js'
import { httpError } from '../../../util/httpError.js'
import { createUserWith, projectFields } from '../../../util/userCreation.js'
import { endSessions, signOutAccount } from '../../../util/session.js'
import { userBodySchema } from '../../../schemas/user.js'

// What a request may write on an account, whatever the body schema lets through: a project may
// replace the schema, and the manager writes every key it is given. A block, an approval, a password
// and a second factor have routes of their own, with the guards and the ends of session they need.
const CREATABLE = ['username', 'email', 'password', 'confirmed', 'roles', 'attributes'] as const
const UPDATABLE = ['username', 'email', 'confirmed', 'roles', 'attributes'] as const
// Names are not in the list: the `user` table has no such columns (they are the project's own table,
// see docs/SCHEMA_V5.md §6), so accepting them would answer 200 and store nothing.
const SELF_EDITABLE = ['username'] as const

const badRequest = (reply: FastifyReply, message: string) =>
  reply.status(400).send({ statusCode: 400, error: 'Bad Request', message })

const userNotFound = (reply: FastifyReply) => reply.status(404).send(httpError(404, 'User not found', 'NOT_FOUND'))

/**
 * Runs a write that may collide with another account or with another change of the same one, and
 * answers 409 for it. The routes that use it are behind the `users` capability, whose holder can
 * list the accounts, or act on the caller's own: the conflict tells a visitor nothing.
 */
async function orConflict<T>(reply: FastifyReply, write: () => Promise<T>): Promise<T | FastifyReply> {
  try {
    return await write()
  } catch (err) {
    const conflict = conflictOf(err)
    if (!conflict) throw err
    return reply.status(409).send(conflict)
  }
}

/**
 * Runs a write on the account `id` and answers for the rules the data layer enforces inside it: a
 * container never drops to zero admins who can sign in, which would lock it out, and the conflicts
 * of `orConflict`. Every write on `change` goes through the handle it receives.
 */
async function changingAccount<T>(
  req: FastifyRequest,
  reply: FastifyReply,
  id: string,
  act: AccountAct,
  change: (tx: DataHandle) => Promise<T>
): Promise<T | FastifyReply> {
  try {
    return await orConflict(reply, () => req.server['userManager'].keepingLastHolder(dataContext(req), id, roles.admin.code, change))
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code !== LAST_ROLE_HOLDER) throw err
    return reply.status(409).send(httpError(409, `Cannot ${act} the last admin`, 'LAST_ADMIN'))
  }
}

export async function getRoles(_req: FastifyRequest, reply: FastifyReply) {
  const allRoles = Object.keys(roles).map((key) => roles[key])
  return reply.send(allRoles)
}

export async function count(req: FastifyRequest, _reply: FastifyReply) {
  return req.server['userManager'].countQuery(dataContext(req), req.data())
}

export async function find(req: FastifyRequest, reply: FastifyReply) {
  const { headers, records } = await req.server['userManager'].findQuery(dataContext(req), req.data())
  // As in the token controller: the closed `VHeaders` shape becomes a header record here, at the
  // boundary, rather than being typed loosely where it is produced.
  return reply.type('application/json').headers({ ...headers }).send(records)
}

export async function findOne(req: FastifyRequest, reply: FastifyReply) {
  const { id } = req.parameters()
  const user = id ? await req.server['userManager'].retrieveUserById(dataContext(req), id) : null
  return user || userNotFound(reply)
}

export async function create(req: FastifyRequest, reply: FastifyReply) {
  const body = req.bodyData()
  const data = pickFields(body, CREATABLE)

  const refusedGrant = adminGrantRefusal(req, data.roles)
  if (refusedGrant) return reply.status(403).send(refusedGrant)
  // Checked here and not in the schema, which a project may replace.
  if (!isEmail(data.email)) return badRequest(reply, 'Email not valid')
  // Without a password the account gets a secret nobody knows, and its holder sets one by the reset.
  const refused = data.password === undefined ? null : passwordRefusal(data.password)
  if (refused) return badRequest(reply, refused)

  return await orConflict(reply, async () => {
    // The handle of the request, so the row lands in the container the tenant resolved to.
    const user = await createUserWith(
      req.server.onUserCreated,
      req.server['userManager'],
      dataContext(req),
      { ...data, email: data.email },
      'admin',
      req.server.onUserCreated ? projectFields(req.server, 'userBodySchema', userBodySchema.properties, body) : {}
    )
    if (!user) return badRequest(reply, 'User not creatable')

    // Opt-in (allow_admin_create_confirmed_users): admin-created users are activated
    // immediately (confirmed, no pending confirmation token) so they can log in right
    // away. An explicit confirmed:false in the payload keeps the standard flow.
    // Self-registration (POST /auth/register) is unaffected: createUser always starts
    // users unconfirmed.
    if (config.options?.allow_admin_create_confirmed_users === true && data.confirmed !== false) {
      await req.server['userManager'].userConfirmation(dataContext(req), user)
      return await req.server['userManager'].retrieveUserById(dataContext(req), user.id)
    }

    return user
  })
}

export async function update(req: FastifyRequest, reply: FastifyReply) {
  const { id } = req.parameters()
  if (!id) {
    return reply.status(400).send('Missing required id parameter')
  }

  const body = req.bodyData()
  const data = pickFields(body, UPDATABLE)

  const target = await req.server['userManager'].retrieveUserById(dataContext(req), id)
  if (!target) return userNotFound(reply)

  // One request may be several acts, and each has its own rule.
  const acts: AccountAct[] = ['modify']
  if (data.roles !== undefined && !includesRole(data.roles, roles.admin.code)) acts.push('demote')
  const changingEmail = data.email !== undefined && normalizeEmail(data.email) !== normalizeEmail(target.email)
  if (changingEmail) acts.push('change the email of')
  if (data.confirmed === false) acts.push('unconfirm')
  for (const act of acts) {
    const refused = accountActRefusal(req, target, act)
    if (refused) return reply.status(403).send(refused)
  }
  // Naming the admin role of an account that holds it grants nothing: a form sends every role back.
  const refusedGrant = includesRole(target.roles, roles.admin.code) ? null : adminGrantRefusal(req, data.roles)
  if (refusedGrant) return reply.status(403).send(refusedGrant)
  if (changingEmail && !isEmail(data.email)) return badRequest(reply, 'Email not valid')

  return await changingAccount(req, reply, id, acts.includes('demote') ? 'demote' : 'unconfirm', (tx) =>
    // `version` is the condition of the write and never a value of it.
    req.server['userManager'].updateUserById(tx, id, { ...data, ...pickFields(body, ['version']) })
  )
}

export async function remove(req: FastifyRequest, reply: FastifyReply) {
  const { id } = req.parameters()
  if (!id) {
    return userNotFound(reply)
  }

  const target = await req.server['userManager'].retrieveUserById(dataContext(req), id)
  if (!target) return userNotFound(reply)
  const refused = accountActRefusal(req, target, 'delete')
  if (refused) return reply.status(403).send(refused)

  return await changingAccount(req, reply, id, 'delete', (tx) => req.server['userManager'].deleteUser(tx, id))
}

export async function getCurrentUser(req: FastifyRequest, reply: FastifyReply) {
  const user: AuthenticatedUser | undefined = req.user
  // The policy this tenant actually enforces, not the deployment's: a console decides
  // from here whether to offer the switch, and offering one the server refuses is a lie.
  const mfaPolicy = tenantPolicy(req.tenantInfo)

  return reply.send(
    user
      ? {
          ...user,
          roles: req.roles(),
          securityPolicy: {
            mfaPolicy
          }
        }
      : {}
  )
}

export async function updateCurrentUser(req: FastifyRequest, reply: FastifyReply) {
  const user: AuthenticatedUser | undefined = req.user
  const id = user?.id
  if (!id) {
    return reply.status(403).send('Cannot update current user')
  }

  const data = pickFields(req.bodyData(), SELF_EDITABLE)
  return await orConflict(reply, () => req.server['userManager'].updateUserById(dataContext(req), id, data))
}

export async function isAdmin(req: FastifyRequest, reply: FastifyReply) {
  const user: AuthenticatedUser | undefined = req.user
  return reply.send({ isAdmin: user?.id && req.hasRole(roles.admin) })
}

export async function block(req: FastifyRequest, reply: FastifyReply) {
  if (!req.server['userManager'].isImplemented()) {
    throw new Error('Not implemented')
  }

  const { id: userId } = req.parameters()
  const { reason } = req.bodyData()

  const target = await req.server['userManager'].retrieveUserById(dataContext(req), userId)
  if (!target) return userNotFound(reply)
  const refused = accountActRefusal(req, target, 'block')
  if (refused) return reply.status(403).send(refused)

  return await changingAccount(req, reply, userId, 'block', async (tx) => {
    const blocked = await req.server['userManager'].blockUserById(tx, userId, reason)
    // The request hook refuses a blocked user; this is what keeps every session and token of before
    // the block refused after an unblock.
    if (blocked) await signOutAccount(req, 'tenant', tx, target, 'blocked')
    return { ok: blocked }
  })
}

/**
 * Ends the wait of an account created under `approval`. Refused on an account that is not
 * waiting: approving twice, or approving an account that never waited, is not an approval and must
 * not write one in the access log.
 */
export async function approve(req: FastifyRequest, reply: FastifyReply) {
  if (!req.server['userManager'].isImplemented()) {
    throw new Error('Not implemented')
  }

  const { id: userId } = req.parameters()
  const target = await req.server['userManager'].retrieveUserById(dataContext(req), userId)
  if (!target) return userNotFound(reply)
  const refused = accountActRefusal(req, target, 'approve')
  if (refused) return reply.status(403).send(refused)

  if (!(await req.server['userManager'].approveUserById(dataContext(req), target.id))) {
    return reply.status(409).send(httpError(409, 'The account is not waiting for approval', 'USER_NOT_PENDING'))
  }
  await recordTenantAccess(req, { event: 'account.approved', outcome: 'success', subjectId: String(target.externalId) })
  return { ok: true }
}

export async function unblock(req: FastifyRequest, reply: FastifyReply) {
  if (!req.server['userManager'].isImplemented()) {
    throw new Error('Not implemented')
  }

  const { id: userId } = req.parameters()

  const target = await req.server['userManager'].retrieveUserById(dataContext(req), userId)
  if (!target) return userNotFound(reply)
  const refused = accountActRefusal(req, target, 'unblock')
  if (refused) return reply.status(403).send(refused)

  return { ok: await req.server['userManager'].unblockUserById(dataContext(req), userId) }
}

export async function resetMfaByAdmin(req: FastifyRequest, reply: FastifyReply) {
  const { id } = req.parameters()

  if (!req.hasRole(roles.admin)) {
    return reply.status(403).send({ statusCode: 403, error: 'Forbidden', message: 'Only admins can reset MFA' })
  }

  if (!id) {
    return reply.status(400).send({ statusCode: 400, error: 'Bad Request', message: 'Missing user id' })
  }

  const target = await req.server['userManager'].retrieveUserById(dataContext(req), id)
  if (!target) return userNotFound(reply)
  const refused = accountActRefusal(req, target, 'reset the MFA of')
  if (refused) return reply.status(403).send(refused)

  try {
    await req.server['userManager'].disableMfa(dataContext(req), id)
    // The subject is the user whose factor went, not the admin who removed it: the row answers
    // "when did this account lose its second factor".
    await recordTenantAccess(req, { event: 'mfa.disabled', outcome: 'success', subjectId: target.externalId ?? null, methods: ['totp'] })
    return { ok: true }
  } catch (error) {
    req.log.error(error)
    return reply.status(500).send({ statusCode: 500, error: 'Internal Server Error', message: 'Failed to reset MFA' })
  }
}

export async function resetPasswordByAdmin(req: FastifyRequest, reply: FastifyReply) {
  // Check if feature is enabled via config
  if (config.options?.allow_admin_change_password_users !== true) {
    return reply.status(404).send()
  }

  if (!req.hasRole(roles.admin)) {
    return reply.status(403).send({ statusCode: 403, error: 'Forbidden', message: 'Only admins can reset user passwords' })
  }

  const { id } = req.parameters()
  if (!id) {
    return reply.status(400).send({ statusCode: 400, error: 'Bad Request', message: 'Missing user id' })
  }

  const { password } = req.bodyData()
  if (!password) {
    return reply.status(400).send({ statusCode: 400, error: 'Bad Request', message: 'Missing password in request body' })
  }

  try {
    const user = await req.server['userManager'].retrieveUserById(dataContext(req), id)
    if (!user) return userNotFound(reply)

    const refused = accountActRefusal(req, user, 'reset the password of')
    if (refused) return reply.status(403).send(refused)
    const invalid = passwordRefusal(password)
    if (invalid) return badRequest(reply, invalid)

    const ended = await endSessions(req, user, 'password reset by an administrator', {
      change: (tx) => req.server['userManager'].resetPassword(tx, user, password)
    })
    if (!ended) return userNotFound(reply)
    return { ok: true }
  } catch (error) {
    req.log.error(error)
    return reply.status(500).send({ statusCode: 500, error: 'Internal Server Error', message: 'Failed to reset password' })
  }
}
