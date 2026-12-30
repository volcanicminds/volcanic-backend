'use strict'

import { envInt, loadEnvFile } from './lib/util/env.js'
loadEnvFile()

import yn from './lib/util/yn.js'
import { trustedProxies } from './lib/util/proxies.js'
import { createLogger, requestLogger } from './lib/util/logger.js'
import * as mark from './lib/util/mark.js'
import { TranslatedError } from './lib/util/errors.js'
import { errorHandler } from './lib/util/errorHandler.js'
import { tenantLifecyclesOf } from './lib/util/tenantLifecycle.js'
import { noticeSourcesOf } from './lib/util/notices.js'
import { warnExportCleanupOff, warnExportFolderOpen } from './lib/util/tenantExport.js'
import * as loaderPlugins from './lib/loader/plugins.js'
import * as loaderRoles from './lib/loader/roles.js'
import * as loaderRouter from './lib/loader/router.js'
import { generateManifest, manifestI18n } from './lib/manifest/generator.js'
import * as loaderHooks from './lib/loader/hooks.js'
import * as loaderSchemas from './lib/loader/schemas.js'
import * as loaderTracking from './lib/loader/tracking.js'
import * as loaderTranslation from './lib/loader/translation.js'
import * as loaderConfig from './lib/loader/general.js'
import * as loaderAuthFlows from './lib/loader/authFlows.js'
import { emergencyMfaReset } from './lib/loader/mfaReset.js'
import { ensureGenesisAdmin } from './lib/loader/genesis.js'
import { assertControlSchemaCurrent } from './lib/loader/schemaVersion.js'
import * as loaderSchedules from './lib/loader/schedules.js'
import { refuseProblems } from './lib/loader/problems.js'
import { closeDataLayerLast, handleSignals as closeOnSignals, stopJobsFirst } from './lib/loader/shutdown.js'
import * as loaderTenant from './lib/loader/tenant.js'
import { registerTelemetry, startTelemetry } from './lib/loader/telemetry.js'
import { mountTransfer } from './lib/loader/transfer.js'

import fastify, { FastifyBaseLogger, FastifyInstance, LogController } from 'fastify'
import jwtValidator from '@fastify/jwt'
import swagger from '@fastify/swagger'
import swaggerUI from '@fastify/swagger-ui'
import { fastifySchedule } from '@fastify/schedule'

import cors from '@fastify/cors'
import helmet from '@fastify/helmet'
import compress from '@fastify/compress'
import rateLimit from '@fastify/rate-limit'
import multipart from '@fastify/multipart'
import rawBody from 'fastify-raw-body'
import cookie from '@fastify/cookie'

import require from './lib/util/require.js'
import { rateLimitOptions } from './lib/util/clientKey.js'
import { assertSecretStrength, checkStoredSecretKeys } from './lib/util/secret.js'
import { packageKeys } from './lib/util/tenantPackage.js'
import { assertCorsOptions, withTenantHeader, withTransferHeaders } from './lib/util/cors.js'
import { tenantsConfig } from './lib/util/tenancy.js'
import { assertPolicies, controlPolicy, floorPolicy, mfaAvailable } from './lib/util/mfaPolicy.js'
import { assertAccountCreation } from './lib/auth/accountCreation.js'
import { configureCache, cache } from './lib/util/cache.js'

import type {
  AccessLogManagement,
  GovernanceLogManagement,
  AuthFlowManagement,
  Authenticator,
  ChallengeDeliveryManagement,
  DataProvider,
  DestructionManagement,
  ExternalIdentityManagement,
  IdentityProviderManagement,
  ImpersonationManagement,
  MfaManagement,
  SessionManagement,
  SettingManagement,
  SystemUserManagement,
  OnUserCreated,
  NoticeManagement,
  NoticeSource,
  TenantLifecycle,
  TenantManagement,
  TokenManagement,
  TrackingManagement,
  TransferManagement,
  UserManagement
} from './types/global.js'
// `lib/config/general.js` is deliberately NOT imported here. It is the framework's
// layer of defaults and `loaderConfig.load()` merges it with the project's; reading it directly
// skips that merge. A static import is also hoisted above `loadEnvFile()`, so the
// `process.env` reads inside it would run before `.env` is loaded.
import { MfaPolicy } from './lib/config/constants.js'
import { loadAuthMode } from './lib/util/credential.js'
import { stepUpMaxAge } from './lib/util/stepUp.js'
import {
  defaultUserManager,
  defaultTokenManager,
  defaultTrackingManager,
  defaultMfaManager,
  defaultTransferManager,
  defaultTenantManager,
  defaultSystemUserManager,
  defaultImpersonationManager,
  defaultDestructionManager,
  defaultSessionManager,
  defaultAuthFlowManager,
  defaultExternalIdentityManager,
  defaultIdentityProviderManager,
  defaultChallengeDeliveryManager,
  defaultAccessLogManager,
  defaultGovernanceLogManager,
  defaultSettingManager,
  defaultNoticeManager
} from './lib/defaults/managers.js'
import { buildAuthenticatorRegistry } from './lib/auth/registry.js'
import { authFlowProblems, canImport, isImplemented, listsMethod, OIDC, OIDC_LIBRARY } from './lib/auth/validate.js'
import { captureDeploymentSecrets } from './lib/auth/providers.js'

// Here and not at import: ESM evaluates every import above before `loadEnvFile()` runs, and the
// logger has to see the `LOG_*` and `NODE_ENV` that live in `.env`.
const logger = createLogger()
global.log = logger
// What the tools package asks before it writes on `global.log`, whose level then decides line by line.
global.isLoggingEnabled = logger.isLevelEnabled('fatal')

async function addFastifyRouting(server: FastifyInstance) {
  log.trace('Add server routes')

  await loaderTenant.apply(server)
  refuseProblems([
    ...(await loaderHooks.apply(server)),
    ...(await loaderSchemas.apply(server)),
    ...(await loaderRouter.apply(server))
  ])
}

async function addFastifySwagger(server: FastifyInstance) {
  const { SWAGGER, SWAGGER_TITLE, SWAGGER_DESCRIPTION, SWAGGER_VERSION, SWAGGER_PREFIX_URL, SWAGGER_HOST } = process.env

  const loadSwagger = yn(SWAGGER, false)
  if (loadSwagger) {
    log.trace('Add swagger plugin')

    const fs = require('fs').promises
    const path = require('path')
    const logoPath = path.resolve(process.cwd(), 'logo-dark.png')

    let content = ''
    try {
      content = await fs.readFile(logoPath, { encoding: 'base64' })
    } catch (_e) {
      if (log.w) log.warn('Swagger logo not found at ' + logoPath)
    }

    await server.register(swagger, {
      swagger: {
        info: {
          title: SWAGGER_TITLE || 'Volcanic API Documentation',
          description: SWAGGER_DESCRIPTION || 'List of available APIs and schemes to use',
          version: SWAGGER_VERSION || '0.0.1'
        },
        host: SWAGGER_HOST || 'localhost:2230',
        schemes: ['https', 'http'],
        consumes: ['application/json'],
        produces: ['application/json']
      },
      openapi: {
        info: {
          title: SWAGGER_TITLE || 'Volcanic API Documentation',
          description: SWAGGER_DESCRIPTION || 'List of available APIs and schemes to use',
          version: SWAGGER_VERSION || '0.0.1'
        },
        servers: [
          {
            url: SWAGGER_HOST || 'http://localhost:2230'
          }
        ],
        components: {
          securitySchemes: {
            Bearer: {
              type: 'http',
              scheme: 'bearer'
            }
          }
        }
      }
    })

    await server.register(swaggerUI, {
      routePrefix: SWAGGER_PREFIX_URL || '/api-docs',
      uiConfig: {
        docExpansion: 'list',
        deepLinking: true,
        defaultModelsExpandDepth: 1
      },
      logo: {
        type: 'image/png',
        content: Buffer.from(content, 'base64')
      },
      theme: {
        title: SWAGGER_TITLE
      }
    })
  }
}

async function addFastifySchedule(server: FastifyInstance) {
  const { scheduler = false } = global.config?.options || {}
  if (scheduler) {
    log.trace('Add scheduler plugin')

    await server.register(fastifySchedule)
  }
}

const preload = async () => {
  // First, so the data layer started after preload() already has a tracer to write to.
  await startTelemetry()
  global.config = await loaderConfig.load()
  global.t = loaderTranslation.load()
  global.roles = await loaderRoles.load()
  // The control catalogue is a separate map, not extra entries in `roles`: a role
  // that can suspend a customer and a role that can read a customer's orders are not two
  // rows of one list.
  const system = await loaderRoles.loadSystem()
  global.systemRoles = system.roles
  global.systemCapabilities = system.capabilities
  // Before the data layer, like the rest: the flows are configuration, and the methods that run
  // them arrive later, through start().
  global.authFlows = await loaderAuthFlows.load()
}

/**
 * What `start()` takes: the managers to inject, each optional, plus the authenticators that feed
 * the registry. A manager left out, or passed as `undefined`, is the Null Object. The
 * data layer's `start()` result is accepted as it is. Any other key is refused: a manager under a
 * misspelt name would leave the Null Object in its place, and nothing would say so.
 */
export interface StartOptions {
  userManager?: UserManagement
  tokenManager?: TokenManagement
  trackingManager?: TrackingManagement
  mfaManager?: MfaManagement
  transferManager?: TransferManagement
  tenantManager?: TenantManagement
  systemUserManager?: SystemUserManagement
  impersonationManager?: ImpersonationManagement
  destructionManager?: DestructionManagement
  sessionManager?: SessionManagement
  authFlowManager?: AuthFlowManagement
  externalIdentityManager?: ExternalIdentityManagement
  identityProviderManager?: IdentityProviderManagement
  challengeDeliveryManager?: ChallengeDeliveryManagement
  accessLogManager?: AccessLogManagement
  governanceLogManager?: GovernanceLogManagement
  settingManager?: SettingManagement
  noticeManager?: NoticeManagement
  authenticators?: readonly Authenticator[]
  /** The packages that follow a tenant's life: created, exported, destroyed with it. */
  tenantLifecycles?: readonly TenantLifecycle[]
  /** The packages that have notices for the administrators, asked at `/notices` and `/system/notices`. */
  noticeSources?: readonly NoticeSource[]
  /** The project's part in the creation of every user, in the transaction that creates it. */
  onUserCreated?: OnUserCreated
  /**
   * `false` leaves `SIGTERM` and `SIGINT` to the host, which then calls `server.close()` itself.
   * Default true: the first signal closes the server and ends the process.
   */
  handleSignals?: boolean
  /** The data layer's: what opens a request's handles. Decorated on the server, like the three below. */
  provider?: DataProvider
  migrations?: object
  migrateTenants?: (...args: never[]) => Promise<unknown>
  migrateControl?: (...args: never[]) => Promise<unknown>
  /** The data layer's: closing the server calls it, last. */
  shutdown?: () => Promise<void>
}

/** The managers a server has when nothing is injected (Null Object pattern). */
const defaultManagers = {
  userManager: defaultUserManager,
  tokenManager: defaultTokenManager,
  trackingManager: defaultTrackingManager,
  mfaManager: defaultMfaManager,
  transferManager: defaultTransferManager,
  tenantManager: defaultTenantManager,
  systemUserManager: defaultSystemUserManager,
  impersonationManager: defaultImpersonationManager,
  destructionManager: defaultDestructionManager,
  sessionManager: defaultSessionManager,
  authFlowManager: defaultAuthFlowManager,
  externalIdentityManager: defaultExternalIdentityManager,
  identityProviderManager: defaultIdentityProviderManager,
  challengeDeliveryManager: defaultChallengeDeliveryManager,
  accessLogManager: defaultAccessLogManager,
  governanceLogManager: defaultGovernanceLogManager,
  settingManager: defaultSettingManager,
  noticeManager: defaultNoticeManager
}

/** What `start()` takes besides the managers. */
const OTHER_OPTIONS: Record<Exclude<keyof StartOptions, keyof typeof defaultManagers>, true> = {
  authenticators: true,
  tenantLifecycles: true,
  noticeSources: true,
  onUserCreated: true,
  handleSignals: true,
  provider: true,
  migrations: true,
  migrateTenants: true,
  migrateControl: true,
  shutdown: true
}

function assertStartOptions(options: StartOptions): void {
  const unknown = Object.keys(options).filter((key) => !(key in defaultManagers) && !(key in OTHER_OPTIONS))
  if (!unknown.length) return
  const managers = Object.keys(defaultManagers).join(', ')
  throw new Error(`start(): unknown ${unknown.join(', ')}. The managers are ${managers}; beside them: ${Object.keys(OTHER_OPTIONS).join(', ')}`)
}

const start = async (decorators: StartOptions = {}) => {
  // Everything that can refuse a configuration does it before `listen()`: an instance that is
  // going to stop must not have answered a request, nor its health check.
  assertStartOptions(decorators)
  if (!global.config) await preload()
  if (!global.authFlows) global.authFlows = await loaderAuthFlows.load()

  const begin = new Date().getTime()
  mark.print(logger)

  // A value that is written and is not a policy stops the boot, as a bad `AUTH_MODE` does:
  // reading it as "the default" is how a setting comes to mean the opposite of what it says.
  assertPolicies()
  assertAccountCreation()

  // Configure the in-memory per-route cache and expose it (`global.cache` + the
  // `invalidateCache`/`cache` package exports). Logs the effective config.
  configureCache(global.config?.options?.cache)
  global.cache = cache

  const { tracking, trackingConfig } = await loaderTracking.load()
  global.tracking = tracking
  global.trackingConfig = trackingConfig

  // Fastify logs through the framework's logger, so `req.log` writes where `log` does, with
  // the request id (`requestLogger`). Its per-request lines stay off unless `LOG_FASTIFY` asks for them.
  // Written out rather than left to Fastify's default, so the ceiling on a JSON body is a
  // number the deployment can read and change. Transfers do not go through it: they stream.
  const bodyLimit = envInt('BODY_LIMIT', 1048576)
  // How long a client may take to send a whole request, 0 for no limit. Uploads are held to an
  // idle limit instead (lib/loader/transfer.ts).
  const requestTimeout = envInt('HTTP_REQUEST_TIMEOUT_MS', 120_000, { min: 0 })
  const port = envInt('PORT', 2230, { min: 0, max: 65_535 })
  const server: FastifyInstance = fastify({
    loggerInstance: logger as FastifyBaseLogger,
    childLoggerFactory: requestLogger,
    logController: new LogController({ disableRequestLogging: !yn(process.env.LOG_FASTIFY, false) }),
    bodyLimit,
    requestTimeout,
    // Longer than the idle timeout of the load balancer in front, or it reuses a connection this
    // side has just closed.
    keepAliveTimeout: envInt('HTTP_KEEP_ALIVE_TIMEOUT_MS', 72_000),
    http: {
      // Node looks for expired requests at this interval, 30 s unless told: a shorter limit needs a
      // shorter one.
      connectionsCheckingInterval: Math.min(30_000, Math.ceil(requestTimeout / 4) || 30_000),
      // The limit on the head alone, 60 s unless told. Node applies the longer of the two to the whole
      // request, so a shorter `requestTimeout` counts only when this one is no longer than it.
      headersTimeout: Math.min(60_000, requestTimeout || 60_000)
    },
    forceCloseConnections: 'idle',
    return503OnClosing: true,
    trustProxy: trustedProxies(process.env.TRUSTED_PROXIES)
  })
  global.server = server
  await registerTelemetry(server)
  closeDataLayerLast(server, decorators.shutdown)

  const { HOST: host = '0.0.0.0' } = process.env
  // One hour: the browser session renews itself from the refresh token, so the access token only
  // has to outlive a request, and a stolen one is worth an hour. It holds because renewal exists
  // in both modes; without it the default would be a logout.
  const {
    JWT_SECRET = '',
    JWT_EXPIRES_IN = '1h',
    JWT_REFRESH_SECRET = '',
    JWT_REFRESH_EXPIRES_IN = '180d'
  } = process.env

  // Read before anything is registered: a value that is not a mode stops the boot here, not
  // at the first request (lib/util/credential.ts).
  const cookieMode = loadAuthMode() === 'COOKIE'
  stepUpMaxAge()
  const plugins = await loaderPlugins.load()

  if (plugins?.rawBody) await server.register(rawBody, plugins.rawBody || {})
  if (cookieMode && !plugins?.cookie) {
    // Cookie mode is the default, so this is what a project meets when its own
    // config/plugins.ts disables the plugin: every login would fail on `reply.setCookie`.
    throw new Error('AUTH_MODE=COOKIE, the default, needs the `cookie` plugin: enable it in config/plugins.ts or set AUTH_MODE=BEARER')
  }
  if (plugins?.cookie) {
    // Signed cookies (the sessions in COOKIE mode) require a strong secret.
    if (cookieMode) {
      assertSecretStrength('COOKIE_SECRET', process.env.COOKIE_SECRET, {
        prod: process.env.NODE_ENV === 'production'
      })
    }
    await server.register(cookie, plugins.cookie || {})
  }
  if (plugins?.helmet) await server.register(helmet, plugins.helmet || {})

  if (plugins?.rateLimit) {
    await server.register(rateLimit, rateLimitOptions(plugins.rateLimit || {}))
    server.setNotFoundHandler(
      {
        preHandler: server.rateLimit({
          max: 30,
          timeWindow: 30000
        })
      },
      function (_req, reply) {
        reply.code(404).send()
      }
    )
  }

  server.setErrorHandler(errorHandler)

  if (plugins?.multipart) {
    // A consumer's `config/plugins.ts` entry replaces the framework's options whole, so the
    // ceilings are applied here, under whatever the consumer wrote: without them a single request
    // may carry any number of files and fields.
    const options = plugins.multipart as { limits?: Record<string, number> }
    await server.register(multipart, {
      ...options,
      limits: { fileSize: bodyLimit, files: 10, fields: 50, parts: 60, ...options.limits }
    })
  }
  if (plugins?.cors) {
    // Checked on the EFFECTIVE options, not on the framework default: a consuming project
    // that writes its own `config/plugins.ts` replaces that default whole, and the one
    // combination that must never reach production has to be caught wherever it was written.
    // The tenant header joins the allowlist where the backend reads it: without it a
    // browser console on another origin cannot even send its login. The same for the headers of
    // the upload protocol, where uploads are served.
    const uploads = decorators.transferManager?.isImplemented() === true
    const corsOptions = withTransferHeaders(withTenantHeader(plugins.cors, tenantsConfig()), uploads)
    assertCorsOptions(corsOptions, { prod: process.env.NODE_ENV === 'production' })
    await server.register(cors, corsOptions || {})
  }
  if (plugins?.compress) await server.register(compress, plugins.compress || {})
  // Static file serving (e.g. a public uploads folder in dev; behind nginx/CDN in
  // prod). Dynamically imported so consumers that don't use it needn't install it.
  // Accepts a single options object or an array of them (multiple roots/prefixes).
  if (plugins?.static) {
    const { default: fastifyStatic } = await import('@fastify/static')
    const mounts = Array.isArray(plugins.static) ? plugins.static : [plugins.static]
    for (let i = 0; i < mounts.length; i++) {
      await server.register(fastifyStatic, { decorateReply: i === 0, ...mounts[i] })
    }
  }

  // Fail fast on missing/weak signing secrets before registering JWT.
  // Missing is always fatal; weak is fatal in production, a warning otherwise.
  const prod = process.env.NODE_ENV === 'production'
  assertSecretStrength('JWT_SECRET', JWT_SECRET, { prod })
  checkStoredSecretKeys({ prod })
  // Optional: without them a package is written unsigned and no restore runs. Set, they meet the
  // same bar, because a weak one lets anybody sign a dump that runs as SQL here.
  if (process.env.PACKAGE_SIGNING_KEY) assertSecretStrength('PACKAGE_SIGNING_KEY', process.env.PACKAGE_SIGNING_KEY, { prod })
  packageKeys()
    .verifying.slice(process.env.PACKAGE_SIGNING_KEY ? 1 : 0)
    .forEach((key, i) => assertSecretStrength(`PACKAGE_VERIFY_KEYS[${i}]`, key, { prod }))

  if (log.t) log.trace(`Add JWT - expiresIn: ${JWT_EXPIRES_IN}`)
  await server.register(jwtValidator, {
    secret: JWT_SECRET,
    sign: { expiresIn: JWT_EXPIRES_IN }
  })

  // The refresh token is not a JWT: it is an opaque secret whose only meaning is a row in the
  // session registry, so there is no second namespace to register and no second signing secret
  // to keep strong. `JWT_REFRESH=false` turns renewal off, and what decides whether it is
  // available at all is the registry itself (lib/util/renewal.ts).
  //
  // `JWT_REFRESH_SECRET` and `JWT_REFRESH_EXPIRES_IN` are read here only to refuse them out
  // loud: a deployment that sets them is describing a mechanism this version does not have, and
  // silence would let it believe the session lasts what that variable says.
  if (JWT_REFRESH_SECRET || JWT_REFRESH_EXPIRES_IN !== '180d') {
    log.warn(
      'JWT_REFRESH_SECRET and JWT_REFRESH_EXPIRES_IN are ignored since 5.0: the refresh token is opaque and its ' +
        'lifetime comes from the `sessions` block (SESSION_IDLE_TTL, SESSION_ABSOLUTE_TTL). See docs/AUTHORIZATION_V5.md.'
    )
  }

  await addFastifySwagger(server)
  await addFastifyRouting(server)
  await addFastifySchedule(server)

  const schedules = await loaderSchedules.load()
  warnExportCleanupOff()
  warnExportFolderOpen()

  // `authenticators` is not a manager and is not decorated: it feeds the registry, which is.
  // `tenantLifecycles` and `noticeSources` are not managers either: each is checked here and
  // decorated as a list, and `onUserCreated` as a function or null. `handleSignals` is for the
  // end of this function.
  // An `undefined` value keeps the default: `{ ...layer, challengeDeliveryManager: maybe() }` must not
  // replace a Null Object with nothing, which every caller asks `isImplemented()` of.
  const { authenticators, tenantLifecycles, noticeSources, onUserCreated, handleSignals = true, ...given } = decorators
  const lifecycles = tenantLifecyclesOf(tenantLifecycles)
  const sources = noticeSourcesOf(noticeSources)
  if (global.config?.options?.manifest?.enabled) manifestI18n()
  if (onUserCreated !== undefined && typeof onUserCreated !== 'function') {
    throw new Error('start({ onUserCreated }): expected a function (tx, user, { origin, fields })')
  }
  const injected = Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined))

  // Decorators with Defaults (Null Object Pattern)
  const managers: Record<string, unknown> = { ...defaultManagers, ...injected }

  // Register decorators on Server instance (Dependency Injection)
  await Promise.all(
    Object.keys(managers).map(async (key) => {
      await server.decorate(key, managers[key])
    })
  )
  const authRegistry = buildAuthenticatorRegistry(authenticators ?? [])
  server.decorate('authRegistry', authRegistry)
  server.decorate('tenantLifecycles', lifecycles)
  server.decorate('noticeSources', sources)
  server.decorate('onUserCreated', onUserCreated ?? null)

  // After the injection, because a project may bring its own managers and methods: a flow this
  // build cannot run, or a policy that demands a second factor it cannot issue, is a
  // locked door with no key, and the first login is where everyone would find out.
  const flowProblems = authFlowProblems({
    flows: global.authFlows,
    registry: authRegistry,
    roles: { tenant: Object.keys(global.roles ?? {}), control: Object.keys(global.systemRoles ?? {}) },
    implemented: {
      mfa: mfaAvailable(managers.mfaManager),
      challengeDelivery: isImplemented(managers.challengeDeliveryManager),
      authFlow: isImplemented(managers.authFlowManager)
    },
    policies: { floor: floorPolicy(), control: controlPolicy() },
    oidcLibrary: listsMethod(global.authFlows, OIDC) ? await canImport(OIDC_LIBRARY) : true,
    env: process.env
  })
  if (flowProblems.length) throw new Error(flowProblems.join('\n'))
  // Read once, now that the validation has refused an empty one, and kept out of every global.
  captureDeploymentSecrets(global.authFlows, process.env)

  // Before anything writes: an instance does not serve traffic on a schema its code does not
  // match. It runs BEFORE the genesis reconciliation on purpose, because that one
  // writes into tables whose shape this check is what guarantees.
  await assertControlSchemaCurrent(server)

  // Provision/verify the admin apex before serving (single-tenant, data layer present).
  await ensureGenesisAdmin(server)

  await mountTransfer(server)

  // The emergency reset of the administrator's second factor, where the genesis puts the apex:
  // a platform identity with tenants, a user of the control container without (docs/SECURITY_MFA.md).
  await emergencyMfaReset(server)

  // The last hooks to be added, and before `ready()` and `listen()`, after which Fastify takes none.
  const runs = loaderSchedules.jobRuns()
  stopJobsFirst(server, runs)

  // --- MANIFEST DUMP (CI snapshot, decoupled from a live BE) ---
  // Opt-in via env: MANIFEST_DUMP=<path> writes the manifest to file. With
  // MANIFEST_DUMP_EXIT=true the server skips listen() and returns (pure dump command); a dump that
  // failed then ends the process with 1, or a build would go on with the file of the time before.
  const manifestDumpPath = process.env.MANIFEST_DUMP
  if (manifestDumpPath) {
    const exits = yn(process.env.MANIFEST_DUMP_EXIT, false)
    try {
      await server.ready()
      const { writeFileSync } = await import('node:fs')
      // One manifest per console plane: MANIFEST_DUMP_PLANE=control dumps the platform
      // console's, which a build cannot pull in cookie mode (no integration token on that plane).
      const plane = process.env.MANIFEST_DUMP_PLANE === 'control' ? 'control' : 'tenant'
      writeFileSync(manifestDumpPath, JSON.stringify(generateManifest(server, { plane }), null, 2))
      if (log.i) log.info(`Manifest 📄 dumped to ${manifestDumpPath}`)
    } catch (e) {
      if (log.e) log.error({ err: e }, `Manifest dump failed: ${manifestDumpPath} not written`)
      if (exits) process.exitCode = 1
    }
    if (exits) {
      // The data layer closes with the server: an open connection would keep the process alive.
      await server.close()
      return server
    }
  }
  // -------------------------------------------------

  await server
    .listen({ port, host })
    .then((address) => {
      if (log.i) {
        // Milliseconds to seconds.
        const elapsed = (new Date().getTime() - begin) / 1000
        log.info(`All stuff loaded 🟢 in ${elapsed}s`)
      }

      // The policy the auth controllers ENFORCE, read from where they read it. Two planes: the
      // deployment value is the floor, and the control plane may be stricter. A tenant's own
      // value lives in its registry row and is resolved per request.
      const floor = floorPolicy()
      const controlPlane = controlPolicy()
      const stated = controlPlane === floor ? `${floor}` : `${floor}, control plane ${controlPlane}`
      if (log.w && (floor !== MfaPolicy.OPTIONAL || controlPlane !== floor)) {
        log.warn(`Security MFA 🔑 enforced to ${stated}`)
      } else if (log.i) {
        log.info(`Security MFA 🔑 set to ${stated}`)
      }

      // `reset_external_id_on_login` rotates the subject's public identifier at every login.
      // With a session registry it is the hammer used as a routine: logging in from a phone
      // drops the session on the laptop, and it also changes an identifier that integrations may
      // have stored. The option stays, because a deployment may want exactly that, but it is
      // never a silent default nobody chose.
      if (log.w && config?.options?.reset_external_id_on_login) {
        log.warn(
          'Security 🔑 reset_external_id_on_login is on: every login closes the other sessions of that user ' +
            'and changes the externalId other systems may hold. With the session registry, /auth/sessions and ' +
            '/auth/invalidate-tokens do the same job without touching the identity.'
        )
      }

      if (log.i) {
        log.info(`Server up 🚀 at ${address}`)

        const loadSwagger = yn(process.env.SWAGGER, false)
        if (loadSwagger) {
          log.info(`Swagger ✨ available at ${address}${process.env.SWAGGER_PREFIX_URL || '/api-docs'}`)
        }
      }
    })

  loaderSchedules.start(server, schedules, runs)
  if (handleSignals) closeOnSignals(server)
  return server
}

export type {
  global,
  FastifyReply,
  FastifyRequest,
  FastifyInstance,
  AuthenticatedUser,
  AuthenticatedToken,
  Role,
  Data,
  Roles,
  Route,
  RouteConfig,
  GeneralConfig,
  ConfiguredRoute,
  UserManagement,
  TokenManagement,
  SystemUserManagement,
  // The rows those managers take and answer: a manager of one's own is written against these.
  UserRecord,
  NewUser,
  SystemUserRecord,
  NewSystemUser,
  TokenRecord,
  NewToken,
  TrackingManagement,
  // The session registry. A consumer that injects its own store implements this, and
  // a consumer that lists a user's devices reads `Session` without describing it again.
  SessionManagement,
  Session,
  SessionScope,
  SessionLookup,
  MfaManagement,
  // Composable authentication: the contract a consumer's own method implements,
  // and the ports a consumer may inject instead of the data layer's.
  Authenticator,
  AuthenticatorKind,
  AuthenticatorRegistry,
  AuthPlane,
  AuthContext,
  AuthManagers,
  AuthInput,
  AuthReturnInput,
  AuthResult,
  AuthRefusalCode,
  AuthSubject,
  AuthAction,
  ChallengeChannel,
  ChallengeDescriptor,
  EnrolmentSetup,
  StageDescriptor,
  StageOption,
  AuthFlow,
  AuthFlowLookup,
  AuthFlowExternal,
  AuthFlowManagement,
  ChallengeLimits,
  FlowChallenges,
  ChallengeRecord,
  ChallengeConsumption,
  ExternalAuthResult,
  ExternalIdentity,
  ExternalIdentityKey,
  ExternalIdentityManagement,
  IdentityProvider,
  IdentityProviderType,
  IdentityProviderWithSecret,
  IdentityProviderManagement,
  OidcProviderSettings,
  ChallengeDelivery,
  ChallengePurpose,
  DeliveryPurpose,
  ChallengeDeliveryManagement,
  AccessEvent,
  AccessLogEntry,
  AccessLogRecord,
  AccessLogManagement,
  GovernanceAction,
  GovernanceOutcome,
  GovernanceActorKind,
  ChangedField,
  ChangeRecord,
  NewChange,
  GovernanceLogEntry,
  GovernanceLogRecord,
  GovernanceLogManagement,
  SettingManagement,
  // What a project's `src/config/authFlows.ts` is typed with.
  AuthFlowsConfig,
  AuthPlaneFlows,
  AuthFlowDefinition,
  AuthStage,
  AuthFlowLimits,
  DeploymentProvider,
  ResolvedAuthFlows,
  TransferManagement,
  TransferCallback,
  JobSchedule,
  ScheduledJob,
  // The handles a route receives. A consuming project types its own service layer with
  // these — without them the only way to name `req.tenant` is `any`, and a seam typed `any`
  // is a seam where the control plane and a container are interchangeable, which is exactly
  // the confusion the two brands exist to prevent.
  ControlHandle,
  TenantHandle,
  DataHandle,
  Tenant,
  TenantPlace,
  TenantLifecycle,
  NoticePlane,
  Notice,
  NoticeSource,
  ServedNotice,
  NoticeReader,
  NoticeManagement,
  OnUserCreated,
  UserOrigin,
  PackageProfile,
  ExportedArtifact,
  JobRun,
  JobScope
} from './types/global.js'

export { MfaPolicy } from './lib/config/constants.js'

export { yn, preload, start, TranslatedError }

// The choice of container, as a function a consuming project can call.
//
// An application that writes the choice again by hand tends to write the shortest form,
// `req.tenant ?? req.control`, which is wrong: with tenancy on, a request that lost its
// context then reads the control plane instead of failing. `NoDataContextError`
// travels with it, because a consumer that catches it is catching a framework bug and not a
// bad request.
export { dataContext, NoDataContextError } from './lib/util/tenancy.js'
// A tenant's container outside a request or a job, on the same lease: the alternative a project
// would write is a connection of its own, which the provider's bound, exports and destructions miss.
export { withTenant } from './lib/util/withTenant.js'
export { generateManifest, buildManifest } from './lib/manifest/generator.js'
export { invalidateCache, cache } from './lib/util/cache.js'
export type { RouteCache, NormalizedRouteCache } from './types/global.js'
