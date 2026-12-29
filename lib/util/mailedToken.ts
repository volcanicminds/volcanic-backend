//
// The tokens that reach a person by mail: the reset of a password and the confirmation of an address.
//
// Both are `<epochSeconds>.<random>` and carry their own deadline. The database recognises them by the
// SHA-256 of the whole string (lib/database/managers/user.ts), so the prefix of a token that found
// its row is the one it was minted with: an edited deadline is another string, and matches nothing.
//
const DEFAULT_RESET_PASSWORD_TOKEN_TTL = 3600
const DEFAULT_CONFIRMATION_TOKEN_TTL = 24 * 60 * 60

/** Reset-token TTL in seconds, applied when /auth/forgot-password mints the token. */
export function resetPasswordTokenTtl(): number {
  return Number(global.config?.options?.reset_password_token_ttl) || DEFAULT_RESET_PASSWORD_TOKEN_TTL
}

/** Confirmation-token TTL in seconds, applied when an account is created unconfirmed and when it asks for another. */
export function confirmationTokenTtl(): number {
  return Number(global.config?.options?.confirmation_token_ttl) || DEFAULT_CONFIRMATION_TOKEN_TTL
}

/** Fails closed: a token without a readable deadline counts as expired. */
export function isMailedTokenExpired(code: unknown): boolean {
  const expiresAt = Number(String(code ?? '').split('.')[0])
  if (!Number.isFinite(expiresAt)) return true
  return Date.now() / 1000 > expiresAt
}
