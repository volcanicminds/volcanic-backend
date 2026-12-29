import { exportRateLimit } from '../../util/tenantExport.js'

// The tenant registry only exists where there are tenants: with no `tenants` block the
// whole group stays unmounted (docs/CONFIGURATION_V5.md §1).
const isEnabled = !!global.config?.options?.tenants?.strategy

// A customer's data leaving the platform, or entering it as a new tenant: the platform
// administrator's alone, with no capability that could hand it to another role.
const SYSTEM_ADMIN = ['system:admin']

// Per address on both phases of a destruction, beyond the attempts each request counts: a new
// request is a new set of attempts, and each one counts every row of the container.
const DESTRUCTION_RATE = { max: 10, timeWindow: 60_000 }

export default {
  config: {
    title: 'Tenant Management',
    description: 'Administration of tenants (global scope)',
    controller: 'controller',
    enable: isEnabled,
    scope: 'control', // acts on the platform, never inside a customer's container
    tags: ['tenants'],
    manifest: {
      group: 'system',
      resource: { name: 'tenant', titleField: 'name' }
    }
  },
  routes: [
    {
      method: 'GET',
      path: '/',
      requireCapability: 'tenants:read',
      handler: 'tenants.list',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'List Tenants',
        description: 'Retrieve all tenants.',
        response: {
          200: { $ref: 'tenantListResponseSchema#' }
        }
      }
    },
    {
      method: 'POST',
      path: '/',
      requireCapability: 'tenants',
      handler: 'tenants.create',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Create Tenant',
        description: 'Create a new tenant with its own schema.',
        body: { $ref: 'tenantBodySchema#' },
        response: {
          201: { $ref: 'tenantResponseSchema#' }
        }
      }
    },
    {
      method: 'GET',
      path: '/:id',
      requireCapability: 'tenants:read',
      handler: 'tenants.findOne',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Get Tenant',
        description: 'Retrieve a single tenant by ID.',
        params: { $ref: 'globalParamsSchema#' },
        response: {
          200: { $ref: 'tenantResponseSchema#' }
        }
      }
    },
    {
      method: 'PUT',
      path: '/:id',
      requireCapability: 'tenants',
      handler: 'tenants.update',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Update Tenant',
        description: 'Changes the name or the configuration of a tenant, and nothing else: the status has its own routes.',
        params: { $ref: 'globalParamsSchema#' },
        body: { $ref: 'tenantUpdateBodySchema#' },
        response: {
          200: { $ref: 'tenantResponseSchema#' }
        }
      }
    },
    {
      method: 'DELETE',
      path: '/:id',
      requireCapability: 'tenants',
      handler: 'tenants.remove',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Archive Tenant',
        description: 'Soft delete (archive) a tenant.',
        params: { $ref: 'globalParamsSchema#' },
        response: {
          200: { $ref: 'defaultResponse#' }
        }
      }
    },
    {
      method: 'POST',
      path: '/:id/suspend',
      requireCapability: 'tenants',
      handler: 'tenants.suspend',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Suspend Tenant',
        description: 'Suspends a tenant: explicit, instead of editing a status field by hand.',
        body: { $ref: 'tenantSuspendBodySchema#' },
        manifest: { input: { fields: { reason: { widget: 'textarea' } } } }
      }
    },
    {
      method: 'POST',
      path: '/:id/destruction-request',
      requireCapability: 'tenants:destroy',
      handler: 'tenants.destructionRequest',
      middlewares: ['global.isAuthenticated'],
      rateLimit: DESTRUCTION_RATE,
      config: {
        title: 'Ask to destroy a container (phase 1)',
        description:
          'Reports exactly what would be destroyed, or that the container is already gone, and returns a one-time token, shown once'
      }
    },
    {
      method: 'DELETE',
      path: '/:id/data',
      requireCapability: 'tenants:destroy',
      handler: 'tenants.destroyData',
      middlewares: ['global.isAuthenticated'],
      rateLimit: DESTRUCTION_RATE,
      config: {
        title: 'Destroy a container (phase 2)',
        description:
          'Body: token, slug typed again, and the operator second factor. Exports first, then drops; with the container already gone it completes what an earlier destruction left',
        body: { $ref: 'tenantDestroyBodySchema#' },
        // Marked required here and not in the schema: the refusals belong to the
        // controller, which names what is wrong, while the console learns from this hint what to
        // ask for before spending a token that expires.
        manifest: {
          input: { fields: { token: { required: true }, slug: { required: true }, otp: { required: true } } }
        }
      }
    },
    {
      method: 'POST',
      path: '/:id/exports',
      roles: SYSTEM_ADMIN,
      handler: 'tenants.exportContainer',
      middlewares: ['global.isAuthenticated'],
      freshAuth: true,
      rateLimit: exportRateLimit(),
      config: {
        title: 'Export a container',
        description:
          'Writes the package of one tenant in one profile: the dump without credentials, the parts of its packages, a manifest and the operator envelope. It replaces the previous export of the control plane',
        body: { $ref: 'tenantExportBodySchema#' },
        manifest: { input: { fields: { profile: { required: true } } } }
      }
    },
    {
      method: 'GET',
      path: '/:id/exports',
      roles: SYSTEM_ADMIN,
      handler: 'tenants.listTenantPackages',
      middlewares: ['global.isAuthenticated'],
      rateLimit: exportRateLimit(),
      config: {
        title: 'List the packages of a tenant',
        description: 'What the export directory holds of one tenant in both profiles, the newest first; the package a destruction left has no slot',
        params: { $ref: 'globalParamsSchema#' },
        response: { 200: { $ref: 'tenantPackageListSchema#' } }
      }
    },
    {
      method: 'GET',
      path: '/:id/exports/:package',
      roles: SYSTEM_ADMIN,
      handler: 'tenants.downloadPackage',
      middlewares: ['global.isAuthenticated'],
      freshAuth: true,
      rateLimit: exportRateLimit(),
      config: {
        title: 'Download a package',
        description: 'One tar file in the profile chosen at the export, checked against its manifest first; a client package leaves the operator envelope out',
        params: { $ref: 'tenantPackageParamsSchema#' }
      }
    },
    {
      method: 'POST',
      path: '/import',
      roles: SYSTEM_ADMIN,
      handler: 'tenants.importTenant',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Restore a tenant from a package',
        description: 'A new tenant with a new id, from a package in the export directory; the founder password is set by the request',
        body: { $ref: 'tenantImportBodySchema#' },
        response: {
          201: { $ref: 'tenantResponseSchema#' }
        }
      }
    },
    {
      method: 'POST',
      path: '/:id/move',
      roles: SYSTEM_ADMIN,
      handler: 'tenants.move',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Record that a tenant moved',
        description:
          'The tenant turns moved, with its destination and the package it went with, which an export with `move` made; restore makes it active again',
        body: { $ref: 'tenantMoveBodySchema#' }
      }
    },
    {
      method: 'POST',
      path: '/:id/impersonate',
      requireCapability: 'tenants:impersonate',
      handler: 'tenants.impersonate',
      middlewares: ['global.isAuthenticated'],
      // Opening a session as someone else outlives the operator's own: it asks for a recent proof.
      freshAuth: true,
      config: {
        title: 'Act as a user of a tenant',
        description: 'Records who, into which tenant, as whom and why, then issues a short-lived tenant token',
        body: { $ref: 'tenantImpersonateBodySchema#' },
        // Both are refused by the controller when missing (USER_REQUIRED, REASON_REQUIRED), so the
        // console marks them here rather than through the schema.
        manifest: {
          input: {
            fields: {
              userId: { required: true, placeholder: 'input.tenant.impersonate.userId' },
              reason: { required: true, widget: 'textarea' }
            }
          }
        }
      }
    },
    {
      method: 'POST',
      path: '/impersonate/end',
      // Whoever can open a session can close one. `roles: []` would have resolved to the
      // superuser alone on a control route, which is not what "authenticated (control)"
      // meant: the operator who opened a session must be able to end it.
      requireCapability: 'tenants:impersonate',
      handler: 'tenants.endImpersonation',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'End an impersonation session',
        description: 'Revokes the record, which invalidates the token even though the JWT is still signed'
      }
    },
    {
      method: 'POST',
      path: '/:id/restore',
      requireCapability: 'tenants',
      handler: 'tenants.restore',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Restore Tenant',
        description:
          'Makes a tenant active again, whether suspended, archived, moved, or left moving or destroying by a process that ended halfway; refused while that operation is running, and when the container is gone',
        params: { $ref: 'globalParamsSchema#' },
        response: {
          200: { $ref: 'defaultResponse#' }
        }
      }
    },
    // A tenant's own identity providers. `tenants` for reading too: the rows name the
    // customer's IdP configuration, which is not what a read-only oversight role needs.
    {
      method: 'GET',
      path: '/:id/identity-providers',
      requireCapability: 'tenants',
      handler: 'identityProviders.list',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'List identity providers of a tenant',
        description: 'The providers a tenant logs in with, never their client secret',
        params: { $ref: 'globalParamsSchema#' },
        response: { 200: { $ref: 'identityProviderListSchema#' } }
      }
    },
    {
      method: 'POST',
      path: '/:id/identity-providers',
      requireCapability: 'tenants',
      handler: 'identityProviders.create',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Add an identity provider to a tenant',
        description: 'Validated in shape, without calling the provider; the client secret is stored encrypted',
        params: { $ref: 'globalParamsSchema#' },
        body: { $ref: 'identityProviderBodySchema#' },
        response: { 201: { $ref: 'identityProviderSchema#' } }
      }
    },
    {
      method: 'GET',
      path: '/:id/identity-providers/:key',
      requireCapability: 'tenants',
      handler: 'identityProviders.findOne',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Read one identity provider of a tenant',
        description: 'With `hasClientSecret`, never the secret',
        params: { $ref: 'identityProviderParamsSchema#' },
        response: { 200: { $ref: 'identityProviderSchema#' } }
      }
    },
    {
      method: 'PUT',
      path: '/:id/identity-providers/:key',
      requireCapability: 'tenants',
      handler: 'identityProviders.update',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Change an identity provider of a tenant',
        description: '`config` is replaced whole; `clientSecret` absent keeps the stored one, null removes it',
        params: { $ref: 'identityProviderParamsSchema#' },
        body: { $ref: 'identityProviderUpdateBodySchema#' },
        response: { 200: { $ref: 'identityProviderSchema#' } }
      }
    },
    {
      method: 'DELETE',
      path: '/:id/identity-providers/:key',
      requireCapability: 'tenants',
      handler: 'identityProviders.remove',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Remove an identity provider from a tenant',
        description: 'Removes the row and its secret',
        params: { $ref: 'identityProviderParamsSchema#' },
        response: { 200: { $ref: 'defaultResponse#' } }
      }
    }
  ]
}
