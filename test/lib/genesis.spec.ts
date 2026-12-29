/* eslint-disable @typescript-eslint/no-explicit-any */
import { expect } from 'expect'
import { ensureGenesisAdmin } from '../../lib/loader/genesis.js'

// Records what the genesis reconciliation asked the (fake) userManager to do. The real
// admin-code/config fall back to sensible defaults, so no shared globals are set here.
// `log?.i` still throws when `log` is undeclared: optional chaining guards a property, not
// an identifier. Declared here so this suite stands alone rather than relying on whichever
// other spec file mocha happened to load first.
;(global as any).log = {}

const CONTROL: any = { kind: 'control' }

function fakeManager(overrides: any = {}) {
  // Every call is recorded WITH the handle it received. Genesis runs before any
  // request exists, so if it could still reach a manager without a context, nothing at
  // request time would catch it.
  const calls: any = { created: null, promoted: null, confirmed: null, contexts: [] as any[] }
  const seen = (ctx: any) => calls.contexts.push(ctx)
  return {
    calls,
    isImplemented: () => true,
    countQuery: async (ctx: any, query: any) => {
      seen(ctx)
      // Two different questions reach the same method: how many admins exist, and whether
      // this container already has a sovereign.
      if (query && 'isFounder:eq' in query) return overrides.founders ?? 0
      calls.counted = query
      if (overrides.countFails) throw new Error('unreachable')
      return overrides.count ?? 0
    },
    retrieveUserByEmail: async (ctx: any) => {
      seen(ctx)
      return overrides.existing ?? null
    },
    createUser: async (ctx: any, data: any, created?: any) => {
      seen(ctx)
      calls.created = data
      const row = { id: 'new-id', ...data }
      if (created) await created('tx', row)
      return row
    },
    userConfirmation: async (ctx: any, u: any) => {
      seen(ctx)
      calls.confirmed = u
    },
    updateUserById: async (ctx: any, id: any, data: any) => {
      seen(ctx)
      calls.promoted = { id, data }
    }
  }
}

const serverWith = (um: any) =>
  ({
    userManager: um,
    provider: { control: async () => CONTROL }
  }) as any

// What the example environments, scripts and tests of these packages give a first administrator.
const PUBLISHED = ['Admin-rag-123456', 'Admin-pw-123456', 'Super-pw-123456', 'World-pw-123456', 'Suite-rag-123456', '71iD$k%3X#m4']

async function inProduction(run: () => Promise<void>) {
  const saved = process.env.NODE_ENV
  process.env.NODE_ENV = 'production'
  try {
    await run()
  } finally {
    if (saved === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = saved
  }
}

describe('loader/genesis — ensureGenesisAdmin', () => {
  const savedEmail = process.env.ADMIN_EMAIL
  const savedPw = process.env.ADMIN_PASSWORD


  afterEach(() => {
    if (savedEmail === undefined) delete process.env.ADMIN_EMAIL
    else process.env.ADMIN_EMAIL = savedEmail
    if (savedPw === undefined) delete process.env.ADMIN_PASSWORD
    else process.env.ADMIN_PASSWORD = savedPw
  })

  it('skips when no data layer is loaded', async () => {
    const um = fakeManager()
    let fatal = false
    // No provider: a core-only boot has nowhere to look for an administrator, so it says
    // nothing rather than failing the startup. What it must NOT do is look anyway.
    await ensureGenesisAdmin({ userManager: um } as any, { onFatal: () => (fatal = true) })
    expect(um.calls.created).toBeNull()
    expect(um.calls.contexts).toEqual([])
    expect(fatal).toBe(false)
  })

  it('passes the control plane to every manager call it makes', async () => {
    process.env.ADMIN_EMAIL = 'founder@x.com'
    process.env.ADMIN_PASSWORD = 'Given-pw-123'
    const um = fakeManager({ existing: null })
    await ensureGenesisAdmin(serverWith(um))
    expect(um.calls.contexts.length).toBeGreaterThan(0)
    expect(um.calls.contexts.every((c: any) => c === CONTROL)).toBe(true)
  })

  it('creates the founder when ADMIN_EMAIL is set and missing', async () => {
    process.env.ADMIN_EMAIL = 'founder@x.com'
    process.env.ADMIN_PASSWORD = 'Given-pw-123'
    const um = fakeManager({ existing: null })
    await ensureGenesisAdmin(serverWith(um))
    expect(um.calls.created.email).toBe('founder@x.com')
    expect(um.calls.created.roles).toEqual(['admin'])
    expect(um.calls.confirmed).toBeTruthy()
  })

  it("runs the project's onUserCreated on the founder it creates, as genesis and with no fields", async () => {
    process.env.ADMIN_EMAIL = 'founder@x.com'
    process.env.ADMIN_PASSWORD = 'Given-pw-123'
    const calls: any[] = []
    const server = { ...serverWith(fakeManager({ existing: null })), onUserCreated: async (tx: any, user: any, context: any) => void calls.push({ tx, user, ...context }) }
    await ensureGenesisAdmin(server as any)
    expect(calls).toEqual([{ tx: 'tx', user: expect.objectContaining({ email: 'founder@x.com' }), origin: 'genesis', fields: {} }])
  })

  it('names the founder by id or by the variable, and never writes an address in the log', async () => {
    process.env.ADMIN_EMAIL = 'founder@x.com'
    process.env.ADMIN_PASSWORD = 'Given-pw-123'
    const savedLog = (global as any).log
    const lines: string[] = []
    const keep = (line: string) => void lines.push(line)
    ;(global as any).log = { i: true, w: true, e: true, f: true, info: keep, warn: keep, error: keep, fatal: keep }
    try {
      for (const manager of [
        { existing: null },
        { existing: { id: 'u1', roles: ['public'] } },
        { existing: { id: 'u1', roles: ['public'] }, count: 1 },
        { existing: { id: 'u1', roles: ['admin'] }, founders: 1 }
      ]) {
        await ensureGenesisAdmin(serverWith(fakeManager(manager)))
      }
    } finally {
      ;(global as any).log = savedLog
    }
    expect(lines).toEqual([
      expect.stringContaining('the sovereign founder of ADMIN_EMAIL'),
      expect.stringContaining('reconciled user u1'),
      expect.stringContaining('user u1 does not hold admin'),
      expect.stringContaining('user u1 is admin')
    ])
    expect(lines.join('\n')).not.toContain('@')
  })

  it('promotes an existing non-admin founder', async () => {
    process.env.ADMIN_EMAIL = 'founder@x.com'
    const um = fakeManager({ existing: { id: 'u1', roles: ['public'] } })
    await ensureGenesisAdmin(serverWith(um))
    expect(um.calls.promoted.id).toBe('u1')
    expect(um.calls.promoted.data.roles).toContain('admin')
    expect(um.calls.created).toBeNull()
  })

  // A promoted row keeps the password its holder chose, so the address alone must not make an
  // admin where there is one: a `users` holder or a registration could otherwise pick the next.
  it('promotes nobody while another admin exists, nor when it cannot tell', async () => {
    process.env.ADMIN_EMAIL = 'founder@x.com'
    for (const over of [{ count: 1 }, { countFails: true }]) {
      const um = fakeManager({ existing: { id: 'u1', roles: ['public'] }, ...over })
      await ensureGenesisAdmin(serverWith(um))
      expect(um.calls.counted).toEqual({ 'roles:arrayContains': 'admin' })
      expect(um.calls.promoted).toBeNull()
      expect(um.calls.created).toBeNull()
    }
  })

  // Sovereignty is a column, so genesis reconciles the row instead of trusting that ADMIN_EMAIL
  // will be compared again on every later request.
  it('marks an existing admin as the founder when the container has none', async () => {
    process.env.ADMIN_EMAIL = 'founder@x.com'
    const um = fakeManager({ existing: { id: 'u1', roles: ['admin'] }, founders: 0 })
    await ensureGenesisAdmin(serverWith(um))
    expect(um.calls.created).toBeNull()
    expect(um.calls.promoted).toEqual({ id: 'u1', data: { isFounder: true } })
  })

  it('does not mint a second sovereign when one already exists', async () => {
    process.env.ADMIN_EMAIL = 'someone-else@x.com'
    const um = fakeManager({ existing: { id: 'u2', roles: ['admin'] }, founders: 1 })
    await ensureGenesisAdmin(serverWith(um))
    // Changing an environment variable must not be able to hand sovereignty to another row.
    expect(um.calls.promoted).toBeNull()
    expect(um.calls.created).toBeNull()
  })

  it('is a no-op when the founder row is already reconciled', async () => {
    process.env.ADMIN_EMAIL = 'founder@x.com'
    const um = fakeManager({ existing: { id: 'u1', roles: ['admin'], isFounder: true }, founders: 1 })
    await ensureGenesisAdmin(serverWith(um))
    expect(um.calls.promoted).toBeNull()
    expect(um.calls.created).toBeNull()
  })

  it('creates the first identity as the sovereign one', async () => {
    process.env.ADMIN_EMAIL = 'founder@x.com'
    process.env.ADMIN_PASSWORD = 'Given-pw-123'
    const um = fakeManager({ existing: null, founders: 0 })
    await ensureGenesisAdmin(serverWith(um))
    expect(um.calls.created.isFounder).toBe(true)
  })

  it('proceeds without ADMIN_EMAIL when an admin already exists', async () => {
    delete process.env.ADMIN_EMAIL
    const um = fakeManager({ count: 1 })
    let fatal = false
    await ensureGenesisAdmin(serverWith(um), { onFatal: () => (fatal = true) })
    expect(fatal).toBe(false)
    expect(um.calls.created).toBeNull()
  })

  it('fails fast without ADMIN_EMAIL when there are zero admins', async () => {
    delete process.env.ADMIN_EMAIL
    const um = fakeManager({ count: 0 })
    let fatalMsg = ''
    await ensureGenesisAdmin(serverWith(um), { onFatal: (m: string) => (fatalMsg = m) })
    expect(fatalMsg).toContain('ADMIN_EMAIL')
  })

  it('stops the boot on an ADMIN_PASSWORD the rule refuses, and creates nobody', async () => {
    process.env.ADMIN_EMAIL = 'founder@x.com'
    process.env.ADMIN_PASSWORD = 'weak'
    const um = fakeManager({ existing: null })
    let fatalMsg = ''
    await ensureGenesisAdmin(serverWith(um), { onFatal: (m: string) => (fatalMsg = m) })
    expect(fatalMsg).toContain('ADMIN_PASSWORD')
    expect(um.calls.created).toBeNull()
  })

  it('stops a production boot on a published ADMIN_PASSWORD, and creates nobody', async () => {
    process.env.ADMIN_EMAIL = 'founder@x.com'
    for (const published of PUBLISHED) {
      process.env.ADMIN_PASSWORD = published
      const um = fakeManager({ existing: null })
      let fatalMsg = ''
      await inProduction(() => ensureGenesisAdmin(serverWith(um), { onFatal: (m: string) => (fatalMsg = m) }))
      expect(fatalMsg).toContain('ADMIN_PASSWORD not valid: it is a published example')
      expect(fatalMsg).not.toContain(published)
      expect(um.calls.created).toBeNull()
    }
  })

  it('stops the boot on an ADMIN_EMAIL that is no address, without repeating it, and creates nobody', async () => {
    process.env.ADMIN_PASSWORD = 'Given-pw-123'
    for (const value of ['founder', 'founder@', 'Given-pw-123']) {
      process.env.ADMIN_EMAIL = value
      const um = fakeManager({ existing: null })
      let fatalMsg = ''
      await ensureGenesisAdmin(serverWith(um), { onFatal: (m: string) => (fatalMsg = m) })
      expect(fatalMsg).toContain('ADMIN_EMAIL is not an email address')
      expect(fatalMsg).not.toContain(value === 'founder' ? '"founder"' : value)
      expect(um.calls.created).toBeNull()
    }
  })

  it('takes a published ADMIN_PASSWORD outside production, and one of its own in production', async () => {
    process.env.ADMIN_EMAIL = 'founder@x.com'
    process.env.ADMIN_PASSWORD = PUBLISHED[0]
    const local = fakeManager({ existing: null })
    await ensureGenesisAdmin(serverWith(local))
    expect(local.calls.created).toMatchObject({ email: 'founder@x.com' })

    process.env.ADMIN_PASSWORD = 'Given-pw-123'
    const deployed = fakeManager({ existing: null })
    await inProduction(() => ensureGenesisAdmin(serverWith(deployed)))
    expect(deployed.calls.created).toMatchObject({ email: 'founder@x.com' })
  })

  it('gives the founder no username, which somebody may already hold', async () => {
    process.env.ADMIN_EMAIL = 'founder@x.com'
    process.env.ADMIN_PASSWORD = 'Given-pw-123'
    const um = fakeManager({ existing: null, founders: 0 })
    await ensureGenesisAdmin(serverWith(um))
    expect(um.calls.created.email).toBe('founder@x.com')
    expect(um.calls.created.username ?? null).toBeNull()
  })
})

describe('loader/genesis · the first platform administrator', () => {
  const savedEmail = process.env.ADMIN_EMAIL
  const savedPw = process.env.ADMIN_PASSWORD
  const savedConfig = (global as any).config

  before(() => {
    ;(global as any).config = { options: { tenants: { strategy: 'schema', engine: 'postgres' } } }
  })

  after(() => {
    ;(global as any).config = savedConfig
    if (savedEmail === undefined) delete process.env.ADMIN_EMAIL
    else process.env.ADMIN_EMAIL = savedEmail
    if (savedPw === undefined) delete process.env.ADMIN_PASSWORD
    else process.env.ADMIN_PASSWORD = savedPw
  })

  function fakeSystemUsers(over: any = {}) {
    const calls: any = { created: null, promoted: null, counted: [] as any[] }
    return {
      calls,
      isImplemented: () => true,
      countQuery: async (_c: any, query: any) => {
        calls.counted.push(query)
        if (over.countFails) throw new Error('unreachable')
        return over.count ?? 0
      },
      retrieveSystemUserByEmail: async () => over.existing ?? null,
      createSystemUser: async (_c: any, data: any) => (calls.created = data),
      updateSystemUserById: async (_c: any, id: any, data: any) => (calls.promoted = { id, data })
    }
  }
  const platform = (sm: any) => ({ systemUserManager: sm, provider: { control: async () => CONTROL } }) as any

  it('creates it when ADMIN_EMAIL names nobody', async () => {
    process.env.ADMIN_EMAIL = 'root@system.test'
    process.env.ADMIN_PASSWORD = 'Given-pw-123'
    const sm = fakeSystemUsers()
    await ensureGenesisAdmin(platform(sm))
    expect(sm.calls.created).toMatchObject({ email: 'root@system.test', roles: ['system:admin'] })
  })

  it('stops the boot on an ADMIN_PASSWORD the rule refuses, and creates nobody', async () => {
    process.env.ADMIN_EMAIL = 'root@system.test'
    process.env.ADMIN_PASSWORD = 'weak'
    const sm = fakeSystemUsers()
    let fatalMsg = ''
    await ensureGenesisAdmin(platform(sm), { onFatal: (m: string) => (fatalMsg = m) })
    expect(fatalMsg).toContain('ADMIN_PASSWORD')
    expect(sm.calls.created).toBeNull()
  })

  it('stops a production boot on a published ADMIN_PASSWORD, and creates nobody', async () => {
    process.env.ADMIN_EMAIL = 'root@system.test'
    process.env.ADMIN_PASSWORD = PUBLISHED[0]
    const sm = fakeSystemUsers()
    let fatalMsg = ''
    await inProduction(() => ensureGenesisAdmin(platform(sm), { onFatal: (m: string) => (fatalMsg = m) }))
    expect(fatalMsg).toContain('ADMIN_PASSWORD not valid: it is a published example')
    expect(sm.calls.created).toBeNull()
  })

  it('stops the boot on an ADMIN_EMAIL that is no address, and creates nobody', async () => {
    process.env.ADMIN_EMAIL = 'root@'
    process.env.ADMIN_PASSWORD = 'Given-pw-123'
    const sm = fakeSystemUsers()
    let fatalMsg = ''
    await ensureGenesisAdmin(platform(sm), { onFatal: (m: string) => (fatalMsg = m) })
    expect(fatalMsg).toContain('ADMIN_EMAIL is not an email address')
    expect(fatalMsg).not.toContain('root@')
    expect(sm.calls.created).toBeNull()
  })

  it('promotes an existing operator only on a plane with no superuser', async () => {
    process.env.ADMIN_EMAIL = 'ops@system.test'
    const sm = fakeSystemUsers({ existing: { id: 's1', roles: ['system:operator'] }, count: 0 })
    await ensureGenesisAdmin(platform(sm))
    expect(sm.calls.counted).toEqual([{ 'roles:arrayContains': 'system:admin', blocked: 'false' }])
    expect(sm.calls.promoted).toEqual({ id: 's1', data: { roles: ['system:operator', 'system:admin'] } })
  })

  it('promotes nobody while a superuser exists, nor when it cannot tell', async () => {
    // A `system-users` holder can give an operator any address: the variable must not turn that into the apex.
    process.env.ADMIN_EMAIL = 'ops@system.test'
    for (const over of [{ count: 1 }, { countFails: true }]) {
      const sm = fakeSystemUsers({ existing: { id: 's1', roles: ['system:operator'] }, ...over })
      await ensureGenesisAdmin(platform(sm))
      expect(sm.calls.promoted).toBeNull()
      expect(sm.calls.created).toBeNull()
    }
  })
})
