export const currentUserBodySchema = {
  $id: 'currentUserBodySchema',
  type: 'object',
  nullable: true,
  // Self-service profile edit only. `additionalProperties: false` rejects any other
  // field (roles, blocked, confirmed, password, externalId, mfa*) so a user cannot
  // mass-assign their way to privilege escalation. The controller also whitelists
  // these same fields as the real security boundary (defense in depth).
  additionalProperties: false,
  properties: {
    username: { type: 'string' }
  }
}

export const userBodySchema = {
  $id: 'userBodySchema',
  type: 'object',
  nullable: true,
  // What an administrator creates a user with. `additionalProperties: false` drops anything not
  // listed (e.g. externalId, mfaSecret, passwordChangedAt). `password` is hashed by createUser, and
  // is absent from the update (`userUpdateBodySchema`): credential changes go through the
  // dedicated hashed flows (change-password / reset-password). `blocked`, its reason and its
  // date are absent: `/block` and `/unblock` write them, with the guards and the end of the
  // signed tokens that go with them.
  additionalProperties: false,
  properties: {
    username: { type: 'string' },
    email: { type: 'string' },
    password: { type: 'string' },
    confirmed: { type: 'boolean' },
    // The version the row had when it was read: with it an update is refused (409 `VERSION_CONFLICT`)
    // when somebody changed the row meanwhile. Never a value to write, hence `readOnly`, which keeps
    // it out of the forms of the console.
    version: { type: 'integer', readOnly: true },
    roles: { type: 'array', items: { type: 'string' } },
    // Read by authorization policies, so set here under `users` and never by the person: not in
    // `currentUserBodySchema`. The whole map is replaced on update.
    attributes: {
      type: 'object',
      maxProperties: 32,
      propertyNames: { pattern: '^[a-z][a-z0-9_]*$', maxLength: 64 },
      additionalProperties: {
        type: 'array',
        minItems: 1,
        maxItems: 64,
        uniqueItems: true,
        items: { type: 'string', minLength: 1, maxLength: 128 }
      }
    }
  }
}

const { password: _createdWith, ...updatable } = userBodySchema.properties

/** What `PUT /users/:id` writes. The manifest compares the two bodies to tell a console which form asks for what. */
export const userUpdateBodySchema = {
  $id: 'userUpdateBodySchema',
  type: 'object',
  nullable: true,
  additionalProperties: false,
  properties: updatable
}

export const userSchema = {
  $id: 'userSchema',
  type: 'object',
  nullable: true,
  properties: {
    id: { type: 'string' },
    externalId: { type: 'string' },
    username: { type: 'string' },
    email: { type: 'string' },
    blocked: { type: 'boolean' },
    blockedReason: { type: 'string' },
    blockedAt: { type: 'string', format: 'date-time' },
    confirmed: { type: 'boolean' },
    confirmedAt: { type: 'string', format: 'date-time' },
    // False while a self-created account waits for an administrator.
    approved: { type: 'boolean' },
    approvedAt: { type: 'string', format: 'date-time' },
    roles: { type: 'array', items: { type: 'string' } },
    attributes: { type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } } },
    createdAt: { type: 'string', format: 'date-time' },
    version: { type: 'number' },
    updatedAt: { type: 'string', format: 'date-time' },
    mfaEnabled: { type: 'boolean' }
  }
}

export const isAdminSchema = {
  $id: 'isAdminSchema',
  type: 'object',
  nullable: true,
  properties: {
    isAdmin: { type: 'boolean' }
  }
}

export const roleSchema = {
  $id: 'roleSchema',
  type: 'object',
  nullable: true,
  properties: {
    code: { type: 'string' },
    name: { type: 'string' },
    description: { type: 'string' }
  }
}
