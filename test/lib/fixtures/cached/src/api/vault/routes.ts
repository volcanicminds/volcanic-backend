// A cached route behind a middleware of its own that refuses the caller.
export default {
  config: { title: 'Vault', description: 'A cached route with its own gate', controller: 'controller', tags: ['vault'] },
  routes: [
    {
      method: 'GET',
      path: '/',
      roles: [],
      handler: 'vault.read',
      middlewares: ['gate'],
      cache: true,
      config: { title: 'Read the vault' }
    }
  ]
}
