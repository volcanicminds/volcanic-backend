/* eslint-disable @typescript-eslint/no-explicit-any */
//
// The configuration merge. The first test guards against a consumer declaring one key inside a
// nested block and silently losing that block's siblings.
//
import { expect } from 'expect'
import { deepMerge, withDefaults } from '../../lib/util/merge.js'
import { normalizeOptions, load } from '../../lib/loader/general.js'

describe('lib/util/merge · deepMerge', () => {
  it('keeps the siblings a consumer did not mention (D-21)', () => {
    const base = { tenants: { strategy: 'container', resolver: 'header', headerKey: 'x-tenant-id' } }
    const merged = deepMerge(base, { tenants: { strategy: 'schema' } })

    expect(merged.tenants).toEqual({ strategy: 'schema', resolver: 'header', headerKey: 'x-tenant-id' })
  })

  it('merges more than one level down', () => {
    const base = { tenants: { containers: { maxOpen: 20, poolMax: 2 } } }
    const merged = deepMerge(base, { tenants: { containers: { maxOpen: 5 } } })

    expect(merged.tenants.containers).toEqual({ maxOpen: 5, poolMax: 2 })
  })

  it('replaces arrays instead of concatenating them', () => {
    const merged = deepMerge({ origins: ['a', 'b'] }, { origins: ['c'] })

    // An allowlist the consumer writes is the allowlist. Appending to a framework default
    // would silently keep an origin they meant to drop.
    expect(merged.origins).toEqual(['c'])
  })

  it('clears with null and ignores undefined', () => {
    const base = { a: 1, b: 2 }
    expect(deepMerge(base, { a: null }).a).toBeNull()
    expect(deepMerge(base, { b: undefined }).b).toBe(2)
  })

  it('does not walk into the prototype', () => {
    const merged: any = deepMerge({ safe: true }, JSON.parse('{"__proto__": {"polluted": true}}'))

    expect(merged.safe).toBe(true)
    expect(({} as any).polluted).toBeUndefined()
    expect(Object.getPrototypeOf(merged).polluted).toBeUndefined()
  })

  it('replaces non-plain values wholesale', () => {
    const when = new Date('2026-09-07T00:00:00Z')
    expect(deepMerge({ when: new Date(0) }, { when }).when).toBe(when)
  })
})

describe('lib/util/merge · withDefaults', () => {
  it('keeps what the first side declares, `null`, `false` and a list included, and adds what it leaves out', () => {
    const own = { a: null, b: false, list: ['x'], deep: { one: 1, gone: undefined } }
    const merged = withDefaults(own, { a: 1, b: true, list: ['y', 'z'], deep: { one: 2, two: 2, gone: 3 }, extra: 'e' })

    expect(merged).toEqual({ a: null, b: false, list: ['x'], deep: { one: 1, two: 2, gone: 3 }, extra: 'e' })
  })

  it('puts the keys of the first side first, at every depth', () => {
    const merged = withDefaults({ z: 1, deep: { y: 1 } }, { a: 1, deep: { b: 1, y: 2 }, z: 2 })

    expect(Object.keys(merged)).toEqual(['z', 'deep', 'a'])
    expect(Object.keys(merged.deep)).toEqual(['y', 'b'])
  })

  it('writes to neither side', () => {
    const own = { deep: { one: 1 } }
    const defaults = { deep: { two: 2 }, other: { three: 3 } }
    withDefaults(own, defaults)

    expect(own).toEqual({ deep: { one: 1 } })
    expect(defaults).toEqual({ deep: { two: 2 }, other: { three: 3 } })
  })

  it('does not reach the prototype', () => {
    const merged = withDefaults({ deep: {} }, JSON.parse('{ "__proto__": { "bad": 1 }, "deep": { "__proto__": { "bad": 1 } } }'))

    expect((merged as any).bad).toBeUndefined()
    expect((merged.deep as any).bad).toBeUndefined()
    expect(({} as any).bad).toBeUndefined()
  })
})

describe('lib/loader/general · normalizeOptions', () => {
  it('leaves a single-tenant deployment single-tenant', () => {
    expect(normalizeOptions({ tenants: null } as any).tenants).toBeNull()
    expect(normalizeOptions({} as any).tenants).toBeUndefined()
  })

  it('fills the tenant defaults only when the block is declared', () => {
    const options: any = normalizeOptions({ tenants: { strategy: 'schema', engine: 'postgres' } } as any)

    expect(options.tenants.resolver).toBe('header')
    expect(options.tenants.headerKey).toBe('x-tenant-id')
    expect(options.tenants.containers.poolMax).toBe(2)
    expect(options.tenants.migrations.checkOnResolve).toBe(true)
    // Not filled on purpose: it has an environment variable, and a value written here
    // would be "configured" for everyone, so the variable would never be read.
    expect(options.tenants.containers.maxOpen).toBeUndefined()
  })

  it('does not overwrite what the consumer declared', () => {
    const options: any = normalizeOptions({
      tenants: { strategy: 'schema', engine: 'postgres', resolver: 'subdomain', containers: { maxOpen: 4 } }
    } as any)

    expect(options.tenants.resolver).toBe('subdomain')
    expect(options.tenants.containers.maxOpen).toBe(4)
    expect(options.tenants.containers.poolMax).toBe(2) // il default sopravvive accanto
  })
})

//
// The defaults are one file, and what that file says is what `load()` returns: a shorter copy as
// the merge base would drift from it.
//
describe('lib/loader/general · load', () => {
  before(() => {
    ;(global as any).log = (global as any).log || {}
  })

  it('returns the framework defaults whole, not a second list that forgot half of them', async () => {
    const { options }: any = await load()

    expect(options.mfa_policy).toBeDefined()
    expect(options.reset_password_token_ttl).toBeGreaterThan(0)
    expect(options.impersonation_ttl).toBeGreaterThan(0)
    expect(typeof options.export_directory).toBe('string')
    expect(options.control.engine).toBeDefined()
    expect(options.control.schema).toBeDefined()
    expect(options.control.pool.max).toBeGreaterThan(0)
    expect(options.tenants).toBeNull()
  })

  it('has no key for the emergency MFA reset, which is environment-only (T-10.6)', async () => {
    const { options }: any = await load()

    expect('mfa_admin_forced_reset_email' in options).toBe(false)
    expect('mfa_admin_forced_reset_until' in options).toBe(false)
  })
})
