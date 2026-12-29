import { FastifyReply, FastifyRequest } from 'fastify'
import type {
  ChallengeDeliveryManagement,
  ControlHandle,
  DataHandle,
  DataProvider,
  DestructionManagement,
  DestructionRequest,
  IdentityProviderManagement,
  ImpersonationManagement,
  MfaManagement,
  SystemUserManagement,
  Tenant,
  TenantLifecycle,
  TenantManagement,
  TenantPlace,
  TransferManagement,
  UserManagement
} from '../../../../types/global.js'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { httpError } from '../../../util/httpError.js'
import { checkTenantPolicy, demandsEnrolment, mfaAvailable, type PolicyVerdict } from '../../../util/mfaPolicy.js'
import { checkTenantOverride } from '../../../auth/accountCreation.js'
import { absoluteStep, isReplay } from '../../../util/mfaCounter.js'
import { envInt } from '../../../util/env.js'
import { isEmail, passwordRefusal } from '../../../util/regexp.js'
import { createUserWith } from '../../../util/userCreation.js'
import { ENROLMENT_METHOD, floorEnrollable, isImplemented } from '../../../auth/validate.js'
import { maskEmail, newCode } from '../../../auth/authenticators/emailOtp.js'
import { accessCookieOf, clearAccessCookie, clearRefreshCookie, isCookieMode, setAccessCookie } from '../../../util/credential.js'
import { assertGovernanceLog, failureOf, fieldNames, governed, settle, type Unattended } from '../../../util/governance.js'
import {
  createInPackages,
  destroyInPackages,
  restoreInPackages,
  undoPackages,
  unpackInPackages,
  unrestorable
} from '../../../util/tenantLifecycle.js'
import { openPackage, packageDir, packageKeys, verifyEnvelope } from '../../../util/tenantPackage.js'
import {
  exportPackage,
  exportTenant,
  lifecyclesOf,
  listPackages,
  migrationsOf,
  providerOf,
  refuseDestroyed,
  refusePackage,
  sendPackage,
  type ContainerPreview,
  type ContainerProvider,
  type ExportedPackage
} from '../../../util/tenantExport.js'
import { LOCATOR_PATTERN, isUsableSlug, locatorFor } from '../../../util/tenantLocator.js'
import {
  canWorkAlone,
  lifecycleLock,
  outOfService,
  refuseBusy,
  refuseInTransit,
  type AloneProvider,
  type Held
} from '../../../util/tenantTransit.js'
import { ownedInTenant } from '../../../loader/transfer.js'

//
// The tenant registry. Control scope: these routes act on the platform, never inside a
// customer's container (docs/API_V5.md §6).
//
// What these routes never do:
//   - read the registry through `global.connection.getRepository(...)`, i.e. whatever
//     connection the pool hands over: a poisoned `search_path` could make `GET /tenants`
//     list a table copied inside a tenant's schema;
//   - open a QueryRunner, point it at another tenant and release it without a reset;
//   - decide who is a platform administrator with `req.user?.tenantId === 'system'`, a
//     comparison against a field the entity does not have.
//
// Impersonation writes its record before the token exists, expires in half an hour, and can
// be revoked. See `impersonate` at the bottom of this file.
//
const managerOf = (req: FastifyRequest): TenantManagement => req.server['tenantManager']

/** The registry lives in the control plane, and nowhere else. */
const control = (req: FastifyRequest): ControlHandle => req.control as ControlHandle

/** The platform identity the destruction routes act for (`req.systemUser`). */
interface Operator {
  id: string
  externalId?: string | null
  email?: string
  mfaEnabled?: boolean
  mfaLastUsedCounter?: number | null
}

/**
 * Runs `fn` alone among what takes a tenant out of service or brings it back, or answers null when
 * such an operation is running. A provider without locks has none of them.
 */
async function underLifecycleLock<T>(req: FastifyRequest, tenantId: unknown, fn: () => Promise<T>): Promise<T | null> {
  const provider = providerOf(req)
  return provider?.withLock ? await provider.withLock(lifecycleLock(String(tenantId)), fn) : await fn()
}

function unavailable(req: FastifyRequest, reply: FastifyReply): boolean {
  const tm = managerOf(req)
  if (tm?.isImplemented?.() && req.control) return false
  reply.status(503).send(httpError(503, 'Tenant registry is not available in this build', 'TENANCY_NOT_AVAILABLE'))
  return true
}

/**
 * The 400 of a declared container name this deployment does not take (lib/util/tenantLocator.ts):
 * one that is not a lowercase identifier, or that the data layer reserves.
 */
function refuseLocator(reply: FastifyReply, provider: ContainerProvider | undefined, declared: string) {
  if (!declared) return null
  const reason = new RegExp(LOCATOR_PATTERN).test(declared)
    ? provider?.locatorRefusal?.(declared)
    : 'it must start with a lowercase letter or an underscore, and hold only those and digits'
  if (!reason) return null
  return reply.status(400).send(httpError(400, `The container name is not allowed: ${reason}`, 'TENANT_LOCATOR_INVALID'))
}

/**
 * The 409 of a package whose functions name the container it was made from, restored under another
 * locator: they would read and write in that container, a tenant of its own. The export wrote their
 * names (`PackagedDump.boundFunctions`); a manifest without the list says nothing about them, and is
 * refused as well. Under the same locator the names are right.
 */
function refuseBoundFunctions(reply: FastifyReply, { manifest, envelope }: Awaited<ReturnType<typeof openPackage>>, locator: string) {
  const from = envelope.tenant?.locator
  if (locator === from) return null
  const bound = manifest.dump.boundFunctions
  if (Array.isArray(bound) && !bound.length) return null
  const which = Array.isArray(bound)
    ? `These functions of the package name the container it was made from, '${from}': ${bound.join(', ')}`
    : `The package does not say which of its functions name the container it was made from, '${from}'`
  const message = `${which}. Under '${locator}' they would write into that one: restore it under '${from}', or rewrite them and export again`
  return reply.status(409).send(httpError(409, message, 'RESTORE_LOCATOR_BOUND'))
}

export async function list(req: FastifyRequest, reply: FastifyReply) {
  if (unavailable(req, reply)) return

  // The records in the body and the pagination in the headers, like every other list route
  // of the framework (`/users`, `/token`). The response schema declares an array: sending the
  // whole `{ headers, records }` object makes the serializer refuse it, and the route answers
  // 500 whatever the registry contains.
  const { headers, records } = await managerOf(req).listTenants(control(req), req.data())
  return reply.type('application/json').headers(headers as never).send(records)
}

export async function findOne(req: FastifyRequest, reply: FastifyReply) {
  if (unavailable(req, reply)) return

  const { id } = req.parameters()
  const tenant = await managerOf(req).getTenant(control(req), id)
  if (!tenant) return reply.status(404).send()
  return reply.send(tenant)
}

/**
 * Provisioning (docs/API_V5.md §6.1).
 *
 * The order is the task. A registry row written first, before a build that fails, is left
 * pointing at a container that does not work, and the next request resolves a tenant into
 * nothing. Here the row is written LAST, so it exists only for a tenant that is finished:
 * container created, schema migrated, administrator seeded and able to log in.
 *
 * If anything fails before that, the container is dropped and no row is written. Dropping is
 * safe precisely because we are before the row: what we remove is a schema created seconds
 * ago that nothing points at and that has never held a customer's data.
 */
/**
 * The ways a tenant's MFA policy is refused: weaker than the deployment floor, or
 * demanding a second factor this build cannot issue or cannot enrol anyone in, which would lock that
 * customer's users out at their next login. Shared by creation and update, so the two cannot drift.
 */
/**
 * The set of account creation modes of this tenant alone, which replaces the global one.
 * Refused when it is written, as the MFA policy is; stored in the order of the modes, so what an
 * operator reads back is what applies.
 */
function refuseAccountCreation(reply: FastifyReply, config: unknown) {
  if (!config || typeof config !== 'object') return null
  const bag = config as Record<string, unknown>
  const verdict = checkTenantOverride(bag.account_creation)
  if (!verdict.ok) return reply.status(400).send(httpError(400, `account_creation is not valid: ${verdict.message}`, 'ACCOUNT_CREATION_INVALID'))
  if (verdict.value) bag.account_creation = verdict.value
  return null
}

function refusePolicy(req: FastifyRequest, reply: FastifyReply, verdict: PolicyVerdict) {
  if (!verdict.ok) return reply.status(400).send(httpError(400, verdict.message, verdict.code))
  if (verdict.policy && demandsEnrolment(verdict.policy) && !mfaAvailable(req.server['mfaManager'])) {
    return reply
      .status(503)
      .send(httpError(503, 'This build has no MFA manager: that policy would lock this tenant out', 'MFA_NOT_AVAILABLE'))
  }
  // The floor puts a second step in every login of that tenant, and a step needs the flow store.
  if (verdict.policy && demandsEnrolment(verdict.policy) && !isImplemented(req.server['authFlowManager'])) {
    return reply
      .status(503)
      .send(httpError(503, 'This build keeps no authentication flows: that policy would lock this tenant out', 'AUTH_FLOW_NOT_AVAILABLE'))
  }
  if (verdict.policy && !floorEnrollable(verdict.policy, req.server.authRegistry, 'tenant')) {
    return reply
      .status(503)
      .send(
        httpError(
          503,
          `This build has no '${ENROLMENT_METHOD}' authenticator on the tenant plane: a user with no factor could not enrol, and that policy would lock them out`,
          'MFA_POLICY_UNSUPPORTED'
        )
      )
  }
  return null
}

export async function create(req: FastifyRequest, reply: FastifyReply) {
  if (unavailable(req, reply)) return

  const data = req.bodyData()
  const declared = String(data.locator ?? '')

  // A tenant may only tighten the deployment's MFA policy. A weaker one is refused here
  // rather than stored and ignored at read time: a value an operator can read back is a value they
  // believe applies.
  const policy = checkTenantPolicy((data.config as Record<string, unknown> | undefined)?.mfa_policy)
  const policyRefusal = refusePolicy(req, reply, policy)
  if (policyRefusal) return policyRefusal
  const creationRefusal = refuseAccountCreation(reply, data.config)
  if (creationRefusal) return creationRefusal

  const locatorRefused = refuseLocator(reply, providerOf(req), declared)
  if (locatorRefused) return locatorRefused

  const locator = declared || locatorFor(String(data.slug))
  const admin = data.admin ?? {}
  const refused = isEmail(admin.email) ? passwordRefusal(admin.password, 'admin.password') : 'admin.email is not a valid address'
  if (refused) return reply.status(400).send(httpError(400, refused))

  const existing = await managerOf(req).getTenantBySlug(control(req), String(data.slug))
  if (existing) {
    return reply.status(409).send(httpError(409, 'A tenant with that slug already exists', 'TENANT_EXISTS'))
  }
  // Before a container is built: the row that records the creation is written last, and a build
  // with no log to record it in would be undone anyway.
  assertGovernanceLog(req)

  const provider = providerOf(req)
  const migrations = migrationsOf(req)
  if (!provider?.createContainer || !migrations?.apply) {
    return reply.status(503).send(httpError(503, 'The data layer cannot provision containers', 'TENANCY_NOT_AVAILABLE'))
  }
  // The deployment decides how containers are kept; a row that declared another strategy would
  // describe a container that does not exist in that shape.
  const strategy = provider.strategy
  if (data.strategy !== undefined && data.strategy !== strategy) {
    return reply
      .status(400)
      .send(httpError(400, `This deployment keeps tenants with the '${strategy}' strategy`, 'TENANT_STRATEGY_MISMATCH'))
  }

  // The tenant has no identity yet: the registry assigns it when the row is written, which
  // is last. Until then the container is addressed by its locator, which is the only thing
  // that has to be true for the schema to be built and migrated.
  const slug = String(data.slug)
  const draft = { id: locator, locator, slug }
  const place: TenantPlace = { slug, locator, strategy }
  const started: TenantLifecycle[] = []
  let built = false

  try {
    // A container already there may be another tenant's: a slug check does not exclude it, since
    // two slugs can sanitise to one locator. Refused before anything is built, so the undo below
    // never drops what this request did not create.
    if (!(await provider.createContainer({ ...data, ...draft } as never))) {
      return reply.status(409).send(httpError(409, 'The container for this tenant already exists', 'TENANT_LOCATOR_TAKEN'))
    }
    built = true

    // The schema comes from the migrations, never from entity metadata: a container built by
    // synchronising a schema has no version, and a container with no version cannot be
    // migrated later. A truthy `tenantId` is what selects the tenant set.
    const schemaVersion = await migrations.apply({ tenantId: draft.id, locator })

    await provider.withContainer(locator, draft.id, async (container) => {
      const users = req.server['userManager'] as UserManagement
      await createUserWith(
        req.server.onUserCreated,
        users,
        container as never,
        {
          email: admin.email,
          password: admin.password,
          roles: [global.roles?.admin?.code || 'admin'],
          // TRUE by default on this route: login refuses unconfirmed users, and a tenant whose
          // administrator cannot log in is not provisioned, it is broken.
          confirmed: admin.adminConfirmed !== false,
          // The sovereign of ITS container, written into the row. Each tenant has its
          // own founder and inherits nobody else's.
          isFounder: true
        },
        'tenant'
      )

      // The packages build their part last before the row, on a container that is already whole.
      await createInPackages(lifecyclesOf(req), place, container, started)
    })

    const created = await governed(
      req,
      (tx) => managerOf(req).createTenant(tx, { ...data, strategy, locator, schemaVersion }),
      (row) => ({ action: 'tenant.created', tenantId: row.id, detail: { schemaVersion } })
    )

    if (log.i) log.info(`Tenant ${created.slug} provisioned in ${locator} at ${schemaVersion}`)
    return reply.code(201).send(created)
  } catch (error) {
    // Before the container: a package may keep its part outside it, where the drop does not reach.
    for (const failure of await undoPackages(started, place)) {
      if (log.e) log.error(`Tenant ${slug}: left behind after a failed creation: ${failure}`)
    }
    if (built) {
      try {
        await provider.dropContainer(locator)
      } catch (cleanup) {
        // Said out loud: a container left behind by a failed provisioning is an orphan
        // nothing points at, and the operator has to know it is there.
        if (log.e) log.error(`Tenant ${slug}: could not remove the container ${locator} after a failed creation: ${(cleanup as Error)?.message}`)
      }
    }
    if (log.e) log.error(`Tenant ${slug}: provisioning failed, no registry row was written: ${(error as Error)?.message}`)
    throw error
  }
}

export async function update(req: FastifyRequest, reply: FastifyReply) {
  if (unavailable(req, reply)) return

  const { id } = req.parameters()
  // The body alone: `data()` adds the query string, which no schema of this route has checked.
  const { name, config } = req.bodyData()
  const patch = { name, config }

  // Same rule as on creation: the policy of a tenant may tighten the deployment's, never loosen it.
  const policy = checkTenantPolicy((patch.config as Record<string, unknown> | undefined)?.mfa_policy)
  const policyRefusal = refusePolicy(req, reply, policy)
  if (policyRefusal) return policyRefusal
  const creationRefusal = refuseAccountCreation(reply, patch.config)
  if (creationRefusal) return creationRefusal

  const tenant = await governed(
    req,
    (tx) => managerOf(req).updateTenant(tx, id, patch),
    (row) => row && { action: 'tenant.updated', tenantId: row.id, detail: { requested: fieldNames(patch) } }
  )
  if (!tenant) return await refuseUnchanged(req, reply, id)
  return reply.send(tenant)
}

/** The manager changed nothing: no such tenant, or one that was destroyed or that another operation holds. */
async function refuseUnchanged(req: FastifyRequest, reply: FastifyReply, id: string) {
  const tenant = await managerOf(req).getTenant(control(req), id)
  return refuseDestroyed(reply, tenant) ?? refuseInTransit(reply, tenant) ?? reply.status(404).send()
}

export async function suspend(req: FastifyRequest, reply: FastifyReply) {
  if (unavailable(req, reply)) return

  const { id } = req.parameters()
  const { reason } = req.bodyData()
  // The registry row has no column for the reason: this log is where it is kept.
  const done = await governed(
    req,
    (tx) => managerOf(req).suspendTenant(tx, id, reason),
    (changed) => (changed ? { action: 'tenant.suspended', tenantId: id, detail: reason ? { reason: String(reason) } : null } : null)
  )
  if (!done) return await refuseUnchanged(req, reply, id)
  return reply.send({ id, status: 'suspended' })
}

/**
 * The one way back to `active`, from every status but `destroyed`. A tenant left `destroying` or
 * `moving` by a process that died comes back here too: its operation held the lifecycle lock, so
 * the lock being free says it is gone, and the lock being taken that it is still running.
 *
 * A tenant whose container is gone does not come back: `active`, it would resolve requests into
 * nothing. Asked under the same lock, which every destruction holds while it drops.
 */
export async function restore(req: FastifyRequest, reply: FastifyReply) {
  if (unavailable(req, reply)) return

  const { id } = req.parameters()
  const done = await underLifecycleLock(req, id, async () => {
    const tenant = await managerOf(req).getTenant(control(req), id)
    // A provider that cannot say whether a container is there cannot destroy one either.
    const provider = providerOf(req)
    const standing = tenant && tenant.status !== 'destroyed'
    if (standing && provider?.containerExists && !(await provider.containerExists(tenant.locator))) return 'gone' as const
    return await governed(
      req,
      (tx) => managerOf(req).restoreTenant(tx, id),
      (changed) => (changed ? { action: 'tenant.restored', tenantId: id } : null)
    )
  })
  if (done === null) return refuseBusy(reply, 'The export or the destruction of this tenant is running: wait for it to end')
  if (done === 'gone') {
    const message = 'The container of this tenant is gone, so it cannot serve again: request its destruction, which completes what is left'
    return reply.status(409).send(httpError(409, message, 'TENANT_CONTAINER_GONE'))
  }
  if (!done) return await refuseUnchanged(req, reply, id)
  return reply.send({ id, status: 'active' })
}

/**
 * Soft-deletes the REGISTRY ROW. The container and its data survive: destroying them is a
 * separate, two-phase, exported-first operation. The response says so, because a
 * caller that believes the data is gone is a caller that stops looking after it.
 */
export async function remove(req: FastifyRequest, reply: FastifyReply) {
  if (unavailable(req, reply)) return

  const { id } = req.parameters()
  const done = await governed(
    req,
    (tx) => managerOf(req).softDeleteTenant(tx, id),
    (changed) => (changed ? { action: 'tenant.deleted', tenantId: id } : null)
  )
  if (!done) return await refuseUnchanged(req, reply, id)
  return reply.send({ id, registryRow: 'deleted', data: 'retained', hint: 'container data is destroyed separately' })
}

/**
 * Takes a customer's data out into the control plane's slot (docs/API_V5.md §6, lib/util/tenantExport.ts).
 *
 * The profile has no default: a `client` package does not restore, and an `operator` one carries
 * the envelope, so neither is the one to get by leaving a field out. With `move` the tenant leaves
 * service first and stays out: the package is the one `move` accepts.
 */
export async function exportContainer(req: FastifyRequest, reply: FastifyReply) {
  if (unavailable(req, reply)) return

  const { id } = req.parameters()
  const { profile, move: moving } = req.bodyData()
  if (profile !== 'client' && profile !== 'operator') {
    return reply.status(400).send(httpError(400, 'profile is required: client or operator', 'EXPORT_PROFILE_REQUIRED'))
  }
  if (moving === true && profile !== 'operator') return refuseClientPackage(reply)
  return await exportPackage(req, reply, { tenantId: String(id), profile, slot: 'control', move: moving === true })
}

/** The packages of the tenant in the path, whatever their profile, a destroyed tenant's included. */
export async function listTenantPackages(req: FastifyRequest, reply: FastifyReply) {
  if (unavailable(req, reply)) return

  const { id } = req.parameters()
  if (!(await managerOf(req).getTenant(control(req), id))) return reply.status(404).send()
  return reply.send(listPackages({ tenantId: String(id), operator: true }))
}

/** The tenant goes with the package, and the destination restores only an operator one. */
const refuseClientPackage = (reply: FastifyReply) =>
  reply
    .status(409)
    .send(httpError(409, 'A client package does not restore: move the tenant with an operator package', 'RESTORE_PROFILE_MISMATCH'))

/** Any package of the tenant in the path, in either profile (lib/util/tenantExport.ts). */
export async function downloadPackage(req: FastifyRequest, reply: FastifyReply) {
  if (unavailable(req, reply)) return

  const { id, package: name } = req.parameters()
  return await sendPackage(req, reply, { tenantId: String(id), name, operator: true })
}

/**
 * Creates a tenant from a package (docs/API_V5.md §6.4), always as a new row with a new id.
 *
 * The order is the creation's, with the dump in place of the empty container: everything is
 * checked before a container exists, the row is written last, and a failure before it drops the
 * container and undoes the packages. After it no session and no login flow of the package is
 * left, every password is a placeholder except the founder's, which the request sets, and every
 * integration token has a new `external_id`. The identity providers come back disabled and
 * without a secret, which an operator enters again. Only an `operator` package restores, and one
 * whose packages left values in clear only on a build where each of them has `unpack`.
 *
 * The dump's SQL runs with the data layer's role, so only a package this platform signed is
 * restored: a hash proves only that nothing changed since somebody sealed it, and anybody can seal.
 * The reader that refuses `psql` meta-commands on the way in is a second line, not a parser of
 * `psql`: it does not make an unsigned dump safe.
 */
export async function importTenant(req: FastifyRequest, reply: FastifyReply) {
  if (unavailable(req, reply)) return

  const data = req.bodyData()
  const refused = passwordRefusal(data.founderPassword, 'founderPassword')
  if (refused) return reply.status(400).send(httpError(400, refused))

  const provider = providerOf(req)
  const migrations = migrationsOf(req)
  if (!provider?.restoreContainer || !migrations?.apply || !migrations.unknown) {
    return reply.status(503).send(httpError(503, 'This data layer cannot restore a container', 'RESTORE_NOT_AVAILABLE'))
  }
  if (!packageKeys().verifying.length) {
    const message = 'No key to verify a package with: set PACKAGE_SIGNING_KEY, or PACKAGE_VERIFY_KEYS'
    return reply.status(503).send(httpError(503, message, 'RESTORE_NOT_AVAILABLE'))
  }

  const dir = packageDir(data.package)
  if (!dir) return reply.status(404).send(httpError(404, 'No package with that name in the export directory', 'RESTORE_PACKAGE_INVALID'))
  let opened: Awaited<ReturnType<typeof openPackage>>
  try {
    opened = await openPackage(dir)
    verifyEnvelope(opened.envelope)
  } catch (error) {
    return refusePackage(reply, error)
  }
  const { manifest, envelope } = opened
  // Read after the signature: a client package's dump is what `pack` wrote for a customer, emptied
  // or in clear, and nothing on the way in can tell which values are which.
  if (manifest.profile !== 'operator') {
    const message = 'A client package does not restore: export the tenant with the operator profile'
    return reply.status(409).send(httpError(409, message, 'RESTORE_PROFILE_MISMATCH'))
  }

  const strategy = provider.strategy
  if (manifest.strategy !== strategy) {
    return reply
      .status(409)
      .send(httpError(409, `The package was made under '${manifest.strategy}', this deployment keeps '${strategy}'`, 'RESTORE_STRATEGY_MISMATCH'))
  }
  // The runner does not refuse a container that applied a migration it does not have: the check
  // is here, before the dump is loaded. The ones this build has and the package lacks are applied
  // after it.
  const ahead = migrations.unknown({ tenantId: 'restore', locator: 'restore' }, manifest.migrations)
  if (ahead.length) {
    const message = `The package has migrations this build does not have, or has with another content: ${ahead.join(', ')}`
    return reply.status(409).send(httpError(409, message, 'RESTORE_SCHEMA_AHEAD'))
  }
  const lifecycles = lifecyclesOf(req)
  const parts = manifest.packages.filter((p) => p.file)
  const unpack = manifest.packages.filter((p) => p.unpack).map((p) => p.name)
  const missing = unrestorable(lifecycles, parts.map((p) => p.name), unpack)
  if (missing.length) {
    return reply
      .status(409)
      .send(httpError(409, `This build cannot restore what the package holds for: ${missing.join(', ')}`, 'RESTORE_PACKAGE_UNAVAILABLE'))
  }

  // The configuration is checked as on a creation: the policies of this deployment may be stricter
  // than those of the one that made the package.
  const config = { ...((envelope.tenant?.config as Record<string, unknown> | undefined) ?? {}) }
  const policyRefusal = refusePolicy(req, reply, checkTenantPolicy(config.mfa_policy))
  if (policyRefusal) return policyRefusal
  const creationRefusal = refuseAccountCreation(reply, config)
  if (creationRefusal) return creationRefusal

  const slug = String(data.slug ?? envelope.tenant?.slug ?? '')
  const name = String(data.name ?? envelope.tenant?.name ?? slug)
  if (!isUsableSlug(slug)) {
    return reply.status(422).send(httpError(422, 'The package names no usable slug: send one', 'RESTORE_PACKAGE_INVALID'))
  }
  const declared = String(data.locator ?? '')
  const locatorRefused = refuseLocator(reply, provider, declared)
  if (locatorRefused) return locatorRefused
  const locator = declared || locatorFor(slug)
  const boundRefused = refuseBoundFunctions(reply, opened, locator)
  if (boundRefused) return boundRefused
  if (await managerOf(req).getTenantBySlug(control(req), slug)) {
    return reply.status(409).send(httpError(409, 'A tenant with that slug already exists', 'TENANT_EXISTS'))
  }
  assertGovernanceLog(req)

  const place: TenantPlace = { slug, locator, strategy }
  const started: TenantLifecycle[] = []
  let built = false

  try {
    const restored = await provider.restoreContainer(locator, {
      dump: path.join(dir, manifest.dump.file),
      schema: manifest.dump.schema,
      rowCounts: manifest.dump.rowCounts
    })
    if (!restored) {
      return reply.status(409).send(httpError(409, 'The container for this tenant already exists', 'TENANT_LOCATOR_TAKEN'))
    }
    built = true
    const { tokenIds, founderId } = restored
    if (!founderId) {
      throw Object.assign(new Error('The package has no founder whose password the restore could set'), {
        statusCode: 422,
        error: 'Unprocessable Entity',
        code: 'RESTORE_FOUNDER_MISSING'
      })
    }

    const schemaVersion = await migrations.apply({ tenantId: locator, locator })
    await provider.withContainer(locator, locator, async (container) => {
      // Before anything else reads the container: what `pack` left in clear is encrypted again here,
      // with this machine's key. It lives in the container only, so dropping it undoes it.
      await unpackInPackages(lifecycles, place, container, unpack)
      const tokens = req.server['tokenManager'] as { resetExternalId?(ctx: unknown, id: string): Promise<string> } | undefined
      if (tokenIds.length && !tokens?.resetExternalId) {
        throw Object.assign(new Error('This build cannot renew the integration tokens of the package'), {
          statusCode: 503,
          error: 'Service Unavailable',
          code: 'RESTORE_NOT_AVAILABLE'
        })
      }
      // Each renewal is an act on a token of the tenant, written in the tenant's own log. By nobody:
      // the operator who restores is named on the control plane (`tenant.imported`), never inside the
      // customer's container.
      const renewer: Unattended = { governance: req.server.governanceLogManager, ctx: container }
      for (const id of tokenIds) {
        await governed<string, DataHandle>(
          renewer,
          (tx) => tokens!.resetExternalId!(tx, id),
          () => ({ action: 'token.reissued', targetId: id, detail: { cause: 'tenant.imported' } })
        )
      }
      const users = req.server['userManager'] as UserManagement
      await users.resetPassword(container as never, { id: founderId }, String(data.founderPassword))

      await restoreInPackages(lifecycles, place, container, new Map(parts.map((p) => [p.name, path.join(dir, p.file!)])), started)
    })

    const idps: IdentityProviderManagement | undefined = req.server['identityProviderManager']
    const providers = isImplemented(idps) ? envelope.identityProviders ?? [] : []
    const created = await governed(
      req,
      async (tx) => {
        const row = await managerOf(req).createTenant(tx, { name, slug, strategy, engine: manifest.engine, locator, config, schemaVersion })
        for (const idp of providers) {
          await idps!.create(tx, { tenantId: row.id, key: idp.key, type: idp.type, status: 'disabled', config: idp.config })
        }
        return row
      },
      (row) => ({
        action: 'tenant.imported',
        tenantId: row.id,
        detail: {
          sourceTenantId: envelope.tenant?.id ?? null,
          package: String(data.package),
          manifestSha256: opened.sha256,
          schemaVersion,
          tokens: tokenIds.length,
          identityProviders: providers.length
        }
      })
    )

    if (log.i) log.info(`Tenant ${created.slug} restored in ${locator} at ${schemaVersion} from ${String(data.package)}`)
    return reply.code(201).send(created)
  } catch (error) {
    for (const failure of await undoPackages(started, place)) {
      if (log.e) log.error(`Tenant ${slug}: left behind after a failed restore: ${failure}`)
    }
    if (built) {
      try {
        await provider.dropContainer(locator)
      } catch (cleanup) {
        if (log.e) log.error(`Tenant ${slug}: could not remove the container ${locator} after a failed restore: ${(cleanup as Error)?.message}`)
      }
    }
    if (log.e) log.error(`Tenant ${slug}: restore failed, no registry row was written: ${(error as Error)?.message}`)
    throw error
  }
}

/**
 * Records that the tenant went elsewhere (docs/API_V5.md §6.5): the row turns `moved`, with the
 * destination, and the event names the package it went with. The container stays until a
 * destruction removes it; a `moved` tenant serves nothing, and `restore` makes it active again.
 *
 * Only a `moving` tenant moves, and only with the package its export made: the envelope carries
 * the row as it left service, and any change of the row since then is a tenant that came back.
 * Checking a package reads all of it, which may take minutes, so the row is read again after, under
 * the lock `restore` and the exports take: what is compared is the row that turns `moved`.
 */
export async function move(req: FastifyRequest, reply: FastifyReply) {
  if (unavailable(req, reply)) return

  const { id } = req.parameters()
  const { destination, package: name } = req.bodyData()
  const tenant = await managerOf(req).getTenant(control(req), id)
  if (!tenant) return reply.status(404).send()
  const destroyed = refuseDestroyed(reply, tenant)
  if (destroyed) return destroyed

  const dir = packageDir(name)
  if (!dir) return reply.status(404).send(httpError(404, 'No package with that name in the export directory', 'RESTORE_PACKAGE_INVALID'))
  let opened: Awaited<ReturnType<typeof openPackage>>
  try {
    opened = await openPackage(dir)
  } catch (error) {
    return refusePackage(reply, error)
  }
  if (opened.envelope.tenant?.id !== tenant.id) {
    return reply.status(409).send(httpError(409, 'That package was not exported from this tenant', 'TENANT_PACKAGE_MISMATCH'))
  }
  if (opened.manifest.profile !== 'operator') return refuseClientPackage(reply)

  const detail = { destination: String(destination), package: name, manifestSha256: opened.sha256 }
  const verdict = await underLifecycleLock(req, tenant.id, async () => {
    const row = await managerOf(req).getTenant(control(req), id)
    if (row?.status !== 'moving') return 'elsewhere' as const
    if (instantOf(opened.envelope.tenant) !== instantOf(row)) return 'stale' as const
    const done = await governed(
      req,
      (tx) => managerOf(req).markTenantMoved(tx, row.id, detail.destination),
      (changed) => (changed ? { action: 'tenant.moved', tenantId: row.id, detail } : null)
    )
    return done ? ('moved' as const) : ('elsewhere' as const)
  })
  if (verdict === null) return refuseBusy(reply, 'An export of this tenant is running: wait for it to end')
  if (verdict === 'stale') {
    const message = 'That package was made before the tenant left service, and may miss what it wrote after: use one made since then'
    return reply.status(409).send(httpError(409, message, 'TENANT_PACKAGE_STALE'))
  }
  if (verdict === 'elsewhere') {
    const row = await managerOf(req).getTenant(control(req), id)
    if (!row) return reply.status(404).send()
    const message = `This tenant is ${row.status}: export it with \`move\`, which takes it out of service first, and move it with that package`
    return refuseDestroyed(reply, row) ?? reply.status(409).send(httpError(409, message, 'TENANT_NOT_MOVING'))
  }
  return reply.send({ id: tenant.id, status: 'moved', movedTo: detail.destination })
}

/** When the row last changed, comparable between a row read from the registry and one read from an envelope. */
const instantOf = (tenant: Tenant): string => {
  const at = new Date(tenant.updatedAt ?? NaN)
  return Number.isNaN(at.getTime()) ? 'unknown' : at.toISOString()
}

// ---------------------------------------------------------------------------------------
// Destruction, in two phases (docs/API_V5.md §6.2)
//
// This is the one operation the framework cannot undo, so it is the one place where every
// step is a deliberate obstacle rather than a convenience:
//
//   - the first phase REPORTS what will be destroyed, exactly: the container, its size, the rows per
//     table. An operator who is about to lose a customer's data should see it counted;
//   - the token it returns is shown once and stored only as a hash, lasts ten minutes and is
//     good for a single use;
//   - the second phase takes the token, the slug TYPED AGAIN, and a second factor, all three IN
//     THE BODY. The factor is the operator's TOTP, or, without MFA, a code the first phase emails
//     to the address on file through `challengeDeliveryManager`. A token in the URL lands in proxy
//     access logs, browser history and tracing systems, which is a copy of the permission nobody
//     meant to make;
//   - every wrong factor spends an attempt of the request, the TOTP as the emailed code, and a
//     request with none left opens nothing. Every refusal leaves a row in the governance log;
//   - the tenant leaves service BEFORE the export, and the requests on it are waited for
//     (lib/util/tenantTransit.ts): what a user is told is saved is in the package;
//   - the export runs FIRST and must produce a real file. No export, no destruction;
//   - the event is written BEFORE the data goes, because afterwards there may be nothing left
//     to write with;
//   - the container is dropped before anything else is removed, and that is the point of no return.
//     Up to there a failure leaves a whole tenant, which gets back the status it had: with the
//     identity providers or the uploads gone first, it would come back into service without them.
//     From there on the tenant never comes back by itself. What the drop does not reach goes after
//     it, each step whatever the others did, and the row stays `destroying` until all of it is gone;
//   - every step is idempotent, so a new destruction completes one that stopped halfway. With the
//     container still there it runs whole again; with the container gone there is nothing left to
//     export, and it removes the rest and marks the row;
//   - calling it twice is not an error. The second answer is `alreadyDestroyed`.
//
// What it cannot promise, and llms.txt §2.13 says so: **the data is still in your backups** until
// those backups expire.
// ---------------------------------------------------------------------------------------
// Ten minutes by default, and read from the environment. Bounded on both sides: a window of one
// second makes the two-phase
// destruction unusable, and one of a day makes the "one-time, short-lived" part a fiction.
const DESTRUCTION_TTL_SECONDS = envInt('DESTRUCTION_TOKEN_TTL', 600, { min: 30, max: 3600 })

const destructions = (req: FastifyRequest): DestructionManagement | undefined => req.server['destructionManager']

/** What a destruction asks of the data layer: without one of these a failure halfway has no right way out. */
type Destroyer = ContainerProvider & AloneProvider & Required<Pick<ContainerProvider, 'containerExists'>>

const DESTROYER_METHODS = ['inspectContainer', 'exportContainer', 'dropContainer', 'containerExists'] as const

const canDestroy = (provider: ContainerProvider | undefined): provider is Destroyer =>
  !!provider && DESTROYER_METHODS.every((method) => typeof provider[method] === 'function') && canWorkAlone(provider)

export async function destructionRequest(req: FastifyRequest, reply: FastifyReply) {
  if (unavailable(req, reply)) return

  const dm = destructions(req)
  const provider = providerOf(req)
  if (!dm?.isImplemented?.() || !canDestroy(provider)) {
    return reply.status(503).send(httpError(503, 'Destruction is not available in this build', 'DESTRUCTION_NOT_AVAILABLE'))
  }

  const actor = req.systemUser
  if (!actor) {
    return reply.status(403).send(httpError(403, 'Destroying data requires a platform identity', 'SCOPE_MISMATCH'))
  }

  const { id } = req.parameters()
  const tenant = await managerOf(req).getTenant(control(req), id)
  if (!tenant) return reply.status(404).send()
  const destroyed = refuseDestroyed(reply, tenant)
  if (destroyed) return destroyed

  // Refused here, before a token exists: a permission the second phase could never accept is worse
  // than no permission, because it looks like one.
  const delivery: ChallengeDeliveryManagement | undefined = req.server['challengeDeliveryManager']
  const byEmail = !actor.mfaEnabled
  if (byEmail && (!isImplemented(delivery) || !actor.email)) {
    return reply
      .status(503)
      .send(
        httpError(
          503,
          'This operator has no second factor the platform can reach: enrol in MFA (POST /system/auth/mfa/setup), or wire a challengeDeliveryManager for emailed codes',
          'DESTRUCTION_FACTOR_NOT_AVAILABLE'
        )
      )
  }

  // A container that is gone cannot be opened to be counted, and the operator is told so.
  const containerGone = !(await provider.containerExists(tenant.locator))
  const counted: ContainerPreview = containerGone
    ? { locator: tenant.locator, sizeBytes: 0, rowCounts: {}, schemaVersion: tenant.schemaVersion ?? null }
    : await provider.inspectContainer(tenant)
  const preview: ContainerPreview = { ...counted, containerGone }
  // Shown once. What the row keeps is its hash, so a leaked control plane leaks nothing that
  // can destroy anything.
  const token = crypto.randomBytes(32).toString('base64url')
  const expiresAt = new Date(Date.now() + DESTRUCTION_TTL_SECONDS * 1000)
  const code = byEmail ? newCode('verify') : undefined

  const record = await governed(
    req,
    (tx) => dm.openRequest(tx, { tenantId: tenant.id, systemUserId: actor.id, token, code, preview, expiresAt }),
    (opened) => ({
      action: 'tenant.destruction_requested',
      tenantId: tenant.id,
      detail: { requestId: opened.id, factor: code ? 'email-otp' : 'totp', expiresAt: expiresAt.toISOString() }
    })
  )

  if (code) {
    try {
      // Awaited, unlike the login's: the operator is authenticated, so the latency tells nobody
      // anything, and a code that did not leave must not be waited for.
      await delivery!.deliver({
        channel: 'email',
        to: actor.email!,
        code,
        purpose: 'destruction',
        expiresAt,
        plane: 'control',
        tenantId: tenant.id,
        subjectId: actor.externalId ?? actor.id
      })
    } catch (error) {
      if (log.w) log.warn(`Destruction code for ${tenant.slug} not delivered to system user ${actor.id} (${failureOf(error)})`)
      return reply.status(503).send(httpError(503, 'The code could not be sent: ask again, or enrol in MFA', 'DESTRUCTION_FACTOR_NOT_AVAILABLE'))
    }
  }

  if (log.w) log.warn(`Destruction requested for ${tenant.slug} by system user ${actor.id}: ${JSON.stringify(preview.rowCounts)}`)

  return reply.send({
    requestId: record.id,
    token,
    expiresAt,
    factor: code ? { method: 'email-otp', destination: maskEmail(actor.email!) } : { method: 'totp' },
    preview: { ...preview, lastExportAt: null },
    warning: 'Destroying a container does not remove it from backups taken before now.'
  })
}

export async function destroyData(req: FastifyRequest, reply: FastifyReply) {
  if (unavailable(req, reply)) return

  const dm = destructions(req)
  const provider = providerOf(req)
  if (!dm?.isImplemented?.() || !canDestroy(provider)) {
    return reply.status(503).send(httpError(503, 'Destruction is not available in this build', 'DESTRUCTION_NOT_AVAILABLE'))
  }

  const actor = req.systemUser
  if (!actor) {
    return reply.status(403).send(httpError(403, 'Destroying data requires a platform identity', 'SCOPE_MISMATCH'))
  }

  const { id } = req.parameters()
  // The body alone: a query string lands in the access logs, and would carry the permission there.
  const { token, slug, otp } = req.bodyData()

  const tenant = await managerOf(req).getTenant(control(req), id)
  // Idempotent: a tenant marked destroyed, or whose registry row is gone, has already been
  // through this, and the second caller is told so instead of being handed an error to interpret.
  if (!tenant || tenant.status === 'destroyed') return reply.send({ id, alreadyDestroyed: true })

  // A refusal of this route is somebody at the door of a customer's data: each one is written, with
  // the request it was about when there is one.
  const destroyed = { action: 'tenant.destroyed', tenantId: tenant.id } as const
  const refuse = async (status: number, message: string, reason: string, requestId?: string, remaining?: number) => {
    await settle(req, null, 'failure', { ...destroyed, detail: { ...(requestId && { requestId }), reason } })
    // `remaining` travels as data, like a login's: the console words it, the message is for logs.
    return reply.status(status).send({ ...httpError(status, message, reason), ...(remaining !== undefined && { remaining }) })
  }

  if (!token || !slug || !otp) {
    return await refuse(400, 'token, slug and otp are all required, in the body', 'DESTRUCTION_TOKEN_INVALID')
  }

  const request = await dm.findLiveRequest(control(req), tenant.id, String(token))
  if (!request) return await refuse(403, 'That destruction token is not usable', 'DESTRUCTION_TOKEN_INVALID')
  if (request.systemUserId !== actor.id) {
    // The permission belongs to the operator who asked for it. Handing the token to someone
    // else is how a two-person control becomes one person with two windows open.
    return await refuse(403, 'That destruction token belongs to another operator', 'DESTRUCTION_TOKEN_INVALID', request.id)
  }
  if (String(slug) !== tenant.slug) {
    return await refuse(400, 'The slug does not match the tenant', 'DESTRUCTION_SLUG_MISMATCH', request.id)
  }

  const factor: FactorVerdict = request.codeHash
    ? await verifyEmailedCode(req, dm, request.id, String(token), String(otp))
    : await verifySecondFactor(req, dm, request.id, actor, String(token), String(otp))
  if (!factor.ok) return await refuse(403, factor.message, 'DESTRUCTION_OTP_INVALID', request.id, factor.remaining)

  // The intent comes before anything the destruction does, the export included, in the transaction
  // that takes the tenant out of service, and without it nothing starts. Every way out closes it;
  // the success rides the transaction that marks the row.
  const event = { ...destroyed, detail: { requestId: request.id } }
  const outcome = await outOfService(req, provider, tenant, { to: 'destroying', event }, (held) =>
    destroyHeld(req, { provider, destructions: dm, actor, request, held })
  )
  if ('busy' in outcome) {
    return outcome.recorded ? refuseBusy(reply, outcome.busy) : await refuse(409, outcome.busy, 'TENANT_BUSY', request.id)
  }
  return reply.status(outcome.done.status).send(outcome.done.body)
}

const ANOTHER_COMPLETES_IT = 'The tenant stays out of service: request its destruction again, which completes it'

/** The statuses whose container may be missing with nothing lost: an earlier destruction dropped it, or it went elsewhere. */
const mayBeGone = (from: Tenant['status']): boolean => from === 'destroying' || from === 'moved'

/**
 * The destruction itself, on a tenant that serves nobody. It answers with a status and a body
 * instead of sending them: a reply awaited under a lock holds the lock until the client has read it.
 */
async function destroyHeld(
  req: FastifyRequest,
  work: { provider: Destroyer; destructions: DestructionManagement; actor: Operator; request: DestructionRequest; held: Held }
): Promise<{ status: number; body: unknown }> {
  const { provider, destructions: dm, actor, request, held } = work
  const { tenant } = held
  const destroyed = { action: 'tenant.destroyed', tenantId: tenant.id } as const
  let exported: (ExportedPackage & { dir: string }) | null = null
  // Set before the drop starts and not after it answers: a drop whose answer was lost may be done,
  // or may still be running on the server.
  let dropping = false

  // The one way out of a destruction that does not finish, saying how far it went. The status goes
  // back only to a tenant whose drop never started and whose container is known to be there: any
  // other, in service, would resolve requests into nothing.
  const leave = async (reason: string, more: Record<string, unknown> = {}): Promise<{ out: boolean }> => {
    const there = await containerThere(provider, tenant)
    const detail = {
      requestId: request.id,
      reason,
      containerDropped: there === null ? null : !there,
      ...(exported && { exportRef: exported.package }),
      ...more
    }
    const out = dropping || there !== true
    await (out ? held.stayOut(detail) : held.giveBack(detail))
    return { out }
  }
  const stopped = async (status: number, message: string, reason: string) => {
    const { out } = await leave(reason)
    return { status, body: httpError(status, out ? `${message}. ${ANOTHER_COMPLETES_IT}` : message, reason) }
  }

  try {
    // Nothing is left to export where an earlier destruction dropped the container, or where it
    // left with the package of a move. Any other tenant without a container lost it: its export
    // fails, and says so.
    const gone = mayBeGone(held.from) && !(await provider.containerExists(tenant.locator))
    if (!gone) {
      // The export happens first, and a failure stops everything: no export, no destruction.
      let made: ExportedPackage & { dir: string }
      try {
        const migrations = migrationsOf(req)
        const schemaVersion = migrations?.version
          ? await migrations.version({ tenantId: tenant.id, locator: tenant.locator })
          : (tenant.schemaVersion ?? null)

        // The package that outlives the tenant is the one that restores it, in no slot: nothing replaces it.
        made = await exportTenant(req, provider, tenant, schemaVersion, 'operator', null)
      } catch (error) {
        if (log.e) log.error(`Destruction of ${tenant.slug} stopped: the export failed: ${(error as Error)?.message}`)
        return await stopped(409, `The export had to succeed first, and it did not: ${(error as Error)?.message}`, 'DESTRUCTION_EXPORT_FAILED')
      }
      if (!made?.package || !made?.bytes) {
        if (made?.dir) fs.rmSync(made.dir, { recursive: true, force: true })
        return await stopped(409, 'The export produced no file', 'DESTRUCTION_EXPORT_FAILED')
      }
      exported = made
    }

    // Read again: a lock whose connection dropped during a long export lets a `restore` through, and
    // a tenant back in service has written what the package does not hold.
    if ((await managerOf(req).getTenant(control(req), tenant.id))?.status !== 'destroying') {
      return await stopped(409, 'The tenant came back into service during the export: nothing was removed', 'TENANT_BUSY')
    }

    // Written BEFORE the data goes: afterwards there may be nothing left to write with. A request
    // spent in the meantime by a concurrent call with the same token is that call's destruction.
    if (!(await dm.consumeRequest(control(req), request.id, exported?.package ?? null))) {
      return await stopped(403, 'That destruction token is not usable', 'DESTRUCTION_TOKEN_INVALID')
    }
    if (log.w) {
      const copy = exported ? `exported to ${exported.dir}` : 'whose container is already gone'
      log.warn(`Destroying ${tenant.slug} (${tenant.locator}) for system user ${actor.id}, ${copy}`)
    }

    dropping = true
    await provider.dropContainer(tenant.locator)

    const { left, ...removed } = await removeOutside(req, tenant)
    if (left.length) {
      await leave('DESTRUCTION_INCOMPLETE', { left })
      const message = `The container is gone, and this could not be removed: ${left.join(', ')}. ${ANOTHER_COMPLETES_IT}`
      return { status: 500, body: httpError(500, message, 'DESTRUCTION_INCOMPLETE') }
    }

    const artifacts = exported?.artifacts.map((a) => a.name) ?? []
    const copy = { exportRef: exported?.package ?? null, manifestSha256: exported?.manifestSha256 ?? null, artifacts }
    await governed(
      req,
      (tx) => managerOf(req).markTenantDestroyed(tx, tenant.id),
      () => ({ ...destroyed, detail: { requestId: request.id, ...copy, ...removed } }),
      { intentId: held.intent }
    )

    return {
      status: 200,
      body: {
        id: tenant.id,
        slug: tenant.slug,
        destroyed: true,
        ...copy,
        warning: 'The data remains in any backup taken before now, until that backup expires.'
      }
    }
  } catch (error) {
    await leave(failureOf(error))
    if (!dropping) throw error
    if (log.e) log.error(`Destruction of ${tenant.slug} stopped after it started removing: ${(error as Error)?.message}`)
    return { status: 500, body: httpError(500, `The destruction did not finish. ${ANOTHER_COMPLETES_IT}`, 'DESTRUCTION_INCOMPLETE') }
  }
}

/** Whether the tenant's container is there, or null when the data layer could not say. */
async function containerThere(provider: Destroyer, tenant: Tenant): Promise<boolean | null> {
  try {
    return await provider.containerExists(tenant.locator)
  } catch (error) {
    if (log.e) log.error(`Tenant ${tenant.slug}: nobody could tell whether ${tenant.locator} is there: ${(error as Error)?.message}`)
    return null
  }
}

/**
 * Removes what dropping the container does not reach: the tenant's own identity providers, each
 * with a client secret of the customer's, in the control plane; its uploads, in the one folder or
 * bucket every tenant shares; and what the packages keep. Every step runs whatever the others did,
 * and `left` names the ones to run again.
 */
async function removeOutside(req: FastifyRequest, tenant: Tenant) {
  const left: string[] = []
  const failed = (what: string, message: string) => {
    if (!left.includes(what)) left.push(what)
    if (log.e) log.error(`Destroying ${tenant.slug}: ${what} not removed: ${message}`)
  }
  const step = async (what: string, run: () => Promise<number>): Promise<number> => {
    try {
      const count = await run()
      if (count && log.w) log.warn(`Destroying ${tenant.slug}: removed ${count} of ${what}`)
      return count
    } catch (error) {
      failed(what, (error as Error)?.message)
      return 0
    }
  }

  const idps: IdentityProviderManagement | undefined = req.server['identityProviderManager']
  const identityProviders = isImplemented(idps) ? await step('identityProviders', () => idps!.removeAll(control(req), tenant.id)) : 0
  const transfers: TransferManagement | undefined = req.server['transferManager']
  const uploads = isImplemented(transfers) ? await step('uploads', () => transfers!.removeOwned(ownedInTenant(tenant.id))) : 0

  const lifecycles = lifecyclesOf(req)
  for (const message of await destroyInPackages(lifecycles, tenant)) failed('packages', message)
  const packages = lifecycles.filter((l) => l.destroy).map((l) => l.name)

  return { identityProviders, uploads, packages, left }
}

interface FactorVerdict {
  ok: boolean
  message: string
  /** Attempts left on the request, when the refusal spent one. */
  remaining?: number
}

const NO_ATTEMPTS_LEFT = 'No attempts left: request the destruction again'

/** The code the first phase emailed, with the login's attempts: past the last one, only a new request helps. */
async function verifyEmailedCode(
  req: FastifyRequest,
  dm: DestructionManagement,
  requestId: string,
  token: string,
  code: string
): Promise<FactorVerdict> {
  const { ok, remaining } = await dm.checkCode(control(req), requestId, {
    token,
    code,
    maxAttempts: global.authFlows.limits.otpMaxAttempts
  })
  if (ok) return { ok: true, message: '' }
  return { ok: false, remaining, message: remaining > 0 ? `The code is not valid: ${remaining} attempt(s) left` : NO_ATTEMPTS_LEFT }
}

/**
 * The operator's TOTP, the factor the first phase settles on whenever the operator has MFA. It
 * spends an attempt of the request before the code is compared, like the emailed code: a six-digit
 * number under a token that lives for minutes is a number that can be tried.
 */
async function verifySecondFactor(
  req: FastifyRequest,
  dm: DestructionManagement,
  requestId: string,
  actor: Operator,
  token: string,
  otp: string
): Promise<FactorVerdict> {
  const mfa: MfaManagement | undefined = req.server['mfaManager']
  const systemUsers: SystemUserManagement = req.server['systemUserManager']

  if (!actor.mfaEnabled) {
    return {
      ok: false,
      // MFA disabled between the two phases: the request was opened for a TOTP nobody can type now.
      message: 'This operator no longer has MFA: request the destruction again'
    }
  }
  if (!mfa?.verify) return { ok: false, message: 'No MFA manager is available to verify the second factor' }

  const secret = await systemUsers.retrieveMfaSecret(control(req), actor.id)
  if (!secret) return { ok: false, message: 'This operator has MFA enabled but no secret on file' }

  const { ok, remaining } = await dm.spendAttempt(control(req), requestId, { token, maxAttempts: global.authFlows.limits.otpMaxAttempts })
  if (!ok) return { ok: false, remaining, message: NO_ATTEMPTS_LEFT }
  const wrong = (why: string): FactorVerdict => ({
    ok: false,
    remaining,
    message: remaining > 0 ? `${why}: ${remaining} attempt(s) left` : NO_ATTEMPTS_LEFT
  })

  // A verifier answers with a DELTA, and comparing it against the stored STEP reads every valid
  // code as already spent: an operator with a second factor could never destroy anything, with a
  // message saying the opposite of what is happening.
  const { valid, counter } = absoluteStep(await mfa.verify(otp, secret))
  if (!valid) return wrong('The code is not valid')
  // The step is spent: the same code cannot destroy a second container. The write decides, and not
  // the row this request was authenticated with: of two calls with one code, one writes.
  const replayed = isReplay(counter, actor.mfaLastUsedCounter) || (counter !== null && !(await systemUsers.recordMfaCounter(control(req), actor.id, counter)))
  if (replayed) return wrong('That code has already been used')
  return { ok: true, message: '' }
}

// ---------------------------------------------------------------------------------------
// Impersonation (docs/AUTHORIZATION_V5.md §6)
//
// A claim in a token and nothing else is not enough: it leaves no record of who entered whose
// data or why, and no way to stop a session once issued.
//
// The order of operations below is not a detail: the record is written
// FIRST, and the token is minted from it. A token issued before the trail exists is a token
// whose trail can fail to be written.
// ---------------------------------------------------------------------------------------
const HARD_MAX_TTL = 4 * 3600
const DEFAULT_TTL = 1800

const impersonations = (req: FastifyRequest): ImpersonationManagement => req.server['impersonationManager']

/** Half an hour by default, four hours whatever the configuration says. */
export function impersonationTtl(): number {
  const configured = Number(global.config?.options?.impersonation_ttl)
  const ttl = Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_TTL
  return Math.min(ttl, HARD_MAX_TTL)
}

export async function impersonate(req: FastifyRequest, reply: FastifyReply) {
  if (unavailable(req, reply)) return

  const im = impersonations(req)
  if (!im?.isImplemented?.()) {
    return reply.status(503).send(httpError(503, 'Impersonation is not available in this build', 'IMPERSONATION_NOT_AVAILABLE'))
  }

  const actor = req.systemUser
  if (!actor) {
    // The capability already gated the route; this catches the deployment shape where a
    // control route authenticates an application user (no `tenants` block). Impersonation
    // needs a platform identity to attribute the session to, and there is none.
    return reply.status(403).send(httpError(403, 'Impersonation requires a platform identity', 'SCOPE_MISMATCH'))
  }

  const { id } = req.parameters()
  // `userId` accepts the row's id OR its email address. An operator impersonating "the
  // administrator of globex" has the address; the id of a row inside a customer's container
  // is not something they can look up, and asking them to would mean reading that container
  // first, which is the thing impersonation exists to make accountable.
  const { userId, reason } = req.bodyData()

  // The reason is what makes the record worth keeping, so it is required and it is checked
  // before anything else happens.
  if (!reason || String(reason).trim().length < 3) {
    return reply.status(400).send(httpError(400, 'A stated reason is required', 'REASON_REQUIRED'))
  }
  if (!userId) {
    return reply.status(400).send(httpError(400, 'userId is required', 'USER_REQUIRED'))
  }

  const tenant = await managerOf(req).getTenant(control(req), id)
  if (!tenant || tenant.status !== 'active') return reply.status(404).send()

  // The target is looked up INSIDE the container, which is the only place it exists. A
  // system user is not a member of the tenant, and this is the step that proves the user
  // being impersonated is real rather than a plausible id.
  const provider = (req.server as unknown as Record<string, DataProvider | undefined>)['provider']
  if (!provider) {
    return reply.status(503).send(httpError(503, 'The data layer is not loaded', 'TENANCY_NOT_AVAILABLE'))
  }

  const container = await provider.tenant(tenant, req.dataScope!)
  const users = req.server['userManager'] as UserManagement
  const target =
    (await users.retrieveUserById(container, String(userId))) ??
    (await users.retrieveUserByEmail(container, String(userId)))
  if (!target) return reply.status(404).send()

  const ttl = impersonationTtl()
  const record = await governed(
    req,
    (tx) =>
      im.openImpersonation(tx, {
        systemUserId: actor.id,
        tenantId: tenant.id,
        targetUserId: target.id,
        reason: String(reason).trim(),
        ip: req.ip ?? null,
        userAgent: (req.headers['user-agent'] as string) ?? null,
        expiresAt: new Date(Date.now() + ttl * 1000)
      }),
    (opened) => ({
      action: 'impersonation.started',
      tenantId: tenant.id,
      targetId: target.id,
      detail: { impersonationId: opened.id, reason: opened.reason, expiresAt: new Date(opened.expiresAt).toISOString() }
    })
  )

  if (log.w) {
    // Ids and no reason: the reason is free text, and the record named here holds it.
    log.warn(`Impersonation ${record.id}: system user ${actor.id} acting as user ${target.id} in ${tenant.slug}`)
  }

  // A TENANT token, not a control one: inside the container the session is an ordinary user,
  // with that user's roles and nothing more. `imp` is what every later request is checked
  // against, so the session dies with the record and not with the signature.
  const token = await reply.jwtSign({ sub: target.externalId, tid: tenant.id, imp: record.id }, { expiresIn: ttl })

  // In cookie mode the session goes where every tenant session goes, the tenant cookie, and
  // the body carries `null`: an impersonation is the most valuable token this API mints, and
  // a copy readable by the page is exactly what the cookie exists to prevent. The operator's
  // own session is in the control cookie and survives, so the session that can end this one
  // is never the one it replaced. A tenant refresh cookie left in this browser is dropped: an
  // impersonation is not renewable, and nothing left behind may make it look as if it were.
  const cookie = isCookieMode()
  if (cookie) {
    setAccessCookie(reply, 'tenant', token)
    clearRefreshCookie(reply, 'tenant')
  }

  return reply.send({
    token: cookie ? null : token,
    impersonationId: record.id,
    expiresAt: record.expiresAt,
    tenant: { id: tenant.id, slug: tenant.slug },
    user: { id: target.id, email: target.email }
  })
}

export async function endImpersonation(req: FastifyRequest, reply: FastifyReply) {
  if (unavailable(req, reply)) return

  const im = impersonations(req)
  if (!im?.isImplemented?.()) {
    return reply.status(503).send(httpError(503, 'Impersonation is not available in this build', 'IMPERSONATION_NOT_AVAILABLE'))
  }

  const { impersonationId } = req.bodyData()
  if (!impersonationId) {
    return reply.status(400).send(httpError(400, 'impersonationId is required', 'IMPERSONATION_REQUIRED'))
  }

  const revoked = await governed(
    req,
    async (tx) => {
      // Read for the tenant and the user it names; an expired one reads as nothing and is still revoked.
      const live = await im.getImpersonation(tx, String(impersonationId))
      return (await im.revokeImpersonation(tx, String(impersonationId))) ? { live } : null
    },
    (closed) =>
      closed && {
        action: 'impersonation.ended',
        tenantId: closed.live?.tenantId ?? null,
        targetId: closed.live?.targetUserId ?? null,
        detail: { impersonationId: String(impersonationId) }
      }
  )
  // 404 whether the record never existed or was already closed: the two answers are the same
  // to a caller and telling them apart would let one probe the register from outside.
  if (!revoked) return reply.status(404).send()

  if (log.i) log.info(`Impersonation ${impersonationId} revoked by system user ${req.systemUser?.id ?? 'unknown'}`)

  // The record is what kills the session; the cookie goes too, but only when it holds THIS
  // impersonation, so ending one never drops a tenant session opened after it.
  const held = accessCookieOf(req, 'tenant')
  if (held) {
    let claims: { imp?: string } | null = null
    try {
      claims = req.server.jwt.verify(held, { ignoreExpiration: true }) as { imp?: string }
    } catch {
      claims = null
    }
    if (claims?.imp === String(impersonationId)) clearAccessCookie(reply, 'tenant')
  }

  return reply.send({ id: impersonationId, revoked: true })
}
