/* eslint-disable @typescript-eslint/no-explicit-any */
//
// What a password costs, on both planes, and what the time of an answer gives away.
//
import { expect } from 'expect'
import bcrypt from 'bcrypt'
import { eq } from 'drizzle-orm'
import { emailOtpAuthenticator } from '../../lib/auth/authenticators/emailOtp.js'
import { createAuthFlowManager } from '../../lib/database/managers/authFlow.js'
import { createSystemUserManager } from '../../lib/database/managers/systemUser.js'
import { createUserManager } from '../../lib/database/managers/user.js'
import { column, table } from '../../lib/database/managers/runtime.js'
import { migratedPglite, type Migrated } from './fixtures/migrated.js'

const bag = global as any
bag.log = bag.log ?? {}

const PASSWORD = 'Acme-pw-123456'

describe('database/managers · the cost of a password and of an answer', function () {
  this.timeout(60000)
  const users = createUserManager()
  const operators = createSystemUserManager()
  let db: Migrated

  before(async () => {
    db = await migratedPglite()
  })
  after(async () => await db?.close())

  const planes = {
    tenant: {
      open: (email: string) => users.createUser(db.tenant, { email, password: PASSWORD, roles: ['public'] } as any),
      login: (email: string, password: string) => users.retrieveUserByPassword(db.tenant, email, password),
      raw: () => db.raw as any,
      name: 'user'
    },
    control: {
      open: (email: string) => operators.createSystemUser(db.control, { email, password: PASSWORD, roles: [] }),
      login: (email: string, password: string) => operators.retrieveSystemUserByPassword(db.control, email, password),
      raw: () => db.control as any,
      name: 'systemUser'
    }
  }

  for (const [plane, on] of Object.entries(planes)) {
    it(`hashes a password again at the configured cost when its owner logs in (${plane})`, async () => {
      const email = `cost-${plane}@acme.test`
      const account: any = await on.open(email)
      const accounts = table(on.raw(), on.name)
      const mine = eq(column(accounts, 'id'), account.id as never)
      const read = async (): Promise<any> => (await on.raw().db.select().from(accounts).where(mine))[0]
      const cheap = await bcrypt.hash(PASSWORD, 4)
      await on.raw().db.update(accounts).set({ password: cheap }).where(mine)
      const before = await read()

      expect(await on.login(email, 'Wrong-pw-123456')).toBeNull()
      expect((await read()).password).toBe(cheap)

      expect(await on.login(email, PASSWORD)).toBeTruthy()
      const after = await read()
      expect(bcrypt.getRounds(after.password)).toBe(12)
      expect(after.passwordChangedAt).toEqual(before.passwordChangedAt)

      expect(await on.login(email, PASSWORD)).toBeTruthy()
      expect((await read()).password).toBe(after.password)
    })

    it(`compares an address that is nobody at the configured cost too (${plane})`, async () => {
      const saved = { compare: bcrypt.compare, cost: process.env.BCRYPT_COST }
      const costs: number[] = []
      process.env.BCRYPT_COST = '13'
      ;(bcrypt as any).compare = async (password: string, hash: string) => {
        costs.push(bcrypt.getRounds(hash))
        return await saved.compare(password, hash)
      }
      try {
        const file = plane === 'tenant' ? 'user' : 'systemUser'
        const fresh: any = await import(`../../lib/database/managers/${file}.js?cost=${plane}`)
        const { BCRYPT_COST } = await import('../../lib/database/password.js')
        const login =
          plane === 'tenant'
            ? fresh.createUserManager().retrieveUserByPassword(db.tenant, 'nobody@acme.test', PASSWORD)
            : fresh.createSystemUserManager().retrieveSystemUserByPassword(db.control, 'nobody@acme.test', PASSWORD)
        expect(await login).toBeNull()
        expect(costs).toEqual([BCRYPT_COST])
      } finally {
        ;(bcrypt as any).compare = saved.compare
        if (saved.cost === undefined) delete process.env.BCRYPT_COST
        else process.env.BCRYPT_COST = saved.cost
      }
    })
  }

  it('does the same work for a code by email whether or not the address is an account', async () => {
    const flows = createAuthFlowManager()
    const user: any = await users.createUser(db.tenant, { email: 'known@acme.test', password: PASSWORD, roles: ['public'], confirmed: true } as any)
    expect(user).toBeTruthy()
    const client = (db.raw as any).db.$client
    let work: string[] = []
    const saved = { query: client.query, transaction: client.transaction }
    const note = (sql: unknown) => work.push(String(sql).split(' ')[0].toLowerCase())
    client.query = (sql: string, ...rest: unknown[]) => (note(sql), saved.query.call(client, sql, ...rest))
    client.transaction = (run: any, ...rest: unknown[]) => {
      note('transaction')
      return saved.transaction.call(client, run, ...rest)
    }
    const sendTwice = async (email: string) => {
      const secret = `secret-${email}`
      const flowId = (await import('../../lib/util/uuid.js')).uuidv7()
      await flows.openFlow(db.tenant, { flowId, scope: 'tenant', secret, subjectId: null, flowName: null, expiresAt: new Date(Date.now() + 600_000) } as any)
      const done: string[][] = []
      for (let i = 0; i < 2; i++) {
        const found: any = await flows.findBySecret(db.tenant, flowId, secret)
        work = []
        const answer = await emailOtpAuthenticator.initiate!(
          {
            plane: 'tenant',
            handle: db.tenant,
            subject: null,
            flow: found.flow,
            limits: { otpTtl: 300, otpMaxSends: 3, otpMaxAttempts: 5 },
            managers: { userManager: users, challengeDeliveryManager: { deliver: async () => undefined } },
            challenges: {
              record: (data: any) => flows.recordChallenge(db.tenant, flowId, { secret, ...data }),
              nominate: async (subjectId: any) => Boolean(await flows.advance(db.tenant, flowId, found.flow.version, { candidateSubjectId: subjectId }))
            }
          } as any,
          { email }
        )
        expect(answer.outcome).toBe('challenge')
        done.push([...work])
      }
      return done
    }
    try {
      const known = await sendTwice('known@acme.test')
      expect(known[0].length).toBeGreaterThan(2)
      expect(await sendTwice('nobody@acme.test')).toEqual(known)
    } finally {
      client.query = saved.query
      client.transaction = saved.transaction
    }
  })
})
