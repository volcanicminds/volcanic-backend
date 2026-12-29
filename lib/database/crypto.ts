import * as crypto from 'crypto'
import { promisify } from 'util'

//
// Encryption of the secrets the framework stores: the MFA seed of users and operators, the
// client secret of an identity provider, the external identity a login flow carries. Exported
// from `@volcanicminds/backend/db` for an application's own secrets.
//
// The derivation is asynchronous. `scryptSync` with N = 2^15 measured **82 ms of blocked
// event loop per derivation** on the survey machine, and it sits on the MFA verification
// path: at ten logins a second the process stops answering anything else. A memory-hard KDF
// with a per-record salt is the right choice, it just must not be synchronous.
//
// One format, `v2:salt:iv:authTag:ciphertext`, written and read. Anything else is refused, a
// value in clear included: returning it as it came would let an unencrypted secret pass for
// a decrypted one.
//
const ALGORITHM_GCM = 'aes-256-gcm'

const VERSION = 'v2'
const IV_LENGTH = 12 // GCM standard nonce
const SALT_LENGTH = 16 // per-record salt: identical plaintexts never share a key
const KEY_LENGTH = 32 // AES-256
const SCRYPT_N = 32768
const SCRYPT_r = 8
const SCRYPT_p = 1
// scrypt needs ~128*N*r bytes (~33.5 MB), above Node's 32 MB default.
const SCRYPT_MAXMEM = 64 * 1024 * 1024

const scrypt = promisify(crypto.scrypt) as (
  password: crypto.BinaryLike,
  salt: crypto.BinaryLike,
  keylen: number,
  options: crypto.ScryptOptions
) => Promise<Buffer>

function getSecret(): string {
  const secret = process.env.MFA_DB_SECRET || process.env.JWT_SECRET
  if (!secret) throw new Error('MFA_DB_SECRET (or JWT_SECRET) is not set: refusing to encrypt with no key')
  return String(secret)
}

/** The keys that only read, comma separated: what they sealed stays readable while it is sealed again. */
const previousSecrets = (): string[] =>
  (process.env.MFA_DB_SECRET_PREVIOUS || '')
    .split(',')
    .map((secret) => secret.trim())
    .filter(Boolean)

/** scrypt over the secret and the record's own salt, off the event loop. */
async function deriveKey(secret: string, salt: Buffer): Promise<Buffer> {
  return await scrypt(secret, salt, KEY_LENGTH, {
    N: SCRYPT_N,
    r: SCRYPT_r,
    p: SCRYPT_p,
    maxmem: SCRYPT_MAXMEM
  })
}

export async function encrypt(text: string): Promise<string> {
  if (!text) return text

  const salt = crypto.randomBytes(SALT_LENGTH)
  const iv = crypto.randomBytes(IV_LENGTH)
  const key = await deriveKey(getSecret(), salt)

  const cipher = crypto.createCipheriv(ALGORITHM_GCM, key, iv)
  const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])

  return [VERSION, salt.toString('hex'), iv.toString('hex'), cipher.getAuthTag().toString('hex'), encrypted.toString('hex')].join(':')
}

/** A value that stops existing at `expiresAt`: the deadline is sealed with it, so neither can be changed alone. */
export async function encryptUntil(text: string, expiresAt: Date): Promise<string> {
  return await encrypt(JSON.stringify({ text, expiresAt: expiresAt.getTime() }))
}

/**
 * What `encryptUntil` wrote, or null once its deadline passed. A value no key of this server opens
 * has ended too: it was to last minutes, and whoever wrote it can start again.
 */
export async function decryptUntil(sealed: string | null | undefined): Promise<string | null> {
  if (!sealed) return null
  let opened: string
  try {
    opened = await decrypt(sealed)
  } catch (error) {
    if (globalThis.log?.w) globalThis.log.warn(`A pending secret could not be read, and counts as expired: ${(error as Error)?.message}`)
    return null
  }
  const { text, expiresAt } = JSON.parse(opened) as { text: string; expiresAt: number }
  return expiresAt > Date.now() ? text : null
}

/**
 * Reads what `encrypt` writes and nothing else: a value in another format throws, and so does
 * a tampered one, on the authentication tag, which is the point of GCM.
 */
export async function decrypt(text: string): Promise<string> {
  return text ? (await open(text)).text : text
}

/**
 * `decrypt` for a value that stays stored: one a previous key sealed is handed to `store` sealed with
 * the current one, so a key leaves `MFA_DB_SECRET_PREVIOUS` once what it sealed has been used.
 *
 * Best effort: the value was read, and a write that fails is tried again at the next use.
 */
export async function decryptStored(text: string, store: (sealed: string) => Promise<unknown>): Promise<string> {
  const opened = await open(text)
  if (opened.stale) {
    try {
      await store(await encrypt(opened.text))
    } catch (error) {
      if (globalThis.log?.w) globalThis.log.warn(`A stored secret was not sealed again with the current key: ${(error as Error)?.message}`)
    }
  }
  return opened.text
}

/** The value, and whether a previous key opened it. The authentication tag says which key is the right one. */
async function open(text: string): Promise<{ text: string; stale: boolean }> {
  const parts = text.split(':')
  if (parts.length !== 5 || parts[0] !== VERSION) {
    throw new Error(`Not a value this framework encrypted: the stored format is ${VERSION}:salt:iv:authTag:ciphertext`)
  }

  const [, salt, iv, authTag, payload] = parts
  let refused: unknown
  for (const [age, secret] of [getSecret(), ...previousSecrets()].entries()) {
    const key = await deriveKey(secret, Buffer.from(salt, 'hex'))
    try {
      const decipher = crypto.createDecipheriv(ALGORITHM_GCM, key, Buffer.from(iv, 'hex'))
      decipher.setAuthTag(Buffer.from(authTag, 'hex'))
      return { text: decipher.update(Buffer.from(payload, 'hex'), undefined, 'utf8') + decipher.final('utf8'), stale: age > 0 }
    } catch (error) {
      refused ??= error
    }
  }
  throw refused
}
