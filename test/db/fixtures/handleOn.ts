/* eslint-disable @typescript-eslint/no-explicit-any */
import type { PostgresProvider } from '../../../lib/database/adapters/postgres/index.js'

/**
 * A handle given back as soon as it is opened, so that nothing has to be closed at the end. Only for
 * a test that opens no other container while it uses it: what nobody holds may be closed.
 */
export async function handleOn(provider: PostgresProvider, locator: string, tenantId: string): Promise<any> {
  const scope = { requestId: 'test' }
  try {
    return await provider.forLocator(locator, tenantId, scope)
  } finally {
    await provider.releaseRequestScope(scope)
  }
}
