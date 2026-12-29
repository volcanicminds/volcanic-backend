const route = (method: string, path: string, handler: string, more: object = {}) => ({
  method,
  path,
  handler,
  roles: ['public'],
  middlewares: [],
  ...more
})

export default {
  config: { title: 'Things', description: 'Things', controller: 'controller', tags: ['things'] },
  routes: [
    route('GET', '/', 'things.find'),
    route('GET', '/', 'things.findAgain'),
    route('POST', '/', 'things.missing'),
    route('GET', '/throwing', 'throwing.find'),
    route('GET', '/nowhere', 'nowhere.find'),
    route('GET', '/off', 'nowhere.off', { config: { enable: false } })
  ]
}
