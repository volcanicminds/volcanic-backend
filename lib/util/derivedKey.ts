import { hkdfSync, randomBytes } from 'crypto'

const keys = new Map<string, { from: string | undefined; key: Buffer }>()

/**
 * A key of its own for each use, derived from `JWT_SECRET` with HKDF under `label`, so there is no
 * second secret to manage and no two uses share a key. Another `JWT_SECRET` gives other keys.
 * Without one the key is random and lasts as long as the process: what it signs is never forgeable,
 * not even in a process that signs nothing else.
 */
export function derivedKey(label: string): Buffer {
  const from = process.env.JWT_SECRET || undefined
  const known = keys.get(label)
  if (known && known.from === from) return known.key
  const key = from ? Buffer.from(hkdfSync('sha256', from, '', label, 32)) : randomBytes(32)
  keys.set(label, { from, key })
  return key
}
