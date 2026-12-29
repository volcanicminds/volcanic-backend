export default {
  config: { title: 'Echo', description: 'Echo', controller: 'controller', tags: ['echo'] },
  routes: [{ method: 'POST', path: '/', roles: ['public'], handler: 'echo.answer', middlewares: [] }]
}
