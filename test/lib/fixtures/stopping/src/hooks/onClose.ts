import { say } from '../say.js'

export default async () => {
  say('hook')
  if (process.env.HOOK_FAILS) throw new Error('the hook failed')
}
