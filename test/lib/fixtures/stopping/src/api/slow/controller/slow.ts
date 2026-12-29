import { say } from '../../../say.js'

export async function find() {
  say('request begins')
  await new Promise((resolve) => (process.env.STUCK ? undefined : setTimeout(resolve, 500)))
  say('request ends')
  return { ok: true }
}
