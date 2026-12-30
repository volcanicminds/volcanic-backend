//
// The change log as it leaves the server: the columns of the table, plus `actor`, the name of who
// wrote. A column added later does not reach a client until it is written here.
//
export const changeLogSchema = {
  $id: 'changeLogSchema',
  type: 'object',
  properties: {
    id: { type: 'string' },
    createdAt: { type: 'string', format: 'date-time' },
    actor: { type: 'string', nullable: true },
    status: { type: 'string', enum: ['create', 'update', 'delete'] },
    entityName: { type: 'string' },
    entityId: { type: 'string' },
    // `old` is there only when it was captured, and neither value is for a redacted field.
    contents: {
      type: 'array',
      items: {
        type: 'object',
        properties: { key: { type: 'string' }, old: {}, new: {}, redacted: { type: 'boolean' } }
      }
    },
    userId: { type: 'string', nullable: true },
    tokenId: { type: 'string', nullable: true },
    impersonationId: { type: 'string', nullable: true }
  }
}
