/**
 * The one spelling of an address: trimmed, lowercase. Every address stored, looked up or compared
 * goes through it.
 *
 * `lib/database/email.ts` is the data layer's copy, for the reason written in `lib/database/env.ts`.
 */
export const normalizeEmail = (value: unknown): string =>
  String(value ?? '')
    .trim()
    .toLowerCase()
