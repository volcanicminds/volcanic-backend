/* eslint-disable @typescript-eslint/no-explicit-any */
//
// Login and register do not answer the question "does this address have an account here?".
//
// Distinct messages for a wrong password, an unknown user, an unconfirmed address and a blocked
// account at login, and for a taken address at registration, would be a directory: fed a list of
// addresses they say which ones exist, and for the ones that do, whether the account is merely
// unconfirmed or has been shut off. The tests below assert that the four login refusals are ONE
// response, and that a registration on a taken address is indistinguishable from one on a free
// address.
//
import { expect } from 'expect'
import {
  changePassword,
  confirmEmail,
  refreshToken,
  register,
  resetPassword,
  unregister
} from '../../lib/api/auth/controller/auth.js'
import { EMAIL_ALREADY_REGISTERED, LAST_ROLE_HOLDER } from '../../lib/config/constants.js'
import { buildAuthenticatorRegistry } from '../../lib/auth/registry.js'
import { tenantStart, passwordLogin, useFrameworkFlows } from './fixtures/flowLogin.js'

;(global as any).log = {}
;(global as any).config = { options: {} }
;(global as any).roles = { public: { code: 'public' }, admin: { code: 'admin' } }

const GOOD = 'Str0ng-passw0rd!'

function fakeReply() {
  const sent: any = { code: 200, body: null }
  const reply: any = {
    status(code: number) {
      sent.code = code
      return reply
    },
    send(body: any) {
      sent.body = body
      return reply
    },
    sent
  }
  return reply
}

function fakeRequest(data: any, userManager: any) {
  return {
    data: () => data,
    // The flow handlers read the body itself, never the merged `data()`: a method must not be
    // handed a password from the query string.
    body: data,
    headers: {},
    control: { kind: 'control' },
    routeOptions: { config: { tenantContext: false } },
    server: { userManager, authRegistry: buildAuthenticatorRegistry() }
  } as any
}

/** A user manager whose only job is to fail login in the way each test asks for. */
function loginManager(over: any = {}) {
  return {
    isImplemented: () => true,
    isValidUser: (u: any) => !!u,
    isPasswordToBeChanged: () => false,
    retrieveUserByPassword: async () => null,
    retrieveUserByEmail: async () => null,
    ...over
  }
}

async function attemptLogin(manager: any) {
  const reply = fakeReply()
  await tenantStart(fakeRequest(passwordLogin('someone@acme.test', GOOD), manager), reply)
  return reply.sent
}

// Through the password identifier of the login flow, which is the only login.
describe('auth · one refusal for every login failure (D-17)', () => {
  let restore: () => void
  before(() => (restore = useFrameworkFlows()))
  after(() => restore())

  const confirmed = { id: 'u1', externalId: 'x1', email: 'someone@acme.test', confirmed: true, blocked: false }

  it('answers the same for an address that has no account', async () => {
    const sent = await attemptLogin(loginManager())
    expect(sent.code).toBe(401)
    expect(sent.body).toEqual({ statusCode: 401, error: 'Unauthorized', code: 'AUTH_INVALID_CREDENTIALS', message: 'Invalid credentials' })
  })

  it('answers the same for a wrong password on an address that does have one', async () => {
    const sent = await attemptLogin(loginManager({ retrieveUserByEmail: async () => confirmed }))
    expect(sent.code).toBe(401)
    expect(sent.body.code).toBe('AUTH_INVALID_CREDENTIALS')
  })

  it('answers the same for an unconfirmed account', async () => {
    const sent = await attemptLogin(
      loginManager({ retrieveUserByPassword: async () => ({ ...confirmed, confirmed: false }) })
    )
    expect(sent.code).toBe(401)
    expect(sent.body.code).toBe('AUTH_INVALID_CREDENTIALS')
  })

  it('answers the same for a blocked account', async () => {
    const sent = await attemptLogin(
      loginManager({ retrieveUserByPassword: async () => ({ ...confirmed, blocked: true }) })
    )
    expect(sent.code).toBe(401)
    expect(sent.body.code).toBe('AUTH_INVALID_CREDENTIALS')
  })

  it('gives a blocked account the uniform refusal even when its password also aged out', async () => {
    // The block is checked before the expiry: otherwise a blocked account whose password had aged
    // out would receive PASSWORD_TO_BE_CHANGED, a distinct code handed to someone the deployment
    // shut out.
    const sent = await attemptLogin(
      loginManager({
        retrieveUserByPassword: async () => ({ ...confirmed, blocked: true }),
        isPasswordToBeChanged: () => true
      })
    )
    expect(sent.body.code).toBe('AUTH_INVALID_CREDENTIALS')
  })

  it('keeps the expired password distinct, because it is reached only after the password verified', async () => {
    const sent = await attemptLogin(
      loginManager({ retrieveUserByPassword: async () => confirmed, isPasswordToBeChanged: () => true })
    )
    expect(sent.code).toBe(403)
    expect(sent.body.code).toBe('PASSWORD_TO_BE_CHANGED')
  })
})

describe('auth · a taken address registers like a free one (D-17, decision A5)', () => {
  const body = { username: 'someone', email: 'Someone@Acme.test', password1: GOOD, password2: GOOD }

  // Registration is closed by default; these cases are about an open one.
  before(() => ((global as any).config.options.accountCreation = { allowed: ['open'], default: 'open' }))
  after(() => delete (global as any).config.options.accountCreation)

  function registerManager(over: any = {}) {
    return {
      isImplemented: () => true,
      createUser: async (_ctx: any, data: any) => ({
        id: 'real-id',
        externalId: 'real-ext',
        username: data.username,
        email: data.email,
        roles: data.roles
      }),
      ...over
    }
  }

  it('returns a body of the same shape, with no account created', async () => {
    const taken = registerManager({
      createUser: async () => {
        throw Object.assign(new Error('Email already registered'), { code: EMAIL_ALREADY_REGISTERED })
      }
    })
    const reply = fakeReply()
    const decoy: any = await register(fakeRequest({ ...body }, taken), reply)

    // No status was ever set, so the route answers 200 exactly as a real registration does.
    expect(reply.sent.code).toBe(200)
    expect(Object.keys(decoy).sort()).toEqual(['email', 'externalId', 'id', 'roles', 'username'])
    expect(decoy.email).toBe('someone@acme.test')
    expect(decoy.roles).toEqual(['public'])
  })

  it('mints decoy identifiers in the shape the database mints, so the version nibble says nothing', async () => {
    const taken = registerManager({
      createUser: async () => {
        throw Object.assign(new Error('Email already registered'), { code: EMAIL_ALREADY_REGISTERED })
      }
    })
    const decoy: any = await register(fakeRequest({ ...body }, taken), fakeReply())
    const uuidV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    expect(decoy.id).toMatch(uuidV7)
    expect(decoy.externalId).toMatch(uuidV7)
    expect(decoy.id).not.toBe(decoy.externalId)
  })

  it('does not look the address up before inserting: the pre-check is the timing oracle', async () => {
    let lookups = 0
    const manager = registerManager({ retrieveUserByEmail: async () => (lookups++, null) })
    await register(fakeRequest({ ...body }, manager), fakeReply())
    expect(lookups).toBe(0)
  })

  it('hands the confirmation token to the consumer, and never to the caller', async () => {
    const manager = registerManager({
      createUser: async (_ctx: any, data: any) => ({ id: 'real-id', email: data.email, confirmationToken: 'c0ffee' })
    })
    const req = fakeRequest({ ...body }, manager)
    await register(req, fakeReply())
    expect(req.confirmationToken).toBe('c0ffee')

    const taken = registerManager({
      createUser: async () => {
        throw Object.assign(new Error('Email already registered'), { code: EMAIL_ALREADY_REGISTERED })
      }
    })
    const decoyReq = fakeRequest({ ...body }, taken)
    await register(decoyReq, fakeReply())
    expect(decoyReq.confirmationToken).toBeUndefined()
  })

  it('lets any other failure through instead of dressing it as a duplicate', async () => {
    const broken = registerManager({
      createUser: async () => {
        throw new Error('connection terminated')
      }
    })
    await expect(register(fakeRequest({ ...body }, broken), fakeReply())).rejects.toThrow('connection terminated')
  })
})

describe('auth · a blocked account answers like a wrong secret outside the login (S7)', () => {
  const blocked = { id: 'u1', email: 'someone@acme.test', password: 'hash', blocked: true }
  const secretRoutes: Array<[string, (req: any, reply: any) => Promise<unknown>, any]> = [
    [
      'change-password',
      changePassword,
      { email: blocked.email, oldPassword: GOOD, newPassword1: GOOD, newPassword2: GOOD }
    ],
    ['confirm-email', confirmEmail, { code: 'c0ffee' }],
    ['reset-password', resetPassword, { code: '9999999999.c0ffee', newPassword1: GOOD, newPassword2: GOOD }]
  ]

  for (const [name, handler, data] of secretRoutes) {
    it(`gives ${name} one answer for a wrong secret and a blocked account`, async () => {
      const answer = async (found: any) => {
        const manager = {
          isImplemented: () => true,
          isValidUser: (u: any) => !!u?.email && !!u?.password,
          retrieveUserByPassword: async () => found,
          retrieveUserByConfirmationToken: async () => found,
          retrieveUserByResetPasswordToken: async () => found
        }
        const req = fakeRequest(data, manager)
        req.user = { email: blocked.email }
        const reply = fakeReply()
        await handler(req, reply)
        return reply.sent
      }
      const wrong = await answer(null)
      expect(wrong.code).toBe(403)
      expect(await answer(blocked)).toEqual(wrong)
    })
  }
})

describe('auth · unregister acts on whoever asks', () => {
  const MEMBER = { id: 'u1', externalId: 'x1', email: 'someone@acme.test', roles: ['public'] }

  async function unregisterAs(user: any, over: any = {}) {
    const calls: any[] = []
    const manager = {
      isImplemented: () => true,
      keepingLastHolder: async (ctx: any, _id: string, _role: string, change: any) => {
        const result = await change(ctx)
        if (!over.last) return result
        calls.length = 0
        throw Object.assign(new Error('last holder'), { code: LAST_ROLE_HOLDER })
      },
      blockUserById: async (_c: any, id: string) => calls.push(['blockUserById', id]),
      resetExternalId: async (_c: any, id: string) => calls.push(['resetExternalId', id])
    }
    // Another account's address and password, which the handler never looks at.
    const req = fakeRequest({ email: 'victim@acme.test', password: GOOD }, manager)
    req.user = user
    req.hasRole = (r: any) => !!user?.roles.includes(r.code)
    const reply = fakeReply()
    const returned = await unregister(req, reply)
    return { code: reply.sent.code, body: reply.sent.body ?? returned, calls }
  }

  it('closes the account of the caller, and no other one named in the body', async () => {
    expect(await unregisterAs(MEMBER)).toEqual({
      code: 200,
      body: { ok: true },
      calls: [
        ['blockUserById', 'u1'],
        ['resetExternalId', 'u1']
      ]
    })
  })

  it('refuses a request with no user behind it', async () => {
    const { code, calls } = await unregisterAs(undefined)
    expect([code, calls]).toEqual([401, []])
  })

  it('refuses the founder and the last admin', async () => {
    const founder = await unregisterAs({ ...MEMBER, roles: ['admin'], isFounder: true })
    expect([founder.code, founder.body.message, founder.calls]).toEqual([403, 'Cannot unregister the sovereign admin', []])

    const last = await unregisterAs({ ...MEMBER, roles: ['admin'] }, { last: true })
    expect([last.code, last.body.message, last.calls]).toEqual([403, 'Cannot unregister the last admin', []])
  })
})

describe('auth · refresh when refresh tokens are turned off (T-9.5)', () => {
  //
  // `JWT_REFRESH=false` is a supported deployment: an instance that only issues access tokens.
  // The route still exists, because routes are loaded from the filesystem and not from the
  // configuration, so it has to answer something sensible instead of throwing on a verifier
  // that was never registered — which is what "answer a clean 404 instead of a 500 later"
  // means in the comment beside it. Nothing had ever asked.
  //
  it('answers 404 NOT_FOUND rather than failing on a verifier that was never registered', async () => {
    const reply = fakeReply()
    const req = fakeRequest({ token: 'a', refreshToken: 'b' }, { isImplemented: () => true })
    // A jwt without the `refreshToken` namespace: exactly what @fastify/jwt leaves behind
    // when JWT_REFRESH is off.
    ;(req as any).server.jwt = {}
    ;(reply as any).server = (req as any).server

    await refreshToken(req, reply)

    expect(reply.sent.code).toBe(404)
    expect(reply.sent.body.code).toBe('NOT_FOUND')
  })
})
