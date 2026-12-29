'use strict'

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
// This is the DATA LAYER's copy of `lib/util/env.ts`, and the duplication is deliberate for
// the same reason `lib/database/uuid.ts` duplicates the core's generator: the boundary checked
// in CI forbids the data layer from importing a runtime value out of the core, and forbids the
// core from importing one out of the data layer, so a shared module has nowhere to live that
// both sides may reach. Forty lines of a rule with no state is the cheaper of the two prices.
//

/**
 * A number given in code: refused with the name of its option when it is not a whole number from
 * `min`. There is a caller to tell, so nothing is guessed: `NaN` compares false with every bound.
 */
export function wholeNumber(option: string, value: unknown, min: number): number {
  if (!Number.isInteger(value) || (value as number) < min) {
    throw new Error(`${option} must be a whole number from ${min}, and it is ${typeof value === 'string' ? `'${value}'` : String(value)}`)
  }
  return value as number
}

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
