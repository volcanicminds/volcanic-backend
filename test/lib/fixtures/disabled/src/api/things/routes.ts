export default {
  config: { title: 'Things', description: 'Things', controller: 'controller', tags: ['things'] },
  routes: [{ method: 'GET', path: '/off', roles: ['public'], handler: 'nowhere.off', middlewares: [], config: { enable: false } }]
}
