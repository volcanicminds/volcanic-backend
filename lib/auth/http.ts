/* eslint-disable @typescript-eslint/no-explicit-any */
import type { FastifyReply, FastifyRequest } from 'fastify'
import type { AuthInput, AuthManagers, AuthPlane, AuthReturnInput, ControlHandle, DataHandle } from '../../types/global.js'
import { httpError } from '../util/httpError.js'
import { controlPolicy, tenantPolicy } from '../util/mfaPolicy.js'
import { dataContext, isTenancyEnabled } from '../util/tenancy.js'
import { clientGone } from '../util/clientGone.js'
import { issueSession, reissueAccess, sessionClaimsOf } from '../util/credential.js'
import { CONTROL_ROUTING, sessionRegistryEnabled, tenantRouting } from '../util/session.js'
import { stepUpMaxAge } from '../util/stepUp.js'
import { deliverFlow, forgetFlow, presentedFlow } from '../util/flowCredential.js'
import { isKnownDevice, rememberDevice } from '../util/knownDevice.js'
import { retryAfterSeconds } from '../util/passwordPace.js'
import { recordAccess } from '../util/accessLog.js'
import { present } from '../api/system/controller/systemAuth.js'
import * as engine from './engine.js'
import type { FlowOutcome, FlowPlane } from './engine.js'
import { mayLogIn, roleCodes, systemUserMayLogIn, toSubject } from './subjects.js'
import { accountCreationOf } from './accountCreation.js'
import { PROVIDER_KEY, resolveProvider } from './providers.js'
import { OIDC } from './validate.js'

//
// The HTTP side of the flow routes: one controller, parameterised by plane.
//
// What differs between the planes is small and lives in `planeOf`: which container, which users,
// which policy, which claims the access token carries. Reading the credential, answering 202 or
// 200 and clearing the cookie are the same code for both, as the renewal is.
//

const MANAGERS: ReadonlyArray<keyof AuthManagers> = [
  'userManager',
  'systemUserManager',
  'mfaManager',
  'sessionManager',
  'authFlowManager',
  'externalIdentityManager',
  'identityProviderManager',
  'challengeDeliveryManager',
  'accessLogManager',
  'settingManager'
]

function managersOf(req: FastifyRequest): AuthManagers {
  const server = req.server as unknown as Record<string, unknown>
  return Object.fromEntries(MANAGERS.map((name) => [name, server[name]])) as unknown as AuthManagers
}

const userAgentOf = (req: FastifyRequest) => (req.headers['user-agent'] as string | undefined) ?? null

/** The tenant this request resolved, on the tenant plane of a multi-tenant deployment; null otherwise. */
const tenantIdOf = (req: FastifyRequest, plane: AuthPlane): string | null =>
  plane === 'tenant' && isTenancyEnabled() ? (req.tenantInfo?.id ?? null) : null

/** The providers a login may name here, by key: the tenant's own active ones, then the deployment's. */
async function providerKeys(req: FastifyRequest, plane: AuthPlane): Promise<string[]> {
  const declared = Object.keys(global.authFlows[plane]?.providers ?? {})
  const tenantId = tenantIdOf(req, plane)
  const store = req.server.identityProviderManager
  if (!tenantId || !req.control || !store?.isImplemented?.()) return declared.sort()
  const own = await store.list(req.control as ControlHandle, tenantId)
  // A disabled provider of the tenant hides the deployment's of the same key, as `resolveProvider` does.
  const hidden = new Set(own.map((p) => p.key))
  const active = own.filter((p) => p.status === 'active').map((p) => p.key)
  return [...new Set([...active, ...declared.filter((key) => !hidden.has(key))])].filter((key) => PROVIDER_KEY.test(key)).sort()
}

/**
 * The end of a step-up on either plane: the session row is proven again, then a new access
 * token carries the moment. Null when the row refuses, which the engine answers as
 * `STEP_UP_NOT_AVAILABLE`.
 */
async function elevateSession(
  req: FastifyRequest,
  reply: FastifyReply,
  plane: AuthPlane,
  handle: DataHandle,
  claims: Record<string, unknown>,
  sid: string,
  methods: string[]
) {
  const sessions = req.server.sessionManager
  if (!sessionRegistryEnabled(sessions)) return null
  const session = await sessions.markAuthenticated(handle, sid, String(claims.sub), methods)
  if (!session) return null
  const token = await reissueAccess(reply, plane, claims, session)
  const authenticatedAt = session.authenticatedAt ? new Date(session.authenticatedAt).toISOString() : null
  return { body: { token, authenticatedAt, maxAge: stepUpMaxAge() } }
}

/** The plane of this request, or null once a 503 has been sent. */
function planeOf(req: FastifyRequest, reply: FastifyReply, plane: AuthPlane): FlowPlane<any> | null {
  const common = {
    flows: global.authFlows[plane],
    limits: global.authFlows.limits,
    registry: req.server.authRegistry,
    managers: managersOf(req),
    onUserCreated: req.server.onUserCreated ?? null,
    ip: req.ip ?? null,
    userAgent: userAgentOf(req),
    knownDevice: (email: string) => isKnownDevice(req, plane, email),
    gone: clientGone(reply),
    provider: (key: string) =>
      resolveProvider({
        plane,
        key,
        flows: global.authFlows,
        tenantId: tenantIdOf(req, plane),
        control: (req.control as ControlHandle | undefined) ?? null,
        identityProviders: req.server.identityProviderManager
      })
  }

  if (plane === 'control') {
    const users = req.server.systemUserManager
    const control = req.control as ControlHandle | undefined
    if (!users?.isImplemented?.() || !control) {
      reply.status(503).send(httpError(503, 'Platform identities are not available in this build', 'SYSTEM_USERS_NOT_AVAILABLE'))
      return null
    }
    const policy = controlPolicy()
    return {
      ...common,
      plane,
      handle: control,
      tenant: null,
      routing: CONTROL_ROUTING,
      policy,
      loadSubject: async (externalId) => {
        const user = await users.retrieveSystemUserByExternalId(control, externalId)
        return systemUserMayLogIn(user) ? { record: user, subject: toSubject('control', user) } : null
      },
      issue: async (user, _subject, methods) => {
        // The control plane has its own cookies and its own container, and the token names no tenant.
        const { token, refreshToken } = await issueSession(
          reply,
          'control',
          { sub: user.externalId, scp: 'control' },
          {
            ctx: control,
            manager: req.server.sessionManager,
            subjectId: user.externalId,
            scope: 'control',
            routing: CONTROL_ROUTING,
            ip: req.ip ?? null,
            userAgent: userAgentOf(req),
            authMethods: methods
          }
        )
        rememberDevice(reply, plane, user.email)
        return { body: { ...present(user), token, refreshToken, securityPolicy: { mfaPolicy: policy } }, subjectId: user.externalId }
      },
      elevate: (user, _subject, sid, methods) =>
        elevateSession(req, reply, 'control', control, { sub: user.externalId, scp: 'control' }, sid, methods),
      record: (entry) => recordAccess(req, control, { ...entry, scope: 'control' })
    }
  }

  const users = req.server.userManager
  if (!users?.isImplemented?.()) throw new Error('Not implemented')
  const handle = dataContext(req)
  // The policy of THIS tenant: the deployment value is the floor, a customer may only tighten it.
  const policy = tenantPolicy(req.tenantInfo)
  const routing = tenantRouting(req)
  return {
    ...common,
    plane,
    handle,
    tenant: req.tenantInfo ?? null,
    routing,
    policy,
    accountCreation: async () =>
      (await accountCreationOf({ settings: req.server.settingManager, control: req.control as ControlHandle, handle, tenant: req.tenantInfo })).mode,
    loadSubject: async (externalId) => {
      const user = await users.retrieveUserByExternalId(handle, externalId)
      if (!user || !(await mayLogIn(users, user))) return null
      return { record: user, subject: toSubject('tenant', user) }
    },
    issue: async (user, _subject, methods) => {
      let current = user
      // Once, at the end of the flow, and only on the tenant plane. The manager answers the
      // new identifier, not the row: the session is issued to the identifier that now exists. A row
      // that got another one since it was read was renewed by a reset or a block, and a login proven
      // with what they replaced is refused.
      if (global.config?.options?.reset_external_id_on_login) {
        const externalId = await users.resetExternalId(handle, user.id, { from: user.externalId })
        if (!externalId) return null
        current = { ...user, externalId }
      }
      const { token, refreshToken } = await issueSession(
        reply,
        'tenant',
        { sub: current.externalId, tid: req.tenantInfo?.id },
        {
          ctx: handle,
          manager: req.server.sessionManager,
          subjectId: current.externalId,
          scope: 'tenant',
          routing,
          ip: req.ip ?? null,
          userAgent: userAgentOf(req),
          authMethods: methods
        }
      )
      rememberDevice(reply, plane, current.email)
      const roles = roleCodes(current.roles, [global.roles?.public?.code || 'public'])
      return { body: { ...current, roles, token, refreshToken, securityPolicy: { mfaPolicy: policy } }, subjectId: current.externalId }
    },
    // Never `reset_external_id_on_login`: a new identifier would end the very session being confirmed.
    elevate: (user, _subject, sid, methods) =>
      elevateSession(req, reply, 'tenant', handle, { sub: user.externalId, tid: req.tenantInfo?.id }, sid, methods),
    record: (entry) => recordAccess(req, handle, { ...entry, scope: 'tenant' })
  }
}

/** The session of the token that authenticated this request, when a step-up could confirm it. */
function confirmableSession(req: FastifyRequest, plane: AuthPlane): engine.StepUpSession | null {
  if (req.token || req.impersonation) return null
  const subjectId = plane === 'control' ? req.systemUser?.externalId : req.user?.externalId
  const claims = sessionClaimsOf(req, plane)
  if (!subjectId || !claims?.sid || claims.imp || claims.sub !== subjectId) return null
  return { sid: claims.sid, subjectId }
}

/** The fields a method receives: the body without the engine's own. Never the query string. */
function inputOf(req: FastifyRequest): { method: unknown; action: unknown; input: AuthInput } {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>
  const { method, action, flow, ...input } = body
  void flow
  return { method, action, input }
}

function answer(reply: FastifyReply, plane: AuthPlane, outcome: FlowOutcome) {
  if (outcome.kind === 'complete') {
    forgetFlow(reply, plane)
    return reply.status(200).send(outcome.body)
  }
  if (outcome.kind === 'partial') {
    const flow = deliverFlow(reply, plane, outcome.credential, outcome.expiresAt)
    return reply.status(202).send({ flow, expiresAt: outcome.expiresAt.toISOString(), stage: outcome.stage })
  }
  if (outcome.kind === 'refused') {
    if (outcome.endsFlow) forgetFlow(reply, plane)
    const { status, code, message } = outcome.refusal
    if (status === 429 && outcome.retryAt) {
      reply.header('retry-after', retryAfterSeconds(outcome.retryAt))
    }
    const body = {
      ...httpError(status, message, code),
      ...(outcome.remaining !== undefined ? { remaining: outcome.remaining } : {}),
      ...(outcome.retryAt ? { retryAt: outcome.retryAt.toISOString() } : {})
    }
    return reply.status(status).send(body)
  }
  return reply.status(200).send({ ok: outcome.ok, ...(outcome.returnCode ? { returnCode: outcome.returnCode } : {}) })
}

/** The six handlers of one plane, as the router loads them from a controller file. */
export function flowHandlers(plane: AuthPlane) {
  return {
    async options(req: FastifyRequest, reply: FastifyReply) {
      const p = planeOf(req, reply, plane)
      if (!p) return reply
      // The tenant plane also says whether a person may create an account here and how, so a
      // client knows whether to show the registration and what to say after it.
      const accountCreation = p.accountCreation ? await p.accountCreation() : undefined
      // The providers of this plane and tenant, by key only: a client draws its own buttons.
      const options = await Promise.all(
        engine.identifierOptions(p).map(async (option) => (option.id === OIDC ? { ...option, providers: await providerKeys(req, plane) } : option))
      )
      return { options, ...(accountCreation ? { accountCreation } : {}) }
    },

    async start(req: FastifyRequest, reply: FastifyReply) {
      const p = planeOf(req, reply, plane)
      if (!p) return reply
      const { method, input } = inputOf(req)
      return answer(reply, plane, await engine.start(p, method, input))
    },

    /**
     * The start of a step-up, on an authenticated route: the session is the one whose token
     * authenticated this request. An impersonation, an integration token or a token without a
     * session has nobody a step-up could confirm.
     */
    async stepUp(req: FastifyRequest, reply: FastifyReply) {
      const session = confirmableSession(req, plane)
      if (!session) {
        return reply.status(403).send(httpError(403, 'This credential cannot confirm its holder: log in again', 'STEP_UP_NOT_AVAILABLE'))
      }
      const p = planeOf(req, reply, plane)
      if (!p) return reply
      const { method, input } = inputOf(req)
      return answer(reply, plane, await engine.stepUp(p, session, method, input))
    },

    async step(req: FastifyRequest, reply: FastifyReply) {
      const p = planeOf(req, reply, plane)
      if (!p) return reply
      const { method, action, input } = inputOf(req)
      return answer(reply, plane, await engine.step(p, presentedFlow(req, plane), method, input, action))
    },

    async challenge(req: FastifyRequest, reply: FastifyReply) {
      const p = planeOf(req, reply, plane)
      if (!p) return reply
      const { method, input } = inputOf(req)
      return answer(reply, plane, await engine.challenge(p, presentedFlow(req, plane), method, input))
    },

    async cancel(req: FastifyRequest, reply: FastifyReply) {
      const p = planeOf(req, reply, plane)
      if (!p) return reply
      await engine.cancel(p, presentedFlow(req, plane))
      forgetFlow(reply, plane)
      return { ok: true }
    },

    /**
     * A browser navigation back from a provider. It carries no credential and sets none; it answers
     * 303 to the plane's `returnUrl`, and the console resumes with `step`. The one-time code that
     * step needs travels in the fragment, which a browser keeps to itself: no server, proxy log or
     * `Referer` sees it. Without a `returnUrl` it is in the body of this answer. Never cached.
     */
    async returnFrom(req: FastifyRequest, reply: FastifyReply) {
      const p = planeOf(req, reply, plane)
      if (!p) return reply
      const { method } = (req.params ?? {}) as { method?: string }
      const query = (req.query && typeof req.query === 'object' ? req.query : {}) as Record<string, unknown>
      const input: AuthReturnInput = Object.fromEntries(Object.entries(query).filter(([, v]) => typeof v === 'string')) as Record<string, string>
      const outcome = await engine.returnFrom(p, String(method ?? ''), input)
      reply.header('cache-control', 'no-store')
      if (outcome.kind === 'returned' && p.flows.returnUrl) return reply.redirect(landing(p.flows.returnUrl, outcome), 303)
      return answer(reply, plane, outcome)
    }
  }
}

/**
 * The plane's `returnUrl`, with the path the client asked for when the flow started. Only a path
 * was ever kept, so the redirect cannot leave the console the deployment configured.
 *
 * `returnCode` is always the last thing of the fragment. A fragment the `returnUrl` already has
 * stays: a route (`#/login`) takes the code as its query, a list of parameters as one more.
 */
export function landing(returnUrl: string, { returnTo, returnCode }: { returnTo?: string; returnCode?: string }): string {
  if (!returnTo && !returnCode) return returnUrl
  // A `returnUrl` may be a path of this same origin, which has no origin of its own to parse.
  const here = 'https://return.invalid'
  const url = new URL(returnUrl, here)
  if (returnTo) url.searchParams.set('returnTo', returnTo)
  if (returnCode) {
    const fragment = url.hash.slice(1)
    const joiner = !fragment ? '' : /^!?\//.test(fragment) && !fragment.includes('?') ? '?' : '&'
    url.hash = `${fragment}${joiner}returnCode=${returnCode}`
  }
  return url.origin === here ? url.href.slice(here.length) : url.href
}
