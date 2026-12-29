//
// The name of a tenant's container: a schema, or a database under the `container` strategy.
//
// Postgres identifiers cannot be parameterized, so the name is always interpolated. It is settled
// ONCE, before it is stored, and the stored value is the used value: saving the raw name and using
// a sanitised one would let a registry row name a container that does not exist. A declared value
// that is not a name as it stands is refused, never adjusted.
//

/** What Postgres keeps of an identifier: a longer one is cut in silence, and two could share a container. */
export const LOCATOR_MAX_LENGTH = 63

/** Keeps a derived name off `public`, `information_schema`, the reserved words and the names of tables. */
const LOCATOR_PREFIX = 'tenant_'

/** The longest slug whose container name fits, for every schema that accepts one. */
export const SLUG_MAX_LENGTH = LOCATOR_MAX_LENGTH - LOCATOR_PREFIX.length

/** What a slug is made of, wherever one is accepted. */
export const SLUG_PATTERN = '^[a-z0-9_-]+$'

/**
 * What a declared name is made of. Lowercase only: an unquoted identifier folds to lowercase, so
 * a name with a capital would be two names, depending on who writes the statement.
 */
export const LOCATOR_PATTERN = '^[a-z_][a-z0-9_]*$'

/** The container name derived from a slug: a valid identifier by construction, whatever the slug holds. */
export const locatorFor = (slug: string): string => `${LOCATOR_PREFIX}${slug.replace(/[^a-z0-9_]/gi, '')}`

/** Whether a slug can name a container, for one that no schema has checked: a package's. */
export const isUsableSlug = (slug: string): boolean => new RegExp(SLUG_PATTERN).test(slug) && slug.length <= SLUG_MAX_LENGTH
