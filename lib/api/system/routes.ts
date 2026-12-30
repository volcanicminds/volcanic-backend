import { envInt } from '../../util/env.js'
import { isTenancyEnabled } from '../../util/tenancy.js'
import { isTokenPairingEnabled, pairingRateLimit } from '../../util/tokenPairing.js'

//
// The control scope's own surface (docs/API_V5.md §5).
//
// Every route here declares `scope: 'control'`, which means two things at once: the request
// never opens a tenant container, and it authenticates against the PLATFORM's identities,
// not a customer's. The two are the same decision, so they are one declaration.
//
// Enabled only where the split is real. A deployment without a `tenants` block has one
// container and one identity space, so there is no platform to administer separately and
// these routes would be a login nobody can pass: the framework does not ship a door that
// never opens.
//
// There is deliberately NO registration route: system users are provisioned, never
// self-registered (docs/SCHEMA_V5.md §3.2).
//
const authRateLimit = {
  max: envInt('AUTH_RATELIMIT_MAX', 10),
  timeWindow: envInt('AUTH_RATELIMIT_WINDOW', 60000)
}
const perMinute = (max: number) => ({ max, timeWindow: 60000 })

//
// The operators are a resource, and they live two segments deep.
//
// This file serves the platform login, the console manifest and this CRUD, so the hint cannot be
// declared once at file level: it is named by the routes that are the resource, and by no other.
// Without it the manifest groups everything under `system`, where six methods on one table look
// like six unrelated capabilities and the console has no screen to manage who administers the
// platform.
//
const operators = {
  group: 'system',
  resource: { prefix: 'system/users', name: 'systemUser', titleField: 'email' }
}

// The platform's access log, its own resource for the same reason.
const platformAccessLog = {
  group: 'system',
  resource: { prefix: 'system/access-log', name: 'systemAccessLog', titleField: 'event', subtitleField: 'occurredAt' }
}

// The machines that act on the platform, a resource of their own.
const platformTokens = {
  group: 'system',
  resource: { prefix: 'system/tokens', name: 'systemToken', titleField: 'name' }
}

// Only the superuser issues and manages a token of the control plane, and the token never
// carries `system:admin` itself. Issuing, changing, reissuing and unblocking ask for a step-up;
// blocking and deleting do not, so an access is taken away at once.
const SUPERUSER = ['system:admin']

// What the operators did to the platform, a resource of its own like the access log.
const governanceLog = {
  group: 'system',
  resource: { prefix: 'system/governance-log', name: 'governanceLog', titleField: 'action', subtitleField: 'occurredAt' }
}

export default {
  config: {
    title: 'Platform administration',
    description: 'Authentication and identities of the control scope',
    controller: 'controller',
    tags: ['system'],
    enable: isTenancyEnabled(),
    scope: 'control'
  },
  routes: [
    // The login flow of the platform: the twins of `/auth/flow/*`, served by the same
    // engine. The return route needs no tenant flag: the control plane has one container.
    {
      method: 'GET',
      path: '/auth/flow/options',
      roles: ['public'],
      handler: 'systemFlow.options',
      rateLimit: perMinute(60),
      config: {
        title: 'Platform login methods',
        description: 'The identifiers of the control plane',
        response: { 200: { $ref: 'authFlowOptionsResponseSchema#' } }
      }
    },
    {
      method: 'POST',
      path: '/auth/flow/start',
      roles: ['public'],
      handler: 'systemFlow.start',
      rateLimit: authRateLimit,
      config: {
        title: 'Start a platform login',
        description: '200 with a control session when nothing else is owed, 202 with the next stage otherwise',
        body: { $ref: 'authFlowStartBodySchema#' },
        response: { 202: { $ref: 'authFlowPartialResponseSchema#' } }
      }
    },
    {
      method: 'POST',
      path: '/auth/flow/step-up',
      roles: ['public'],
      handler: 'systemFlow.stepUp',
      middlewares: ['global.isAuthenticated'],
      rateLimit: authRateLimit,
      config: {
        title: 'Confirm the current platform session',
        description: 'The twin of `/auth/flow/step-up`: proves this control session again, and opens none',
        body: { $ref: 'authFlowStartBodySchema#' },
        response: {
          200: { $ref: 'authStepUpResponseSchema#' },
          202: { $ref: 'authFlowPartialResponseSchema#' }
        }
      }
    },
    {
      method: 'POST',
      path: '/auth/flow/step',
      roles: ['public'],
      handler: 'systemFlow.step',
      rateLimit: perMinute(10),
      config: {
        title: 'Answer the current stage of a platform login',
        description: 'Verifies `method` for the flow of the credential, or starts its enrolment with `action: enrol`',
        body: { $ref: 'authFlowStepBodySchema#' },
        response: { 202: { $ref: 'authFlowPartialResponseSchema#' } }
      }
    },
    {
      method: 'POST',
      path: '/auth/flow/challenge',
      roles: ['public'],
      handler: 'systemFlow.challenge',
      rateLimit: perMinute(5),
      config: {
        title: 'Send a platform code again',
        description: 'Sends the code of a method of the current stage',
        body: { $ref: 'authFlowChallengeBodySchema#' },
        response: { 202: { $ref: 'authFlowPartialResponseSchema#' } }
      }
    },
    {
      method: 'POST',
      path: '/auth/flow/cancel',
      roles: ['public'],
      handler: 'systemFlow.cancel',
      config: {
        title: 'Abandon a platform login',
        description: 'Ends the flow of the credential, if there is one',
        body: { $ref: 'authFlowCancelBodySchema#' },
        response: { 200: { $ref: 'defaultResponse#' } }
      }
    },
    {
      method: 'GET',
      path: '/auth/flow/return/:method',
      roles: ['public'],
      handler: 'systemFlow.returnFrom',
      rateLimit: perMinute(20),
      config: {
        title: 'Return from a provider to the platform',
        description: 'Records the answer of an external provider in the flow its `state` names, then redirects'
      }
    },
    {
      method: 'POST',
      path: '/auth/logout',
      roles: ['public'],
      handler: 'systemAuth.logout',
      config: { title: 'Log out', description: 'Clears the cookie in COOKIE mode' }
    },
    {
      method: 'POST',
      path: '/auth/refresh-token',
      roles: ['public'],
      handler: 'systemAuth.renew',
      rateLimit: authRateLimit,
      config: { title: 'Renew a control token', description: 'Exchanges a valid control refresh token' }
    },
    {
      method: 'GET',
      path: '/auth/me',
      // Any platform identity, whatever its roles: `public` opens the role gate and
      // `isAuthenticated` closes it again to anonymous callers. `roles: []` would mean the
      // superuser alone on a control route, and a console needs this answer for every operator.
      roles: ['public'],
      handler: 'systemAuth.me',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'The platform administrator behind the session',
        description: 'Profile and roles, which a console reads to decide what to draw'
      }
    },
    {
      method: 'GET',
      path: '/auth/sessions',
      // Every operator reads its own sessions, whatever its roles: `public` opens the role gate
      // and `isAuthenticated` closes it to anonymous callers, as for `/auth/me`.
      roles: ['public'],
      handler: 'systemAuth.listSessions',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'The platform sessions of the caller',
        description: 'Where this operator is logged in, with the current session marked',
        response: {
          200: { $ref: 'authSessionsResponseSchema#' }
        }
      }
    },
    {
      method: 'DELETE',
      path: '/auth/sessions/:id',
      roles: ['public'],
      handler: 'systemAuth.revokeSession',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Close one platform session',
        description: 'Closes a session of the caller by its id; a session of somebody else answers 404',
        params: { $ref: 'onlyIdSchema#' },
        response: {
          200: { $ref: 'defaultResponse#' }
        }
      }
    },
    {
      method: 'GET',
      path: '/access-log',
      requireCapability: 'access-log',
      handler: 'systemAccessLog.find',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Find platform access log entries',
        description: 'Magic Query over the fields of the access log, control plane only',
        manifest: platformAccessLog,
        query: { $ref: 'getQueryParamsSchema' },
        response: { 200: { type: 'array', items: { $ref: 'accessLogSchema#' } } }
      }
    },
    {
      method: 'GET',
      path: '/access-log/count',
      requireCapability: 'access-log',
      handler: 'systemAccessLog.count',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Count platform access log entries',
        description: 'Count',
        manifest: platformAccessLog,
        query: { $ref: 'getQueryParamsSchema' },
        response: { 200: { type: 'number' } }
      }
    },
    {
      method: 'GET',
      path: '/governance-log',
      requireCapability: 'governance-log',
      handler: 'systemGovernanceLog.find',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Find governance log entries',
        description: 'Magic Query over the fields of the governance log: tenantId, action, actorId, actorKind, occurredAt',
        manifest: governanceLog,
        query: { $ref: 'getQueryParamsSchema' },
        response: { 200: { type: 'array', items: { $ref: 'governanceLogSchema#' } } }
      }
    },
    {
      method: 'GET',
      path: '/governance-log/count',
      requireCapability: 'governance-log',
      handler: 'systemGovernanceLog.count',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Count governance log entries',
        description: 'Count',
        manifest: governanceLog,
        query: { $ref: 'getQueryParamsSchema' },
        response: { 200: { type: 'number' } }
      }
    },
    // The notices of the control plane for the operator who reads them, the twins of `/notices`,
    // and like them out of the manifest: the console draws them on a page of its own.
    {
      method: 'GET',
      path: '/notices',
      requireCapability: 'notices',
      handler: 'systemNotices.find',
      middlewares: ['global.isAuthenticated'],
      config: {
        manifest: { exclude: true },
        title: 'Read the platform notices',
        description: 'Every current notice of the control plane for the reader, seen or not, newest first, and the sources that failed',
        response: { 200: { $ref: 'noticeListSchema#' } }
      }
    },
    {
      method: 'POST',
      path: '/notices/seen',
      requireCapability: 'notices',
      handler: 'systemNotices.seen',
      middlewares: ['global.isAuthenticated'],
      config: {
        manifest: { exclude: true },
        title: 'Mark platform notices seen',
        description: 'Ids as `<source>:<id>`, 1 to 100; an id its source does not serve now is ignored',
        body: { $ref: 'noticeSeenBodySchema#' },
        response: { 204: { type: 'null' } }
      }
    },
    // Who may create an account in a tenant, for every tenant. Reading it is oversight,
    // writing it changes how every customer's users get in.
    {
      method: 'GET',
      path: '/account-creation',
      requireCapability: 'tenants:read',
      handler: 'systemAccountCreation.get',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Read the account creation rule of every tenant',
        description: 'The modes a tenant may choose from and the one that applies until it chooses',
        response: { 200: { $ref: 'accountCreationRuleSchema#' } }
      }
    },
    {
      method: 'PUT',
      path: '/account-creation',
      requireCapability: 'tenants',
      handler: 'systemAccountCreation.update',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Set the account creation rule of every tenant',
        description: 'Replaces the deployment rule; a tenant with its own set in `config.account_creation` keeps it',
        body: { $ref: 'accountCreationRuleBodySchema#' },
        response: { 200: { $ref: 'accountCreationRuleSchema#' } }
      }
    },
    {
      method: 'DELETE',
      path: '/account-creation',
      requireCapability: 'tenants',
      handler: 'systemAccountCreation.reset',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Go back to the deployment rule',
        description: 'Removes the rule stored by the platform',
        response: { 200: { $ref: 'accountCreationRuleSchema#' } }
      }
    },
    {
      method: 'GET',
      path: '/manifest',
      requireCapability: 'manifest',
      handler: 'systemManifest.get',
      middlewares: ['global.isAuthenticated'],
      config: {
        // Two switches, as for `/admin/manifest`: the manifest is opt-in, and this file only
        // exists where there are tenants.
        enable: isTenancyEnabled() && Boolean(global.config?.options?.manifest?.enabled),
        title: 'Platform console manifest',
        description: 'Manifest v2 of the control plane: its routes, its roles, its auth endpoints'
      }
    },
    {
      method: 'POST',
      path: '/auth/mfa/setup',
      // Every platform identity enrols its own second factor: `public` opens the role gate and
      // `isAuthenticated` closes it to anonymous callers, as for `/auth/me`. With `roles: []` a
      // control route means the superuser alone, so an operator could not turn MFA on at all.
      roles: ['public'],
      handler: 'systemAuth.mfaSetup',
      middlewares: ['global.isAuthenticated'],
      freshAuth: true,
      config: {
        title: 'Start MFA enrolment',
        description: 'Returns the secret and its QR code. Enrolment is required to destroy a container'
      }
    },
    {
      method: 'POST',
      path: '/auth/mfa/enable',
      roles: ['public'],
      handler: 'systemAuth.mfaEnable',
      middlewares: ['global.isAuthenticated'],
      freshAuth: true,
      // The code is six digits, as on the tenant plane: throttled against online guessing.
      rateLimit: { max: 10, timeWindow: 60000 },
      config: { title: 'Finish MFA enrolment', description: 'Body: the code from the authenticator, within ten minutes of the setup' }
    },
    {
      method: 'GET',
      path: '/users',
      requireCapability: 'system-users',
      handler: 'systemUser.find',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Find platform administrators',
        description: 'Magic Query over the control plane',
        manifest: operators,
        query: { $ref: 'getQueryParamsSchema' },
        response: { 200: { type: 'array', items: { $ref: 'systemUserSchema#' } } }
      }
    },
    {
      method: 'GET',
      path: '/users/count',
      requireCapability: 'system-users',
      handler: 'systemUser.count',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Count platform administrators',
        description: 'Count',
        manifest: operators,
        query: { $ref: 'getQueryParamsSchema' }
      }
    },
    {
      method: 'GET',
      path: '/users/:id',
      requireCapability: 'system-users',
      handler: 'systemUser.findOne',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Read one platform administrator',
        description: 'By id',
        manifest: operators,
        response: { 200: { $ref: 'systemUserSchema#' } }
      }
    },
    {
      method: 'POST',
      path: '/users',
      requireCapability: 'system-users',
      handler: 'systemUser.create',
      middlewares: ['global.isAuthenticated'],
      freshAuth: true,
      config: {
        title: 'Provision a platform administrator',
        description: 'There is no self-registration',
        manifest: operators,
        body: { $ref: 'systemUserBodySchema#' },
        response: { 201: { $ref: 'systemUserSchema#' } }
      }
    },
    {
      method: 'PUT',
      path: '/users/:id',
      requireCapability: 'system-users',
      handler: 'systemUser.update',
      middlewares: ['global.isAuthenticated'],
      freshAuth: true,
      config: {
        title: 'Update a platform administrator',
        description: 'Roles and labels; never the password',
        manifest: operators,
        body: { $ref: 'systemUserUpdateBodySchema#' },
        response: { 200: { $ref: 'systemUserSchema#' } }
      }
    },
    {
      method: 'DELETE',
      path: '/users/:id',
      requireCapability: 'system-users',
      handler: 'systemUser.remove',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Delete a platform administrator',
        description: 'Soft delete',
        manifest: operators,
        response: { 200: { $ref: 'defaultResponse#' } }
      }
    },
    {
      method: 'POST',
      path: '/users/:id/block',
      requireCapability: 'system-users',
      handler: 'systemUser.block',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Block a platform administrator',
        description: 'With a stated reason',
        manifest: { ...operators, input: { fields: { reason: { widget: 'textarea' } } } },
        body: { $ref: 'blockBodySchema#' },
        response: { 200: { $ref: 'systemUserSchema#' } }
      }
    },
    {
      method: 'POST',
      path: '/users/:id/unblock',
      requireCapability: 'system-users',
      handler: 'systemUser.unblock',
      middlewares: ['global.isAuthenticated'],
      freshAuth: true,
      config: {
        title: 'Unblock a platform administrator',
        description: 'Restores access',
        manifest: operators,
        response: { 200: { $ref: 'systemUserSchema#' } }
      }
    },
    {
      method: 'POST',
      path: '/users/:id/mfa/reset',
      requireCapability: 'system-users',
      handler: 'systemUser.resetMfa',
      middlewares: ['global.isAuthenticated'],
      freshAuth: true,
      config: {
        title: 'Reset the second factor of a platform administrator',
        description: 'The way back for an operator who lost the device. Never self-service (T-10.19)',
        manifest: operators,
        response: { 200: { $ref: 'defaultResponse#' } }
      }
    },
    {
      method: 'GET',
      path: '/tokens',
      roles: SUPERUSER,
      handler: 'systemToken.find',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Find platform tokens',
        description: 'Magic Query over the integration tokens of the control plane',
        manifest: platformTokens,
        query: { $ref: 'getQueryParamsSchema' },
        response: { 200: { type: 'array', items: { $ref: 'tokenSchema#' } } }
      }
    },
    {
      method: 'GET',
      path: '/tokens/count',
      roles: SUPERUSER,
      handler: 'systemToken.count',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Count platform tokens',
        description: 'Count',
        manifest: platformTokens,
        query: { $ref: 'getQueryParamsSchema' },
        response: { 200: { type: 'number' } }
      }
    },
    {
      method: 'GET',
      path: '/tokens/:id',
      roles: SUPERUSER,
      handler: 'systemToken.findOne',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Read one platform token',
        description: 'By id',
        manifest: platformTokens,
        params: { $ref: 'onlyIdSchema#' },
        response: { 200: { $ref: 'tokenSchema#' } }
      }
    },
    {
      method: 'POST',
      path: '/tokens',
      roles: SUPERUSER,
      handler: 'systemToken.create',
      middlewares: ['global.isAuthenticated'],
      freshAuth: true,
      config: {
        title: 'Issue a platform token',
        description: 'Roles from config/systemRoles.ts, never system:admin. The bearer is shown once',
        manifest: platformTokens,
        body: { $ref: 'tokenCreateBodySchema' },
        response: { 200: { description: 'The token, with its bearer: shown here once, never stored', $ref: 'tokenCreatedSchema#' } }
      }
    },
    {
      method: 'POST',
      path: '/tokens/:id/reissue',
      roles: SUPERUSER,
      handler: 'systemToken.reissue',
      middlewares: ['global.isAuthenticated'],
      freshAuth: true,
      config: {
        title: 'Reissue a platform token',
        description: 'A new bearer for the token: every bearer issued before stops working. Name, roles and expiry stay',
        manifest: platformTokens,
        params: { $ref: 'onlyIdSchema#' },
        response: { 200: { description: 'The token, with its new bearer: shown here once, never stored', $ref: 'tokenCreatedSchema#' } }
      }
    },
    {
      method: 'POST',
      path: '/tokens/:id/pairing-code',
      roles: SUPERUSER,
      handler: 'systemToken.issuePairingCode',
      middlewares: ['global.isAuthenticated'],
      freshAuth: true,
      config: {
        // Read at each boot, as on /token: this module is imported once per process.
        get enable() {
          return isTokenPairingEnabled()
        },
        title: 'Issue a pairing code for a platform token',
        description: 'A ten-minute, single-use code a machine exchanges at /system/tokens/pair for a new bearer',
        manifest: platformTokens,
        params: { $ref: 'onlyIdSchema#' },
        response: { 200: { description: 'The code, shown here once, and when it ends', $ref: 'tokenPairingCodeSchema#' } }
      }
    },
    {
      method: 'POST',
      path: '/tokens/pair',
      roles: ['public'],
      handler: 'systemToken.pair',
      rateLimit: pairingRateLimit,
      config: {
        get enable() {
          return isTokenPairingEnabled()
        },
        title: 'Exchange a pairing code for a platform token',
        description: 'Spends the code and answers with a new bearer for its token: every bearer issued before stops working',
        body: { $ref: 'tokenPairBodySchema#' },
        response: { 200: { description: 'The new bearer, shown here once, never stored', $ref: 'tokenPairedSchema#' } }
      }
    },
    {
      method: 'PUT',
      path: '/tokens/:id',
      roles: SUPERUSER,
      handler: 'systemToken.update',
      middlewares: ['global.isAuthenticated'],
      freshAuth: true,
      config: {
        title: 'Update a platform token',
        description: 'Name, roles and expiry; never system:admin',
        manifest: platformTokens,
        params: { $ref: 'onlyIdSchema#' },
        body: { $ref: 'tokenUpdateBodySchema' },
        response: { 200: { $ref: 'tokenSchema#' } }
      }
    },
    {
      method: 'DELETE',
      path: '/tokens/:id',
      roles: SUPERUSER,
      handler: 'systemToken.remove',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Revoke a platform token',
        description: 'Soft delete: the next request with its bearer is refused',
        manifest: platformTokens,
        params: { $ref: 'onlyIdSchema#' },
        response: { 200: { $ref: 'defaultResponse#' } }
      }
    },
    {
      method: 'POST',
      path: '/tokens/:id/block',
      roles: SUPERUSER,
      handler: 'systemToken.block',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Block a platform token',
        description: 'With a stated reason',
        manifest: { ...platformTokens, input: { fields: { reason: { widget: 'textarea' } } } },
        params: { $ref: 'onlyIdSchema#' },
        body: { $ref: 'blockBodySchema#' },
        response: { 200: { $ref: 'defaultResponse#' } }
      }
    },
    {
      method: 'POST',
      path: '/tokens/:id/unblock',
      roles: SUPERUSER,
      handler: 'systemToken.unblock',
      middlewares: ['global.isAuthenticated'],
      freshAuth: true,
      config: {
        title: 'Unblock a platform token',
        description: 'Gives the access back, as an issue does',
        manifest: platformTokens,
        params: { $ref: 'onlyIdSchema#' },
        response: { 200: { $ref: 'defaultResponse#' } }
      }
    }
  ]
}
