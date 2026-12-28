//
// Every way a query can be wrong, with a stable machine-readable code.
//
// The list is the point of this file. A malformed query is never answered by quietly running
// a different one: that returns a plausible result set for a question nobody asked, which is
// worse than an error because nobody notices.
//
export type QueryErrorCode =
  | 'QUERY_UNKNOWN_FIELD'
  | 'QUERY_UNKNOWN_OPERATOR'
  | 'QUERY_OPERATOR_NOT_APPLICABLE'
  | 'QUERY_INVALID_VALUE'
  | 'QUERY_EMPTY_VALUE'
  | 'QUERY_SENSITIVE_FIELD'
  | 'QUERY_RELATION_NOT_ALLOWED'
  | 'QUERY_INVALID_RANGE'
  | 'QUERY_LOGIC_INVALID'
  | 'QUERY_LOGIC_TOO_COMPLEX'
  | 'QUERY_LOGIC_UNKNOWN_ALIAS'
  | 'QUERY_LOGIC_UNUSED_ALIAS'
  | 'QUERY_LOGIC_MISSING_ALIAS'
  | 'QUERY_DUPLICATE_CONDITION'
  | 'QUERY_WITH_DELETED_NOT_ALLOWED'
  | 'QUERY_INVALID_PAGE'
  | 'QUERY_OFFSET_TOO_LARGE'
  | 'QUERY_AFTER_NOT_ALLOWED'

export class QueryError extends Error {
  readonly statusCode = 400
  readonly code: QueryErrorCode

  constructor(code: QueryErrorCode, message: string) {
    super(message)
    this.name = 'QueryError'
    this.code = code
  }
}

/** Names the offending parameter, never echoes the value: an error must not reflect input. */
export const queryError = (code: QueryErrorCode, message: string) => new QueryError(code, message)
