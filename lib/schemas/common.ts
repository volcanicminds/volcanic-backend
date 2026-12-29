//
// The reserved parameters of a Magic Query (docs/MAGIC_QUERY_V5.md §2). All strings, numbers and
// flags included: a tighter type would answer a wrong value with a generic FST_ERR_VALIDATION
// before the query layer can refuse it with its own QUERY_* code.
//
export const getQueryParamsSchema = {
  $id: 'getQueryParamsSchema',
  type: 'object',
  nullable: true,
  properties: {
    _page: { type: 'string', description: 'Page **number**, from 1 (default 1)' },
    _pageSize: { type: 'string', description: 'Page **size**, clamped to the maximum of the route (default 25)' },
    _after: {
      type: 'string',
      description: 'The primary key of the last row already read: the page starts after it. Only when the order is the primary key'
    },
    _sort: { type: 'string', description: 'Fields to sort by, comma separated, `-` for descending (like `_sort=-createdAt,email`)' },
    _fields: { type: 'string', description: 'Fields to return, comma separated (default all)' },
    _count: { type: 'string', description: '`false` skips the exact total: `v-hasMore` says whether another page follows (default `true`)' },
    _logic: { type: 'string', description: 'How the conditions combine, by alias (like `_logic=(a OR b)`; default all in AND)' },
    _withDeleted: { type: 'string', description: '`true` includes soft-deleted rows, where the route allows it (default `false`)' }
  }
}

export const onlyIdSchema = {
  $id: 'onlyIdSchema',
  type: 'object',
  nullable: true,
  properties: {
    id: { type: 'string', description: 'Entity id' }
  },
  required: ['id']
}

export const onlyCodeSchema = {
  $id: 'onlyCodeSchema',
  type: 'object',
  nullable: true,
  properties: {
    code: { type: 'string', description: 'Code' }
  },
  required: ['code']
}

export const onlyEmailSchema = {
  $id: 'onlyEmailSchema',
  type: 'object',
  nullable: true,
  properties: {
    email: { type: 'string', description: 'Email address' }
  },
  required: ['email']
}

export const onlyPasswordSchema = {
  $id: 'onlyPasswordSchema',
  type: 'object',
  nullable: true,
  properties: {
    password: { type: 'string', description: 'Password' }
  },
  required: ['password']
}

export const blockBodySchema = {
  $id: 'blockBodySchema',
  type: 'object',
  nullable: true,
  properties: {
    reason: { type: 'string', description: 'Reason' }
  }
}

export const defaultResponse = {
  $id: 'defaultResponse',
  type: 'object',
  description: 'Default response',
  nullable: true,
  properties: {
    ok: { type: 'boolean' }
  }
}
