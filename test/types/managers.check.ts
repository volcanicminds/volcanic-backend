//
// What the compiler must refuse of a manager written by a project. Nothing here runs: `npm run
// type-check` reads it, and a `@ts-expect-error` over a line that compiles is itself an error, so a
// contract loosened back to `any` fails the check.
//
import type { DataHandle, SystemUserManagement, TokenManagement, UserManagement, UserRecord } from '../../types/global.js'

declare const row: UserRecord
declare const handle: DataHandle

/** A row whole as the framework reads it, with columns of the project on top. */
export const accepted: Pick<UserManagement, 'retrieveUserById'> = {
  retrieveUserById: async () => ({ ...row, department: 'sales' })
}

export const withoutSubject: Pick<UserManagement, 'retrieveUserById'> = {
  // @ts-expect-error `externalId` is what a token names: a row without it signs tokens for "undefined"
  retrieveUserById: async () => ({ id: 'u1', email: 'a@acme.test', roles: [], confirmed: true, blocked: false })
}

export const rolesAsRows: Pick<UserManagement, 'retrieveUserByExternalId'> = {
  // @ts-expect-error roles are codes, not the rows of a roles table
  retrieveUserByExternalId: async () => ({ ...row, roles: [{ code: 'admin' }] })
}

export const operatorWithoutBlock: Pick<SystemUserManagement, 'retrieveSystemUserById'> = {
  // @ts-expect-error without `blocked` every door would read a blocked operator as free
  retrieveSystemUserById: async () => ({ id: 's1', externalId: 'x1', email: 'root@acme.test', roles: [] })
}

export const tokenWithoutSubject: Pick<TokenManagement, 'retrieveTokenById'> = {
  // @ts-expect-error an integration token is found by its `externalId` as well
  retrieveTokenById: async () => ({ id: 't1', name: 'ci', roles: [], blocked: false })
}

export async function reads(users: UserManagement) {
  const found = await users.retrieveUserById(handle, 'u1')
  // @ts-expect-error nobody may be found
  return found.externalId
}
