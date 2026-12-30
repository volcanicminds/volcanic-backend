'use strict'

import { readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'

/**
 * Adds to the environment the variables of a `.env` file; one already set wins, an empty one too.
 * No file is a normal start, a file that cannot be read stops it. Not `process.loadEnvFile`, which
 * loses the first variable of a file saved with a byte order mark.
 */
export function loadEnvFile(file = '.env'): void {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
    throw e
  }
  for (const [name, value] of Object.entries(parseEnv(text.replace(/^\uFEFF/, '')))) process.env[name] ??= value
}

//
// Reading a number out of the environment, once and in one place.
//
// The rule this file serves is an invariant, not a preference: **the declared default is what
// the code does**, and no field is typed, documented and never read.
//
// So a helper, and its whole job is refusing to be clever: a value that does not parse falls
// back to the default and **says so**, because the failure mode of silence here is a limit
// nobody set behaving like a limit somebody chose.
//
// `lib/database/env.ts` is the data layer's copy of this file. See the note there.
//

/**
 * A positive integer from the environment, or the default. Zero is read only where the caller
 * declares `min: 0`, because there it means something (no limit, no tolerance): anywhere else it
 * is a mistake, and the default holds.
 */
export function envInt(name: string, fallback: number, opts: { min?: number; max?: number } = {}): number {
  const raw = process.env[name]
  if (raw === undefined || String(raw).trim() === '') return fallback

  const { min, max } = opts
  const value = Number(raw)
  if (!Number.isInteger(value) || value < (min === 0 ? 0 : 1)) {
    const accepted = min === 0 ? 'zero or a positive integer' : 'a positive integer'
    if (globalThis.log?.w) globalThis.log.warn(`${name}='${raw}' is not ${accepted}: using ${fallback}`)
    return fallback
  }

  // Clamped rather than refused, and reported: a limit typed one digit too long should not
  // stop an instance from starting, and should not silently become what was typed either.
  if (min !== undefined && value < min) {
    if (globalThis.log?.w) globalThis.log.warn(`${name}=${value} is below the minimum ${min}: using ${min}`)
    return min
  }
  if (max !== undefined && value > max) {
    if (globalThis.log?.w) globalThis.log.warn(`${name}=${value} is above the maximum ${max}: using ${max}`)
    return max
  }
  return value
}
