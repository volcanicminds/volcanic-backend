import { customAlphabet } from 'nanoid'
import { envInt } from './env.js'

const nanoid = customAlphabet('AaBbCcDdEeFfGgHhIiJjKkLlMmNnOoPpQqRrSsTtUuVvWwXxYyZz0123456789')

export function newAuthCode() {
  return nanoid(envInt('AUTH_CODE_SIZE', 10))
}
