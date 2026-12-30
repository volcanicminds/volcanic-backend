export default {
  config: {
    title: 'User functions',
    description: 'User functions',
    controller: 'controller',
    tags: ['users'],
    version: false,
    manifest: {
      group: 'system',
      // `email`, not first and last name: the v5 `user` table has no name columns, and a title
      // built from absent fields draws every user in the console as a blank row.
      resource: { name: 'user', titleField: 'email', subtitleField: 'username' }
    }
  },
  routes: [
    {
      method: 'GET',
      path: '/',
      requireCapability: 'users',
      handler: 'user.find',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Find users',
        description: 'Get users',
        query: { $ref: 'getQueryParamsSchema' },
        response: {
          200: {
            description: 'Default response',
            type: 'array',
            items: { $ref: 'userSchema#' }
          }
        }
      }
    },
    {
      method: 'GET',
      path: '/count',
      requireCapability: 'users',
      handler: 'user.count',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Count users',
        description: 'Count users',
        response: {
          200: {
            description: 'Default response',
            type: 'number'
          }
        }
      }
    },
    {
      method: 'GET',
      path: '/roles',
      // Authenticated-only BY DESIGN (any logged-in user). `roles: []` + the
      // isAuthenticated middleware => 401 anonymous, 200 authenticated. Do NOT make
      // this public: it exposes the role taxonomy, which anonymous callers don't need.
      roles: [],
      handler: 'user.getRoles',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Get all roles',
        description: 'Get all roles',
        response: {
          200: {
            description: 'Default response',
            type: 'array',
            items: { $ref: 'roleSchema#' }
          }
        }
      }
    },
    {
      method: 'GET',
      path: '/:id',
      requireCapability: 'users',
      handler: 'user.findOne',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Find user',
        description: 'Get user by id',
        params: { $ref: 'globalParamsSchema#' },
        response: {
          200: {
            description: 'Default response',
            $ref: 'userSchema#'
          }
        }
      }
    },
    {
      method: 'PUT',
      path: '/:id',
      requireCapability: 'users',
      handler: 'user.update',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Update user',
        description: 'Updates a user by id; never the password',
        params: { $ref: 'globalParamsSchema#' },
        body: { $ref: 'userUpdateBodySchema#' },
        response: {
          200: {
            description: 'Default response',
            $ref: 'userSchema#'
          }
        }
      }
    },
    {
      method: 'POST',
      path: '/',
      requireCapability: 'users',
      handler: 'user.create',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Create a user',
        description: 'Creates a new user',
        body: { $ref: 'userBodySchema#' },
        response: {
          200: {
            description: 'Default response',
            $ref: 'userSchema#'
          }
        }
      }
    },
    {
      method: 'DELETE',
      path: '/:id',
      requireCapability: 'users',
      handler: 'user.remove',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Delete user',
        description: 'Deletes user by id',
        params: { $ref: 'globalParamsSchema#' },
        response: {
          200: {
            description: 'Default response',
            $ref: 'userSchema#'
          }
        }
      }
    },
    {
      method: 'GET',
      path: '/me',
      roles: [],
      handler: 'user.getCurrentUser',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Get current user',
        description: 'Get current user',
        response: {
          200: { $ref: 'userSchema#' }
        }
      }
    },
    {
      method: 'PUT',
      path: '/me',
      roles: [],
      handler: 'user.updateCurrentUser',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Update current user',
        description: 'Update current user',
        body: { $ref: 'currentUserBodySchema#' },
        response: {
          200: {
            description: 'Default response',
            $ref: 'userSchema#'
          }
        }
      }
    },
    {
      method: 'GET',
      path: '/is-admin',
      roles: [],
      handler: 'user.isAdmin',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Check if is an admin',
        description: 'Check if the current user is an admin',
        response: {
          200: { $ref: 'isAdminSchema#' }
        }
      }
    },
    {
      method: 'POST',
      path: '/:id/block',
      requireCapability: 'users',
      handler: 'user.block',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Block a user by id',
        description: 'Block a user by id',
        params: { $ref: 'onlyIdSchema#' },
        body: { $ref: 'blockBodySchema#' },
        response: {
          200: { $ref: 'defaultResponse#' }
        }
      }
    },
    {
      method: 'POST',
      path: '/:id/approve',
      requireCapability: 'users',
      handler: 'user.approve',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Approve a waiting account by id',
        description: 'Ends the wait of an account created under the `approval` mode; list them with `approved=false`',
        params: { $ref: 'onlyIdSchema#' },
        response: {
          200: { $ref: 'defaultResponse#' }
        }
      }
    },
    {
      method: 'POST',
      path: '/:id/unblock',
      requireCapability: 'users',
      handler: 'user.unblock',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Unblock a user by id',
        description: 'Unblock a user by id',
        params: { $ref: 'onlyIdSchema#' },
        response: {
          200: { $ref: 'defaultResponse#' }
        }
      }
    },
    {
      method: 'POST',
      path: '/:id/mfa/reset',
      requireCapability: 'users',
      handler: 'user.resetMfaByAdmin',
      middlewares: ['global.isAuthenticated'],
      freshAuth: true,
      config: {
        title: 'Reset MFA for specific user',
        description: 'Disable MFA for a specific user (Admin only). Needs a fresh step-up.',
        params: { $ref: 'globalParamsSchema#' },
        response: {
          200: { $ref: 'defaultResponse#' }
        }
      }
    },
    {
      method: 'POST',
      path: '/:id/password/reset',
      requireCapability: 'users',
      handler: 'user.resetPasswordByAdmin',
      middlewares: ['global.isAuthenticated'],
      freshAuth: true,
      config: {
        title: 'Reset password for specific user',
        description:
          'Admin can reset password for a specific user. Requires config option allow_admin_change_password_users to be enabled, and a fresh step-up.',
        params: { $ref: 'globalParamsSchema#' },
        body: {
          type: 'object',
          required: ['password'],
          properties: {
            password: { type: 'string' }
          }
        },
        response: {
          200: { $ref: 'defaultResponse#' }
        }
      }
    },
    // External identities of a user, managed by the administrator.
    {
      method: 'GET',
      path: '/:id/identities',
      requireCapability: 'users',
      handler: 'identities.list',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'External identities of a user',
        description: 'The provider accounts linked to this user',
        params: { $ref: 'globalParamsSchema#' },
        response: { 200: { $ref: 'externalIdentityListSchema#' } }
      }
    },
    {
      method: 'POST',
      path: '/:id/identities',
      requireCapability: 'users',
      handler: 'identities.create',
      middlewares: ['global.isAuthenticated'],
      freshAuth: true,
      config: {
        title: 'Link an external identity to a user',
        description: 'Provider, issuer and subject: never an address alone. Needs a fresh step-up.',
        params: { $ref: 'globalParamsSchema#' },
        body: { $ref: 'externalIdentityBodySchema#' },
        response: { 201: { $ref: 'externalIdentitySchema#' } }
      }
    },
    {
      method: 'DELETE',
      path: '/:id/identities/:linkId',
      requireCapability: 'users',
      handler: 'identities.remove',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Unlink an external identity from a user',
        description: 'Removes one link of this user',
        params: { $ref: 'externalIdentityParamsSchema#' },
        response: { 200: { $ref: 'defaultResponse#' } }
      }
    }
  ]


}
