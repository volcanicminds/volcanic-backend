import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { ControlHandle, DataProvider, Tenant, TenantManagement } from '../../types/global.js'
import { isTenancyEnabled, tenantsConfig } from '../util/tenancy.js'
import { declaredTenant } from '../util/tenantResolution.js'
import { migrationChanged, migrationChecks, migrationsOf, schemaProblem, type SchemaVersionPort } from './schemaVersion.js'
import { credentialOf } from '../util/credential.js'
import { parseFlowState } from '../util/flowCredential.js'
import { httpError } from '../util/httpError.js'
import { withoutQuery } from '../util/logger.js'
import { enterTenant, registerRequestContext } from '../util/requestContext.js'

//
// The data context of a request: what it gets, and when it gives it back.
//
// A request never switches a database session: the container is chosen by qualifying the
// tables, so nothing is left behind to clean up and the order in which the hooks run is not a
// security property. A session switched with `SET search_path` would go back into the pool
// still pointing at the tenant. What remains is bookkeeping, the lease on the container, and it
// has exactly ONE address, `release()` below.
//
// The lease goes back when two things are true, in whichever order they become so:
//   - the response is over: written, or cut by a client that left;
//   - the work is over: from the opening of the scope, through the hooks, to the settling of the
//     handler. A client that leaves stops neither, and an export or a destruction that finds the
//     container free under a running handler copies or drops half of what it writes.
// Whatever ends one of the two calls `release()`, which acts on the call that finds both. A handler
// that never settles keeps its lease, and whoever must work alone on the container answers that it
// is busy.
//
// Which tenant a request belongs to is decided below: the token first, the resolver only for a
// request that carries no token.
//
const providerOf = (server: FastifyInstance): DataProvider | undefined =>
  (server as unknown as Record<string, DataProvider | undefined>)['provider']

/** How far a request is, for its lease. */
interface Progress {
  responseOver: boolean
  workOver: boolean
  handlerStarted: boolean
  /** The body is being read: a client that leaves now takes the request no further. */
  awaitsBody: boolean
  /** Why the response ended early, for the data layer. */
  error?: Error
}

const progressOf = new WeakMap<FastifyRequest, Progress>()

/**
 * The one place a request's data scope is given back, once its response and its work are both over.
 *
 * The flag is set here, synchronously, before anything is awaited: the end of the response and the
 * end of the work can both reach this line, and whichever arrives first must make the other a
 * no-op. It is the core's alone: a data layer that set or read it would take a first release for a
 * second one, and give nothing back.
 */
async function release(req: FastifyRequest): Promise<void> {
  const scope = req.dataScope
  const progress = progressOf.get(req)
  if (!scope || scope.released || !progress?.responseOver || !progress.workOver) return
  scope.released = true
  try {
    await providerOf(req.server)?.releaseRequestScope(scope, progress.error)
  } catch (e) {
    // A failed release must not turn into a failed response: the response is already sent.
    // It must not be silent either, because a container that is never given back is how a
    // pool runs dry.
    if (log.e) log.error(`Data context: release failed for request ${scope.requestId}: ${(e as Error)?.message}`)
  }
}

/** The answer to a handler that would start on a scope already given back. Nobody is there to read it. */
class RequestAbandonedError extends Error {
  readonly statusCode = 400
  readonly code = 'REQUEST_ABANDONED'
  constructor() {
    super('The client left before its request was whole')
    this.name = 'RequestAbandonedError'
  }
}

/**
 * Runs the handler of a request, and holds the request's lease until it settles.
 *
 * Whatever mounts a route that works on a container runs its handler through here: the lease of a
 * handler that nobody follows goes back with the answer it sends, whatever it still does after.
 * A sync handler that returns undefined answers through `reply.send()`, so it settles at once and
 * its work counts as over with its response.
 */
export async function whileHandling<T>(req: FastifyRequest, handle: () => T | Promise<T>): Promise<T> {
  const progress = progressOf.get(req)
  if (!progress) return await handle()
  // A route that reads its body in the handler would wait there for the rest of a body that is cut.
  if (progress.responseOver && !req.raw.complete) {
    progress.workOver = true
    await release(req)
  }
  if (req.dataScope?.released) throw new RequestAbandonedError()
  progress.handlerStarted = true
  progress.workOver = false
  try {
    return await handle()
  } finally {
    progress.workOver = true
    await release(req)
  }
}

export async function apply(server: FastifyInstance) {
  // First, so that the hooks below, the release included, log and trace inside it.
  if (isTenancyEnabled()) registerRequestContext(server)

  // The provider is looked up per request, not here: the data layer is decorated onto the
  // server AFTER the routes are loaded (index.ts), so reading it now would capture nothing
  // and silently leave every request without a control plane.
  //
  // The control plane is available to every request, tenants or not: it is where the
  // registry and the system users live, and a `scope: 'control'` route needs it even in a
  // deployment that has tenants (docs/AUTHORIZATION_V5.md §2).
  server.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    const provider = providerOf(req.server)
    if (!provider) return

    const progress: Progress = { responseOver: false, workOver: false, handlerStarted: false, awaitsBody: false }
    progressOf.set(req, progress)
    req.dataScope = { requestId: String(req.id) }

    // A client that goes away before the response is written: Fastify may never run `onResponse`,
    // and goes on with the hooks and the handler as if nobody had left. The error tells the data
    // layer that whatever it is handed back was interrupted and must not be handed out again.
    // Listening before the first await: a client can leave during any of them.
    reply.raw.on('close', () => {
      if (reply.raw.writableFinished) return
      progress.responseOver = true
      progress.error = new Error('Client aborted the request')
      // No handler follows a reply that a hook has sent or hijacked, nor a body still being read.
      if (!progress.handlerStarted && (reply.sent || progress.awaitsBody)) progress.workOver = true
      void release(req)
    })

    req.control = (await provider.control()) as ControlHandle
  })

  // Past the hooks that need no body. Once a client has left, its body cannot be read, even one that
  // had arrived whole: Node destroys the stream, and Fastify would wait on it for good. So the
  // request ends here.
  server.addHook('preParsing', (req: FastifyRequest, _reply, _payload, done) => {
    const progress = progressOf.get(req)
    if (progress) {
      progress.awaitsBody = true
      if (progress.responseOver) {
        progress.workOver = true
        void release(req)
        return done(new RequestAbandonedError())
      }
    }
    done()
  })

  // The body is read, or left to the handler: from here the hooks go on by themselves, whether the
  // client is there or not, and what they do is work on the container.
  server.addHook('preValidation', (req: FastifyRequest, _reply, done) => {
    const progress = progressOf.get(req)
    if (progress) progress.awaitsBody = false
    done()
  })

  // An answer sent while no handler has started comes from a hook, and no handler follows it.
  server.addHook('onSend', (req: FastifyRequest, _reply, _payload, done) => {
    const progress = progressOf.get(req)
    if (progress && !progress.handlerStarted) {
      progress.workOver = true
      void release(req)
    }
    done()
  })

  server.addHook('onResponse', async (req: FastifyRequest) => {
    const progress = progressOf.get(req)
    if (!progress) return
    progress.responseOver = true
    if (!progress.handlerStarted) progress.workOver = true
    await release(req)
  })

  if (!isTenancyEnabled()) {
    if (log.i) log.info('Tenancy: single tenant (no `tenants` block declared)')
    return
  }

  const tenants = tenantsConfig()
  if (log.i) log.info(`Tenancy: 🟢 ${tenants?.strategy} on ${tenants?.engine}`)

  server.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    const cfg = (req.routeOptions?.config as { tenantContext?: boolean; tenantFrom?: string }) || {}
    // Only routes the framework's router registered carry this flag. Everything else, the
    // Swagger UI, static mounts, a 404, never reaches the data layer, and refusing it here
    // would be answering a question nobody asked.
    if (typeof cfg.tenantContext !== 'boolean') return
    if (cfg.tenantContext === false) return

    // Fail-closed: tenancy declared and no manager able to serve it means the request cannot
    // be isolated, so it is refused. It is never served on a shared context: that is what
    // "no implicit fallback to the global context" means.
    const tm = server['tenantManager'] as TenantManagement
    if (!tm || !tm.isImplemented() || !req.control) {
      if (log.e) log.error('Tenancy: declared but no tenant manager is implemented, refusing the request')
      return reply
        .code(503)
        .send(httpError(503, 'Tenancy is declared but the data layer cannot resolve tenants', 'TENANCY_NOT_AVAILABLE'))
    }

    const declared = declaredTenant(req, tenants)
    const claimed = claimedTenant(req)

    if (claimed === CONTROL_TOKEN) {
      // A control token has no `tid` by design (docs/AUTHORIZATION_V5.md §5). It is not a
      // request missing its tenant, it is a request on the wrong plane, and saying so is
      // worth more than a generic 400.
      return reply.code(403).send(httpError(403, 'A control token cannot act inside a tenant', 'SCOPE_MISMATCH'))
    }
    if (claimed === UNTENANTED_TOKEN) {
      // Every token the framework signs inside a tenant carries `tid`, an integration token too.
      // One without it was signed where there were no tenants: the header next to it would be
      // the only thing naming the tenant, and a header is never believed over a token
      // (docs/AUTHORIZATION_V5.md §5).
      return reply.code(401).send(httpError(401, 'This token names no tenant', 'TOKEN_TENANT_MISSING'))
    }

    let tenant: Tenant | null = null

    if (cfg.tenantFrom === 'flow-state') {
      // A return from a provider: a navigation that carries no token and, with the
      // header resolver, no header. The container is the one the flow `state` routes to, an address
      // the handler then checks against a live row; a tenant the request declares or proves may
      // only agree with it. The query string names a flow here, never a tenant to believe.
      const routing = stateRouting(req)
      if (!routing) return reply.code(400).send(httpError(400, 'This return carries no flow state', 'FLOW_REQUIRED'))
      tenant = await tm.getTenant(req.control, routing)
      if ((declared && tenant?.slug !== declared) || (claimed && claimed !== routing)) {
        if (log.w) log.warn(`Tenancy: the flow state and the request name different tenants on ${withoutQuery(req.url)}`)
        return reply.code(403).send(httpError(403, 'The flow does not belong to the declared tenant', 'TENANT_MISMATCH'))
      }
    } else if (claimed) {
      // The token decides. The header, when present, may only agree with it: the answer is
      // the same whether the declared tenant exists, is another one, or does not exist at
      // all, so a mismatch reveals nothing about the registry.
      if (declared) {
        const named = await tm.getTenantBySlug(req.control, declared)
        if (!named || named.id !== claimed) {
          if (log.w) log.warn(`Tenancy: token and ${tenants?.resolver ?? 'header'} name different tenants on ${withoutQuery(req.url)}`)
          return reply.code(403).send(httpError(403, 'The token does not belong to the declared tenant', 'TENANT_MISMATCH'))
        }
        tenant = named
      } else {
        tenant = await tm.getTenant(req.control, claimed)
      }
    } else if (declared) {
      // No token: login and public routes, the only ones where the tenant cannot come from
      // a credential (docs/API_V5.md §2.2).
      tenant = await tm.getTenantBySlug(req.control, declared)
    } else {
      return reply.code(400).send(httpError(400, 'No tenant was declared for this request', 'TENANT_REQUIRED'))
    }

    // Unknown and suspended answer the same 404: 403 would confirm that a tenant exists,
    // which turns the registry into something probable from outside (docs/API_V5.md §8).
    if (!tenant || tenant.status !== 'active') {
      return reply.code(404).send(httpError(404, 'Not found', 'TENANT_NOT_FOUND'))
    }

    // A container whose schema is behind the code is refused here, one container at a time.
    // Not at boot: on a fleet, one tenant left behind must not take the other nine
    // hundred down with it, and the operator finds out from a request that names the tenant
    // rather than from a process that will not start.
    const behind = await containerBehind(req, tenant)
    if (behind) {
      if (log.e) log.error(`Schema 🧱 ${tenant.slug} ${behind}`)
      return reply
        .code(503)
        .send(httpError(503, 'This tenant is being upgraded and cannot be served right now', 'SCHEMA_BEHIND'))
    }

    req.tenantInfo = tenant
    enterTenant(req, tenant.id)
    await openTenantContext(req, tenant)
  })
}

/**
 * Containers already seen with nothing to apply, per data layer.
 *
 * Only the GOOD answer is remembered, and that asymmetry is the whole design: a container
 * cannot move backwards without a restore, which is an operational event and a restart; a
 * container that is behind is checked again on its next request, so migrating it takes effect
 * immediately instead of after a deploy. Bounded by the number of tenants, which is bounded
 * by the registry.
 */
const current = new WeakMap<SchemaVersionPort, Set<string>>()

/** What keeps this tenant from being served, for the log, or null. */
async function containerBehind(req: FastifyRequest, tenant: Tenant): Promise<string | null> {
  if (!migrationChecks().onResolve) return null

  const migrations = migrationsOf(req.server)
  if (!migrations?.pending) return null

  const seen = current.get(migrations) ?? new Set<string>()
  current.set(migrations, seen)
  if (seen.has(tenant.id)) return null

  try {
    const behind = await schemaProblem(migrations, { tenantId: tenant.id, locator: tenant.locator })
    if (!behind) seen.add(tenant.id)
    return behind
  } catch (error) {
    // Its schema is not the one of this code, and it is alone in that: the others keep being served.
    if (migrationChanged(error)) return `does not match this code. ${(error as Error).message}`
    throw error
  }
}

/** The routing of the `state` a return carries, under the parameter name its method declares. */
function stateRouting(req: FastifyRequest): string | undefined {
  const method = (req.params as { method?: unknown } | undefined)?.method
  const authenticator = typeof method === 'string' ? req.server.authRegistry?.get('tenant', method) : undefined
  const query = (req.query ?? {}) as Record<string, unknown>
  return parseFlowState(query[authenticator?.stateParam ?? 'state'])?.routing
}

/** A control token declares its plane and carries no tenant: it is not a missing `tid`. */
const CONTROL_TOKEN = Symbol('control-token')
/** A tenant-plane token that verified and carries no `tid`. */
const UNTENANTED_TOKEN = Symbol('untenanted-token')

/**
 * The tenant the request PROVES, taken from a token whose signature verified.
 *
 * The core reads the token, not the data layer: the data layer receives an identifier and
 * knows nothing about JWTs, which keeps the boundary `dependency-cruiser` enforces without
 * creating a second opinion on whether a token is valid.
 *
 * A token that does not verify yields nothing, on purpose. The authentication hook runs
 * right after this one and answers 401 for any route that is not public; on a public route
 * the request then behaves exactly as an anonymous one, which is what it is. Refusing here
 * instead would give a garbage token a different meaning from no token at all.
 */
function claimedTenant(req: FastifyRequest): string | typeof CONTROL_TOKEN | typeof UNTENANTED_TOKEN | undefined {
  const raw = credentialOf(req, 'tenant')?.token
  if (!raw) return undefined

  try {
    const data = req.server.jwt.verify(raw) as { tid?: string; scp?: string }
    if (data?.scp === 'control') return CONTROL_TOKEN
    return typeof data?.tid === 'string' && data.tid ? data.tid : UNTENANTED_TOKEN
  } catch {
    return undefined
  }
}

/**
 * Puts a request inside a tenant's container, once resolution has said which one.
 *
 * The scope travels with the call so the data layer knows WHO is holding the container: it
 * is what the LRU consults before closing one, and what `release()` gives back. Nothing is
 * written to the connection, so there is no matching "leave the container" step, and that
 * absence is the point. The row is the one resolution read from the registry, so
 * the provider opens it without reading it again.
 */
export async function openTenantContext(req: FastifyRequest, tenant: Tenant): Promise<void> {
  const provider = providerOf(req.server)
  if (!provider) throw new Error('No data layer is loaded: a tenant context cannot be opened')
  const scope = req.dataScope
  if (!scope) throw new Error('The request has no data scope: nothing would give the tenant container back')
  // A container taken on a scope already given back would be held for good.
  if (scope.released) throw new RequestAbandonedError()
  req.tenant = await provider.tenant(tenant, scope)
}
