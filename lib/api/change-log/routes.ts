//
// The change log of the container the request works on: what the tracked routes changed, by whom
// and when. Read-only: rows are written by the tracker (lib/util/tracker.ts), never by a client.
//
// `change-log` is a capability of its own because a row carries the old and the new values of any
// tracked entity: whoever holds it reads them without the roles those entities ask for.
//
export default {
  config: {
    title: 'Change log',
    description: 'What the tracked routes changed, by whom and when',
    controller: 'controller',
    tags: ['change-log'],
    version: false,
    manifest: {
      group: 'system',
      resource: { name: 'changeLog', titleField: 'entityName', subtitleField: 'createdAt' }
    }
  },
  routes: [
    {
      method: 'GET',
      path: '/',
      requireCapability: 'change-log',
      handler: 'changeLog.find',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Find change log entries',
        description: 'Magic Query over the fields of the change log: entityName, entityId, status, userId, tokenId, createdAt',
        query: { $ref: 'getQueryParamsSchema' },
        response: {
          200: { description: 'Default response', type: 'array', items: { $ref: 'changeLogSchema#' } }
        }
      }
    },
    {
      method: 'GET',
      path: '/count',
      requireCapability: 'change-log',
      handler: 'changeLog.count',
      middlewares: ['global.isAuthenticated'],
      config: {
        title: 'Count change log entries',
        description: 'Count',
        query: { $ref: 'getQueryParamsSchema' },
        response: { 200: { description: 'Default response', type: 'number' } }
      }
    }
  ]
}
