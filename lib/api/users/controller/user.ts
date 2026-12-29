import { FastifyReply, FastifyRequest } from 'fastify'
import type { AuthenticatedUser, DataHandle } from '../../../../types/global.js'
import { EMAIL_ALREADY_REGISTERED, LAST_ROLE_HOLDER } from '../../../config/constants.js'
import { tenantPolicy } from '../../../util/mfaPolicy.js'
import { accountActRefusal, includesRole, type AccountAct } from '../../../util/authz.js'
import { normalizeEmail } from '../../../util/email.js'
import { isEmail, passwordRefusal } from '../../../util/regexp.js'
import { dataContext } from '../../../util/tenancy.js'
import { recordTenantAccess } from '../../../util/accessLog.js'
import { httpError } from '../../../util/httpError.js'
import { createUserWith, projectFields } from '../../../util/userCreation.js'
import { endSessions, signOutAccount } from '../../../util/session.js'
import { userBodySchema } from '../../../schemas/user.js'

const forbidden = (reply: FastifyReply, message: string) =>
  reply.status(403).send({ statusCode: 403, error: 'Forbidden', message })

const badRequest = (reply: FastifyReply, message: string) =>
  reply.status(400).send({ statusCode: 400, error: 'Bad Request', message })

const userNotFound = (reply: FastifyReply) => reply.status(404).send(httpError(404, 'User not found', 'NOT_FOUND'))

const errorCode = (err: unknown) => (err as { code?: unknown } | null)?.code

/**
 * Runs a write on the account `id` and answers for the two rules the data layer enforces inside it:
 * a container never drops to zero admins who can sign in, which would lock it out, and an address
 * belongs to one account. Every write on `change` goes through the handle it receives.
 */
async function changingAccount<T>(
  req: FastifyRequest,
  reply: FastifyReply,
  id: string,
  act: AccountAct,
  change: (tx: DataHandle) => Promise<T>
): Promise<T | FastifyReply> {
  try {
    return await req.server['userManager'].keepingLastHolder(dataContext(req), id, roles.admin.code, change)
  } catch (err) {
    if (errorCode(err) === LAST_ROLE_HOLDER) return forbidden(reply, `Cannot ${act} the last admin`)
    if (errorCode(err) === EMAIL_ALREADY_REGISTERED) return emailRegistered(reply)
    throw err
  }
}

// The route is behind the `users` capability, whose holder can list the accounts: the conflict
// tells it nothing new, as it would tell a visitor of the public registration.
const emailRegistered = (reply: FastifyReply) =>
  reply.status(409).send(httpError(409, 'Email already registered', EMAIL_ALREADY_REGISTERED))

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
  return user || reply.status(404).send()
}

export async function create(req: FastifyRequest, reply: FastifyReply) {
  const { id: _id, ...data } = req.data()

  // Rule A: assigning the admin role requires an admin caller AND allow_multiple_admin.
  // The `users` capability alone can manage users but never mint an admin.
  if (
    includesRole(data.roles, roles.admin.code) &&
    (!req.hasRole(roles.admin) || config.options?.allow_multiple_admin !== true)
  ) {
    return forbidden(reply, 'Cannot assign the admin role')
  }
  // Checked here and not in the schema, which a project may replace.
  if (!isEmail(data.email)) return badRequest(reply, 'Email not valid')
  // Without a password the account gets a secret nobody knows, and its holder sets one by the reset.
  const refused = data.password === undefined ? null : passwordRefusal(data.password)
  if (refused) return badRequest(reply, refused)

  // The handle of the request, so the row lands in the container the tenant resolved to.
  let user
  try {
    user = await createUserWith(
      req.server.onUserCreated,
      req.server['userManager'],
      dataContext(req),
      data,
      'admin',
      req.server.onUserCreated ? projectFields(req.server, 'userBodySchema', userBodySchema.properties, data) : {}
    )
  } catch (err) {
    if (errorCode(err) === EMAIL_ALREADY_REGISTERED) return emailRegistered(reply)
    throw err
  }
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
}

export async function update(req: FastifyRequest, reply: FastifyReply) {
  const { id } = req.parameters()
  if (!id) {
    return reply.status(400).send('Missing required id parameter')
  }

  // A block has routes of its own, which also stop the tokens already signed: its columns are
  // dropped here whatever the body schema lets through, since a project may replace the schema.
  const { id: _id, blocked: _blocked, blockedReason: _reason, blockedAt: _at, ...userData } = req.data()

  const target = await req.server['userManager'].retrieveUserById(dataContext(req), id)
  if (!target) return userNotFound(reply)
  const changingRoles = Object.prototype.hasOwnProperty.call(userData, 'roles')
  const changingEmail = userData.email !== undefined && normalizeEmail(userData.email) !== normalizeEmail(target?.email)

  // One request may be several acts, and each has its own rule.
  const acts: AccountAct[] = ['modify']
  if (changingRoles && !includesRole(userData.roles, roles.admin.code)) acts.push('demote')
  if (changingEmail) acts.push('change the email of')
  if (userData.confirmed === false) acts.push('unconfirm')
  for (const act of acts) {
    const refused = accountActRefusal(req, target, act)
    if (refused) return forbidden(reply, refused)
  }
  // Rule A: assigning the admin role requires an admin caller AND allow_multiple_admin.
  if (
    changingRoles &&
    includesRole(userData.roles, roles.admin.code) &&
    (!req.hasRole(roles.admin) || config.options?.allow_multiple_admin !== true)
  ) {
    return forbidden(reply, 'Cannot assign the admin role')
  }
  if (changingEmail && !isEmail(userData.email)) return badRequest(reply, 'Email not valid')

  return await changingAccount(req, reply, id, acts.includes('demote') ? 'demote' : 'unconfirm', (tx) =>
    req.server['userManager'].updateUserById(tx, id, userData)
  )
}

export async function remove(req: FastifyRequest, reply: FastifyReply) {
  const { id } = req.parameters()
  if (!id) {
    return reply.status(404).send()
  }

  const target = await req.server['userManager'].retrieveUserById(dataContext(req), id)
  if (!target) return userNotFound(reply)
  const refused = accountActRefusal(req, target, 'delete')
  if (refused) return forbidden(reply, refused)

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

// Fields a user is allowed to change on themselves. Everything else (roles,
// blocked, confirmed, password, externalId, mfa*, ...) is off-limits: spreading the
// raw body here would let a normal user mass-assign roles:['admin'] and escalate.
// `firstName`/`lastName` are not in the list: the v5 `user` table has no such columns (names
// are the project's own table, see docs/SCHEMA_V5.md §6), so accepting them would answer 200
// and store nothing.
const SELF_EDITABLE_FIELDS = ['username']

export async function updateCurrentUser(req: FastifyRequest, reply: FastifyReply) {
  const user: AuthenticatedUser | undefined = req.user
  const id = user?.id
  if (!id) {
    return reply.status(403).send('Cannot update current user')
  }

  const incoming = req.data() || {}
  const userData: Record<string, unknown> = {}
  for (const f of SELF_EDITABLE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(incoming, f)) userData[f] = incoming[f]
  }
  return await req.server['userManager'].updateUserById(dataContext(req), id, userData)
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
  const { reason } = req.data()

  const target = await req.server['userManager'].retrieveUserById(dataContext(req), userId)
  if (!target) return userNotFound(reply)
  const refused = accountActRefusal(req, target, 'block')
  if (refused) return forbidden(reply, refused)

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
  if (refused) return forbidden(reply, refused)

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
  if (refused) return forbidden(reply, refused)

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

  const mfaTarget = await req.server['userManager'].retrieveUserById(dataContext(req), id)
  const refused = accountActRefusal(req, mfaTarget, 'reset the MFA of')
  if (refused) return forbidden(reply, refused)

  try {
    await req.server['userManager'].disableMfa(dataContext(req), id)
    // The subject is the user whose factor went, not the admin who removed it: the row answers
    // "when did this account lose its second factor".
    await recordTenantAccess(req, { event: 'mfa.disabled', outcome: 'success', subjectId: mfaTarget?.externalId ?? null, methods: ['totp'] })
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

  const { password } = req.data()
  if (!password) {
    return reply.status(400).send({ statusCode: 400, error: 'Bad Request', message: 'Missing password in request body' })
  }

  try {
    const user = await req.server['userManager'].retrieveUserById(dataContext(req), id)
    if (!user) {
      return reply.status(404).send({ statusCode: 404, error: 'Not Found', message: 'User not found' })
    }

    const refused = accountActRefusal(req, user, 'reset the password of')
    if (refused) return forbidden(reply, refused)
    const invalid = passwordRefusal(password)
    if (invalid) return badRequest(reply, invalid)

    const ended = await endSessions(req, user, 'password reset by an administrator', {
      change: (tx) => req.server['userManager'].resetPassword(tx, user, password)
    })
    if (!ended) return reply.status(404).send({ statusCode: 404, error: 'Not Found', message: 'User not found' })
    return { ok: true }
  } catch (error) {
    req.log.error(error)
    return reply.status(500).send({ statusCode: 500, error: 'Internal Server Error', message: 'Failed to reset password' })
  }
}
