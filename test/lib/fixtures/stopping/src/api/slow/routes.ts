export default {
  config: { title: 'Slow', description: 'Slow', controller: 'controller', tags: ['slow'] },
  routes: [{ method: 'GET', path: '/', roles: ['public'], handler: 'slow.find', middlewares: [] }]
}
