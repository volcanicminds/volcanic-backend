//
// The two rules every door that writes a credential shares: what a new password must be, and the
// one spelling of an address.
//
import { expect } from 'expect'
import { MAX_PASSWORD_BYTES, passwordRefusal } from '../../lib/util/regexp.js'
import { normalizeEmail } from '../../lib/util/email.js'
import { normalizeEmail as normalizeInTheDataLayer } from '../../lib/database/email.js'
import { userBodySchema } from '../../lib/schemas/user.js'

describe('util · the rule of a new password', () => {
  it('takes spaces and the letters of any alphabet', () => {
    for (const password of ['Str0ng-passw0rd!', 'Four words, 1 Rule', 'Perché-No-7', 'Пароль-Мой-7', 'Ünïcode 42!']) {
      expect([password, passwordRefusal(password)]).toEqual([password, null])
    }
  })

  it('asks for eight characters, both cases, a digit and a special one', () => {
    for (const password of ['Aa1!xyz', 'str0ng-passw0rd!', 'STR0NG-PASSW0RD!', 'Strong-password!', 'Str0ngpassw0rd', 'Str0ng passw0rd']) {
      expect([password, passwordRefusal(password)]).toEqual([password, 'Password not valid'])
    }
  })

  it('counts the limit in bytes, which is what the hash reads', () => {
    const exact = `Aa1!${'x'.repeat(MAX_PASSWORD_BYTES - 4)}`
    expect(passwordRefusal(exact)).toBeNull()
    expect(passwordRefusal(`${exact}x`)).toBe('Password not valid: longer than 72 bytes')
    // 40 characters and 76 bytes.
    expect(passwordRefusal(`Aa1!${'è'.repeat(36)}`, 'New password')).toBe('New password not valid: longer than 72 bytes')
  })

  it('refuses what is not a string, the text of a missing value included', () => {
    for (const value of [undefined, null, '', 12345678, {}, 'undefined', 'null']) {
      expect(passwordRefusal(value)).toBe('Password not valid')
    }
  })
})

describe('util · the one spelling of an address', () => {
  it('is the same in the core and in the data layer, which cannot import each other', () => {
    for (const value of ['  Anna@Acme.TEST ', 'anna@acme.test', '', null, undefined, 42]) {
      expect(normalizeInTheDataLayer(value)).toBe(normalizeEmail(value))
    }
    expect(normalizeEmail('  Anna@Acme.TEST ')).toBe('anna@acme.test')
    expect(normalizeEmail(undefined)).toBe('')
  })
})

describe('schemas · the body of a user', () => {
  it('has no column of the block, which has routes of its own', () => {
    expect(Object.keys(userBodySchema.properties).filter((name) => name.startsWith('blocked'))).toEqual([])
  })
})
