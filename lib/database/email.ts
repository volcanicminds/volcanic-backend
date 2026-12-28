import { sql, type Column, type SQL } from 'drizzle-orm'

/**
 * The one spelling of an address: trimmed, lowercase. Every address stored, looked up or compared
 * goes through it.
 *
 * This is the data layer's copy of `lib/util/email.ts`, for the reason written in
 * `lib/database/env.ts`.
 */
export const normalizeEmail = (value: unknown): string =>
  String(value ?? '')
    .trim()
    .toLowerCase()

/**
 * The row holding an address. The unique indexes are on `lower(email)`, so the comparison is on the
 * same expression: written against the bare column it would not use them.
 */
export const hasEmail = (email: Column, value: unknown): SQL => sql`lower(${email}) = ${normalizeEmail(value)}`
