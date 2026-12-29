export default {
  config: {
    title: 'Health functions',
    description: 'Health functions',
    controller: 'controller',
    tags: ['health'],
    // Probes for load balancers and container runtimes, answering `{ ok }`: no rows for a console to draw.
    manifest: { exclude: true }
  },
  routes: [
    {
      method: 'GET',
      path: '/',
      // A health check answers before anyone is authenticated, on either plane.
      roles: ['public'],
      handler: 'health.check',
      middlewares: [],
      config: {
        title: 'Health check service',
        description: 'Health check service',
        scope: 'control',
        response: {
          200: { $ref: 'defaultResponse#' }
        }
      }
    },
    {
      method: 'GET',
      path: '/ready',
      roles: ['public'],
      handler: 'health.ready',
      middlewares: [],
      config: {
        title: 'Readiness check service',
        description: 'Whether this instance can take traffic: 503 while it closes, or when the control database does not answer',
        scope: 'control',
        response: {
          200: { $ref: 'defaultResponse#' }
        }
      }
    }
  ]
}
