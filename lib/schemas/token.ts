export const tokenCreateBodySchema = {
  $id: 'tokenCreateBodySchema',
  type: 'object',
  required: ['name', 'expiresAt'],
  properties: {
    name: { type: 'string' },
    description: { type: 'string' },
    // `null` for a token that never expires: a machine credential without an expiry is a choice
    // the caller writes down, not a field it forgot (docs/API_V5.md §4).
    expiresAt: { type: 'string', format: 'date-time', nullable: true },
    roles: { type: 'array', items: { type: 'string' } }
  }
}

export const tokenUpdateBodySchema = {
  $id: 'tokenUpdateBodySchema',
  type: 'object',
  nullable: true,
  properties: {
    name: { type: 'string' },
    description: { type: 'string' },
    roles: { type: 'array', items: { type: 'string' } },
    // As in `userBodySchema`: the condition of the update, never a value.
    version: { type: 'integer', readOnly: true }
  }
}

export const tokenSchema = {
  $id: 'tokenSchema',
  type: 'object',
  nullable: true,
  properties: {
    id: { type: 'string' },
    externalId: { type: 'string' },
    name: { type: 'string' },
    description: { type: 'string' },
    expiresAt: { type: 'string', format: 'date-time', nullable: true },
    roles: { type: 'array', items: { type: 'string' } },
    version: { type: 'number' }
  }
}

// The answer to a creation, and only to it: the bearer is not stored, so no other route can
// return it.
export const tokenCreatedSchema = {
  $id: 'tokenCreatedSchema',
  type: 'object',
  properties: {
    ...tokenSchema.properties,
    token: { type: 'string' }
  }
}

export const tokenPairingCodeSchema = {
  $id: 'tokenPairingCodeSchema',
  type: 'object',
  properties: {
    code: { type: 'string' },
    expiresAt: { type: 'string', format: 'date-time' }
  }
}

export const tokenPairBodySchema = {
  $id: 'tokenPairBodySchema',
  type: 'object',
  required: ['code', 'jwk'],
  properties: {
    code: { type: 'string', maxLength: 64 },
    // The public key the bearer is bound to (RFC 9449): Ed25519 (`OKP`) or P-256 (`EC`).
    jwk: {
      type: 'object',
      required: ['kty', 'crv', 'x'],
      properties: {
        kty: { type: 'string', maxLength: 8 },
        crv: { type: 'string', maxLength: 16 },
        x: { type: 'string', maxLength: 64 },
        y: { type: 'string', maxLength: 64 }
      }
    }
  }
}

// The bearer alone: whoever holds a code learns nothing else about the token.
export const tokenPairedSchema = {
  $id: 'tokenPairedSchema',
  type: 'object',
  properties: { token: { type: 'string' } }
}
