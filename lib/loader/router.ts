/* eslint-disable @typescript-eslint/no-explicit-any */
import yn from '../util/yn.js'
import type { Role, Route, ConfiguredRoute, RouteConfig } from '../../types/global.js'
import { FastifyReply, FastifyRequest } from 'fastify'
import { normalizePatterns } from '../util/path.js'
import { normalizeRouteCache, buildCacheHooks, cacheEnabled } from '../util/cache.js'
import { isSystemRoleCode, SHARED_CAPABILITIES, SYSTEM_CAPABILITIES, SYSTEM_PREFIX } from './roles.js'
import { isTenancyEnabled } from '../util/tenancy.js'
import { globSync } from 'glob'
import path from 'path'
import { fileURLToPath, pathToFileURL } from 'url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const methods = ['GET', 'POST', 'PUT', 'DELETE', 'HEAD', 'PATCH', 'OPTIONS']

async function tryToLoadFile(fileName: string) {
  try {
    const module = await import(fileName)
    return module.default || module
  } catch (_err) {
    return null
  }
}

async function loadMiddleware(base: string, middleware: string = '') {
  const key = 'global.'
  const isGlobal = middleware.indexOf(key) > -1
  let loadedModule: any = null

  if (isGlobal) {
    const name = middleware.substring(key.length)
    const localPath = path.resolve(process.cwd() + '/src/middleware/' + name + '.ts')
    const localPathJs = path.resolve(process.cwd() + '/src/middleware/' + name + '.js')

    loadedModule = await tryToLoadFile(localPath)
    if (!loadedModule) loadedModule = await tryToLoadFile(localPathJs)

    if (!loadedModule) {
      const libPath = path.resolve(__dirname + '/../middleware/' + name + '.js')
      loadedModule = await tryToLoadFile(libPath)
    }
  } else {
    const routeMiddPath = path.resolve(base + '/middleware/' + middleware)
    loadedModule = await tryToLoadFile(routeMiddPath + '.ts')
    if (!loadedModule) loadedModule = await tryToLoadFile(routeMiddPath + '.js')
    if (!loadedModule) loadedModule = await tryToLoadFile(routeMiddPath)
  }

  if (!loadedModule) {
    log.error(`Middleware ${middleware} not loaded`)
    throw new Error(`Middleware ${middleware} not loaded`)
  }
  return loadedModule
}

async function loadMiddlewares(base: string, middlewares: string[] = []) {
  const midds: { [key: string]: any[] } = {}
  for (const m of middlewares) {
    const middleware = await loadMiddleware(base, m)
    for (const name in middleware) {
      if (!midds[name]) midds[name] = []
      midds[name].push(middleware[name])
    }
  }
  return midds
}


// Resolve a route's declared roles (Role objects or string codes) plus its optional
// capability into the final allowed-role set. Object refs are trusted; string codes and
// undefined entries that don't resolve against the `roles` catalog are collected in
// `roleErrors` for the fail-fast at load. admin is always appended (universal superuser);
// a route with neither roles nor a capability defaults to public.
function resolveRequiredRoles(
  rs: (Role | string)[],
  capability: string | undefined,
  where: string,
  roleErrors: string[],
  scope: 'tenant' | 'control' = 'tenant'
): Role[] {
  // Which catalogue the route is judged against: a control route resolves against the control
  // roles, a tenant route against the tenant ones, and the two maps never see each other's codes.
  const isControl = scope === 'control'
  // Read off globalThis, not as a bare identifier: a deployment that has not loaded the
  // control catalogue must get an empty map and a legible error, not a ReferenceError from
  // three frames down.
  const system = ((globalThis as { systemRoles?: Record<string, Role> }).systemRoles ?? {}) as Record<string, Role>
  const catalogue: Record<string, Role> = isControl ? system : roles
  const catalogueName = isControl ? 'config/systemRoles.ts' : 'config/roles.ts'
  const superuser: Role = isControl ? system['system:admin'] : roles.admin

  const declared: Role[] = []
  for (const ref of rs) {
    if (ref == null) {
      roleErrors.push(`${where} → references an undefined role`)
      continue
    }

    const code = typeof ref === 'string' ? ref : ref.code
    if (!code) {
      roleErrors.push(`${where} → a declared role has no code`)
      continue
    }

    // `public` is not a tenant identity, it is the absence of one, so it belongs to neither
    // catalogue and is allowed in both. A control plane needs it for the routes that have to
    // answer before anyone is authenticated: its own login, and a health check.
    const isPublic = code === roles.public?.code

    // docs/AUTHORIZATION_V5.md §2.1, the two refusals TypeScript cannot make: a route that
    // mixes the scopes is a hole, and it must be impossible to ship rather than logged.
    if (isControl && !isSystemRoleCode(code) && !isPublic) {
      roleErrors.push(`${where} → control route lists the tenant role '${code}'. Control routes take '${SYSTEM_PREFIX}' roles only`)
      continue
    }
    if (!isControl && isSystemRoleCode(code)) {
      roleErrors.push(`${where} → tenant route lists the control role '${code}'. A control role never grants anything inside a tenant`)
      continue
    }

    if (typeof ref === 'string') {
      const resolved = isPublic ? roles.public : catalogue[ref]
      if (resolved) declared.push(resolved)
      else roleErrors.push(`${where} → unknown role '${ref}' (not declared in ${catalogueName})`)
    } else {
      declared.push(ref as Role)
    }
  }

  if (capability) {
    // The framework's capabilities and the declared ones (lib/loader/roles.ts `loadSystem`). The
    // framework's alone where no catalogue was loaded, as for `systemRoles` above.
    const controlCapabilities: readonly string[] =
      (globalThis as { systemCapabilities?: readonly string[] }).systemCapabilities ?? SYSTEM_CAPABILITIES
    if (isControl && !controlCapabilities.includes(capability)) {
      roleErrors.push(`${where} → '${capability}' is not in the control catalogue: ${controlCapabilities.join(', ')}`)
    }
    // `manifest`, `governance-log` and `notices` are reserved by both catalogues, one per plane: see SHARED_CAPABILITIES.
    if (!isControl && controlCapabilities.includes(capability) && !SHARED_CAPABILITIES.includes(capability as never)) {
      roleErrors.push(`${where} → '${capability}' is a control capability and cannot gate a tenant route`)
    }
  }

  const capRoles: Role[] = capability
    ? Object.values(catalogue).filter((r) => Array.isArray(r.capabilities) && r.capabilities.includes(capability))
    : []
  if (capability && capRoles.length === 0 && log?.w) {
    log.warn(`Route ${where} requires capability '${capability}' held by no role: superuser only`)
  }

  const seen = new Set<string>()
  const out: Role[] = []
  for (const r of [...declared, ...capRoles]) {
    if (r?.code && !seen.has(r.code)) {
      seen.add(r.code)
      out.push(r)
    }
  }
  // A control route that declares NOTHING is superuser-only: the platform has no anonymous
  // surface to default to. Being public there is opted into, never inherited.
  if (out.length === 0 && !capability && !isControl) out.push(roles.public)
  if (superuser && !out.some((r) => r.code === superuser.code)) out.push(superuser)

  // One identity space. Without tenants there is no platform: the hook authenticates the
  // application's own users on control-scope routes too (lib/hooks/onRequest.ts,
  // `controlIdentity`), and no system user is ever created. The catalogue above resolves this
  // route against the SYSTEM roles, so its gate would ask for a role nobody can hold. Here the
  // gate is widened to the plane that actually has users, the same way the identity is: the
  // application's superuser, and the application roles that declare the same capability. With
  // tenants declared nothing changes, because there the two planes are real and must not see
  // each other.
  if (isControl && !isTenancyEnabled()) {
    const samePlane = [
      roles.admin,
      ...(capability
        ? Object.values(roles).filter((r) => Array.isArray(r?.capabilities) && r.capabilities.includes(capability))
        : [])
    ]
    for (const r of samePlane) {
      if (r?.code && !out.some((o) => o.code === r.code)) out.push(r)
    }
  }
  return out
}

export function processRoute(
  route: Route,
  index: number,
  file: string,
  dir: string,
  base: string,
  defaultConfig: any,
  authMiddlewares: string[],
  validRoutes: ConfiguredRoute[],
  integrityErrors: string[] = [],
  framework = false
): ConfiguredRoute | null {
  const errors: string[] = []
  const {
    method: methodCase,
    path: pathName = '/',
    handler,
    roles: rs = [],
    requireCapability,
    freshAuth,
    config = {} as RouteConfig,
    middlewares = [],
    rateLimit,
    cache: cacheInput
  } = route

  // Which plane the route acts on. Read before the roles are resolved, because it decides
  // WHICH CATALOGUE they are resolved against.
  //
  // On the ROUTE first, which is where docs/AUTHORIZATION_V5.md §2 puts it, then in `config`,
  // then the file default. Reading only `config` would make the documented spelling a no-op,
  // and a route that declared `scope: 'control'` would run in the tenant scope.
  const scope: 'tenant' | 'control' = ((route as { scope?: string }).scope ||
    config?.scope ||
    defaultConfig.scope ||
    'tenant') as 'tenant' | 'control'

  const requiredRoles = resolveRequiredRoles(
    rs,
    requireCapability,
    `${methodCase} ${pathName} (${handler})`,
    integrityErrors,
    scope === 'control' ? 'control' : 'tenant'
  )

  const reqAuth: boolean =
    middlewares.some((m) => authMiddlewares.includes(m)) ||
    requiredRoles.every((r) => r.code !== roles.public.code)

  if (!config?.security && reqAuth) {
    config.security = 'bearer'
  }

  const {
    title = '',
    description = '',
    enable = yn(defaultConfig.enable, true),
    deprecated = yn(defaultConfig.deprecated, false),
    tags = defaultConfig.tags,
    version = defaultConfig.version || '',
    security = defaultConfig.security,
    query,
    params,
    body,
    response,
    consumes,
    rawBody = false,
    // Audit trail behaviour for this route. What is tracked lives in
    // `config/tracking.ts`; this says what happens when the write fails, and the default
    // is strict: an untracked write on a system that promises an audit trail is worse than
    // a visible error.
    tracking
  } = config || {}

  // Which plane the route acts on, and nothing else decides it.
  //
  // `tenantContext`, the v4 spelling, is refused, not translated: a silent translation is how
  // two spellings of one decision start disagreeing. Refusing at boot rather than at the first
  // request is the point: a route that meant "the platform" and is read as "a tenant" would not
  // fail, it would answer from the wrong container.
  // `scope` is the v5 spelling (docs/AUTHORIZATION_V5.md §2): 'tenant' by default, 'control'
  // for a route that acts on the platform. It is resolved into the internal flag the hooks
  // honour, so a route that declares it actually gets it.
  const where = `${methodCase.toUpperCase()} ${pathName} (${handler}) in ${file}`
  if (config && Object.prototype.hasOwnProperty.call(config, 'tenantContext')) {
    const meant = (config as unknown as Record<string, unknown>).tenantContext === false ? 'control' : 'tenant'
    integrityErrors.push(`${where}: \`tenantContext\` is the v4 spelling. Write \`scope: '${meant}'\`.`)
  }
  if (defaultConfig && Object.prototype.hasOwnProperty.call(defaultConfig, 'tenantContext')) {
    integrityErrors.push(`${file}: \`tenantContext\` in the file-level config is the v4 spelling. Write \`scope\`.`)
  }
  // Reserved to the framework's own return routes: a route that reads its tenant from a
  // flow `state` skips the token and the resolver, and only a route whose handler checks that
  // `state` against a live flow row may do that.
  const tenantFrom = (config as { tenantFrom?: unknown } | undefined)?.tenantFrom
  if (tenantFrom !== undefined && (!framework || tenantFrom !== 'flow-state')) {
    integrityErrors.push(`${where}: \`tenantFrom\` is reserved to the framework's own routes. Remove it.`)
  }
  // Freshness is a question about the person holding a session, and a route anyone may call
  // unauthenticated has nobody to ask it of. `roles: []` plus `global.isAuthenticated` counts as
  // authenticated, as it does for the Swagger security above.
  if (freshAuth !== undefined && typeof freshAuth !== 'boolean') {
    integrityErrors.push(`${where}: \`freshAuth\` is true or false.`)
  }
  if (freshAuth === true && !reqAuth) {
    integrityErrors.push(`${where}: \`freshAuth\` on a route that needs no authentication. Require one, or remove it.`)
  }
  if (scope !== 'tenant' && scope !== 'control') {
    integrityErrors.push(`${where}: unknown scope '${scope}'. The two planes are 'tenant' (default) and 'control'.`)
  }

  // The internal flag the hooks read. It is derived here, in one place, and it is the only
  // thing downstream sees: `scope` is what a consumer writes, this is what the framework
  // runs on. The default is the safe one: a route works inside the tenant unless it says
  // otherwise.
  const tenantContext = scope !== 'control'

  const endpoint = `${dir}${pathName.replace(/\/+$/, '')}`
  const method = methodCase.toUpperCase()
  const num = index + 1
  const handlerParts = handler.split('.')

  if (enable) {
    if (!pathName.startsWith('/')) errors.push(`Error in [${file}] bad path [${pathName}] at route n. ${num}`)
    if (!methods.includes(method)) errors.push(`Error in [${file}] bad method [${method}] at route n. ${num}`)
    if (handlerParts.length !== 2) errors.push(`Error in [${file}] bad handler [${handler}] at route n. ${num}`)

    // Stored routes keep a leading slash in `path` ('/' + endpoint), so the key
    // must include it too — otherwise 'GETusers' never equals 'GET/users' and the
    // duplicate check silently never fires.
    const key = `${method}/${endpoint}${version}`
    if (validRoutes.some((r) => `${r.method}${r.path}${r.doc?.version}` === key)) {
      errors.push(`Error in [${file}] duplicated path [${pathName}] at route n. ${num}`)
    }

    if (errors.length > 0) {
      if (log.e) errors.forEach((error) => log.error(error))
    }
  }

  const toAdd = enable && errors.length === 0
  if (toAdd) {
    if (log.t)
      log.trace(
        `* Method [${method}] path ${endpoint} handler ${handler} enabled with ${
          middlewares?.length || 0
        } middlewares`
      )
  } else {
    if (log.w) log.warn(`* Method [${method}] path ${endpoint} handler ${handler} disabled. Skip.`)
  }

  if (toAdd) {
    const doc = {
      summary: title,
      description,
      deprecated,
      tags,
      version,
      security: security === 'bearer' ? [{ Bearer: [] }] : security,
      response
    } as any

    if (query) doc.querystring = query
    if (params) doc.params = params
    if (body) doc.body = body
    if (consumes) doc.consumes = consumes

    return {
      handler,
      method,
      path: '/' + endpoint,
      middlewares,
      roles: requiredRoles,
      enable,
      tenantContext,
      ...(tenantFrom === 'flow-state' && framework ? { tenantFrom: 'flow-state' as const } : {}),
      ...(freshAuth === true ? { freshAuth: true } : {}),
      rawBody,
      rateLimit,
      tracking,
      // Per-route cache (falls back to the file-level `config.cache`); the default
      // key-group is the api folder (`dir`), overridable.
      cache: normalizeRouteCache(cacheInput ?? defaultConfig?.cache, dir),
      base,
      file: path.join(base, defaultConfig.controller || 'controller', handlerParts[0]),
      func: handlerParts[1],
      doc: doc,
      // Structural hints (manifest L1): authored under `config.manifest`, taken from the
      // file-level `config` (defaultConfig) with optional per-route override.
      group: config?.manifest?.group ?? defaultConfig?.manifest?.group,
      resource: config?.manifest?.resource ?? defaultConfig?.manifest?.resource,
      // Per route only: an input hint describes one body, and a file-level default would lend it
      // to every other action of the file.
      input: config?.manifest?.input,
      exclude: config?.manifest?.exclude ?? defaultConfig?.manifest?.exclude
    }
  }

  return null
}

async function load(): Promise<ConfiguredRoute[]> {
  const validRoutes: ConfiguredRoute[] = []
  const integrityErrors: string[] = []
  const patterns = normalizePatterns(['..', 'api', '**', 'routes.{ts,js}'], ['src', 'api', '**', 'routes.{ts,js}'])
  const authMiddlewares = ['global.isAuthenticated', 'global.isAdmin']

  for (const [position, pattern] of patterns.entries()) {
    // The first pattern is the framework's own `lib/api`, the second the project's `src/api`.
    const framework = position === 0
    if (log.t) log.trace('Looking for ' + pattern)
    const files = globSync(pattern, { windowsPathsNoEscape: true })

    for (const f of files) {
      if (f.endsWith('.d.ts')) continue

      const base = path.dirname(f)
      const dir = path.basename(base)
      const file = path.join(dir, path.basename(f))

      const module = await import(f)
      const routesjs = module.default || module
      const { routes = [], config: defaultConfig = {} } = routesjs || {}

      if (log.t) log.trace(`* Add ${routes.length} routes from ${file}`)

      routes.forEach((route: Route, index: number) => {
        const configuredRoute = processRoute(
          route,
          index,
          file,
          dir,
          base,
          defaultConfig,
          authMiddlewares,
          validRoutes,
          integrityErrors,
          framework
        )
        if (configuredRoute) {
          validRoutes.push(configuredRoute)
        }
      })
    }
  }

  if (integrityErrors.length) {
    const message = `Route integrity check failed. Every route role must be declared in config/roles.ts, and every route must name a plane it acts on:\n  - ${integrityErrors.join(
      '\n  - '
    )}`
    if (log?.f) log.fatal(message)
    throw new Error(message)
  }

  return validRoutes
}

async function importController(file: string): Promise<any> {
  // A bare path and a file URL are two module keys for the same file: the loader
  // would compile the handler (and everything it imports) a second time, with its
  // own module-level state. The URL form is also the only one Windows accepts.
  try {
    return await import(pathToFileURL(file + '.js').href)
  } catch {
    try {
      return await import(pathToFileURL(file + '.ts').href)
    } catch {
      return await import(pathToFileURL(file).href)
    }
  }
}

export function controllerHandler(file: string, func: string, handler: string) {
  // The module is imported on the first request and kept. Node caches it either way, but every
  // import() still pays the URL conversion and the loader's resolution, a large share of the CPU
  // of a route that does no I/O. A failed import is not kept, so the next request tries again.
  // The namespace is kept rather than the function, so a reassigned export is still seen.
  let module: any = null

  return async function (req: FastifyRequest, reply: FastifyReply) {
    if (!module) {
      try {
        module = await importController(file)
      } catch (err) {
        if (log.e) log.error(`Cannot load module ${file}: ${err}`)
        return reply.code(500).send(`Invalid handler module ${handler}`)
      }
    }

    if (!module || typeof module[func] !== 'function') {
      if (log.e) log.error(`Method ${func} not found in ${file}`)
      return reply.code(500).send(`Invalid handler method ${handler}`)
    }

    // Fastify reads a sync handler returning undefined as "the handler answers through
    // reply.send()", and waits. This wrapper is async, so the same undefined would arrive as a
    // resolved promise, which Fastify reads as "send nothing now": that second send overtakes
    // the first while async preSerialization hooks are still running, and every request logs
    // ERR_HTTP_HEADERS_SENT. Handing back the reply, a thenable settled when the response
    // ends, keeps the sync contract. An async controller that sends must still `return reply`.
    const result = module[func](req, reply)
    if (result === undefined) return reply
    return await result
  }
}

async function applyRoutes(server: any, routes: ConfiguredRoute[]): Promise<void> {
  if (!routes || routes.length === 0) {
    if (log.w) log.warn('No routes to apply to server')
    return
  }

  if (log.t) log.trace(`Apply ${routes.length} routes to server with pid ${process.pid}`)

  let countRoutes = 0
  for (const route of routes) {
    if (route?.enable) {
      const { handler, method, path, middlewares, roles, rawBody, rateLimit, base, file, func, doc, tenantContext, tenantFrom, freshAuth, cache, tracking } =
        route

      if (log.d) log.debug(`* Add path ${method} ${path} on handle ${handler}`)
      const midds = await loadMiddlewares(base, middlewares)

      // Attach the cache read (preHandler, runs after auth) and write (onSend)
      // hooks only when the route opts in — no overhead on uncached routes.
      const cacheHooks = cache && (cache.enabled || cache.invalidates?.length) ? buildCacheHooks(cache) : null

      // Courtesy log at wiring time: describe each cache-declaring route, and warn
      // when a route opts in while the global master switch is off (hooks are inert).
      if (cacheHooks) {
        if (!cacheEnabled()) {
          if (log.w)
            log.warn(
              `Cache 🧊 route ${method} ${path} declares cache/invalidation but global cache is disabled (options.cache.enabled) — inert`
            )
        } else if (log.d) {
          const parts: string[] = []
          if (cache?.enabled) parts.push(`read+write ttl ${cache.ttl ?? 'default'}s keyGroup '${cache.keyGroup}'`)
          if (cache?.invalidates?.length) parts.push(`invalidates [${cache.invalidates.join(', ')}]`)
          log.debug(`Cache 🧊 route ${method} ${path} — ${parts.join(', ')}`)
        }
      }

      const routeDef: any = {
        method: method,
        path: path,
        schema: doc,
        ...midds,
        config: {
          requiredRoles: roles || [],
          rawBody: rawBody || false,
          rateLimit: rateLimit || undefined,
          tenantContext: tenantContext,
          tenantFrom: tenantFrom || undefined,
          freshAuth: freshAuth === true || undefined,
          cache: cache || undefined,
          tracking: tracking || undefined
        },
        handler: controllerHandler(file, func, handler)
      }

      if (cacheHooks?.preHandler) {
        // The cache is read after the route's own middlewares: one of them may refuse the caller,
        // and an answer already kept must not get past it.
        routeDef.preHandler = [...((midds as any).preHandler || []), cacheHooks.preHandler]
      }
      if (cacheHooks?.onSend) routeDef.onSend = cacheHooks.onSend

      server.route(routeDef)

      countRoutes++
    }
  }

  if (log.i) log.info(`Routes loaded: ${countRoutes}`)
}

export async function apply(server: any): Promise<void> {
  const routes = await load()
  // Expose the mounted routes (enabled + valid) for introspection — e.g. the admin
  // manifest generator. Read-only by convention; rebuilt on every apply().
  global.routes = routes
  return await applyRoutes(server, routes)
}
