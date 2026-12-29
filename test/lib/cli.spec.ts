//
// The command line as an operator types it, in a process of its own. A word it does not understand
// is refused with a message before the database is opened: passed over, `--dryrun` would migrate.
//
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { expect } from 'expect'

const root = path.resolve(import.meta.dirname, '../..')

/** The address is one nobody answers at: a line that is accepted gets no further than that. */
const volcanic = (...words: string[]) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [path.join(root, 'bin/volcanic.mjs'), ...words], {
    cwd: root,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'memory',
      AUTH_MODE: 'BEARER',
      LOG_LEVEL: 'silent',
      CONTROL_ENGINE: 'postgres',
      DATABASE_URL: 'postgres://u:p@127.0.0.1:1/d',
      DB_CONNECTION_TIMEOUT_MS: '300'
    }
  })
  return { status, stdout, said: stderr }
}

describe('volcanic, the command line', () => {
  const FLEET = ['migrate', '--tenants', '--snapshot', 's']
  const PURGES = ['sessions', 'auth-flows', 'access-log']

  /** The line, what is said of it, and the line of usage that comes with it. */
  const refused: [string[], RegExp, RegExp][] = [
    [[...FLEET, '--dryrun'], /'migrate' does not know --dryrun$/m, /^volcanic migrate --control \[--dry-run\]$/m],
    [['migrate', '--control', '--dryrun'], /'migrate' does not know --dryrun$/m, /^volcanic migrate --tenants --snapshot/m],
    [['migrate', '--control', 'dry-run'], /'migrate' does not know dry-run$/m, /^volcanic migrate --control/m],
    [['migrate', '--control', '-dry-run'], /'migrate' does not know -dry-run$/m, /^volcanic migrate --control/m],
    [['migrate', '--control', '--toString'], /does not know --toString$/m, /^volcanic migrate --control/m],
    [[...FLEET, '--control'], /--tenants and --control do not go together$/m, /^volcanic migrate --control/m],
    [['migrate'], /'migrate' needs --tenants or --control$/m, /^volcanic migrate --control/m],
    [['migrate', '--dry-run'], /'migrate' needs --tenants or --control$/m, /^volcanic migrate --control/m],
    [['migrate', '--control', '--target', '0002_x'], /--target does not go with --control$/m, /^ {2}--target <name> +Stop each container/m],
    [['migrate', '--control', '--snapshot=s'], /--snapshot does not go with --control$/m, /^ {2}--snapshot <ref> +REQUIRED/m],
    [['migrate', '--control', '--dry-run=no'], /--dry-run takes no value$/m, /^ {2}--dry-run /m],
    [['migrate', '--tenants', '--snapshot'], /--snapshot needs a value$/m, /^ {2}--snapshot <ref> /m],
    [['migrate', '--tenants', '--snapshot', '--dry-run'], /--snapshot needs a value$/m, /^ {2}--snapshot <ref> /m],
    [[...FLEET, '--target='], /--target needs a value$/m, /^ {2}--target <name> /m],
    [[...FLEET, '--only', ''], /--only needs a value$/m, /^ {2}--only a,b /m],
    [[...FLEET, '--only', ' , '], /--only names no tenant$/m, /^ {2}--only a,b /m],
    [[...FLEET, '--only', 'a', '--only=b'], /--only is given twice$/m, /^ {2}--only a,b /m],
    [[...FLEET, '--dry-run', '--dry-run'], /--dry-run is given twice$/m, /^ {2}--dry-run /m],
    ...['abc', '0', '-1', '2.5', '1e1', '3 '].map((text): [string[], RegExp, RegExp] => [
      [...FLEET, `--concurrency=${text}`],
      /--concurrency must be a whole number from 1$/m,
      /^ {2}--concurrency <n> +Containers at a time/m
    ]),
    ...PURGES.flatMap((command): [string[], RegExp, RegExp][] => [
      [[command, '--purge', '--tenant'], new RegExp(`'${command}' does not know --tenant$`, 'm'), new RegExp(`^volcanic ${command} --purge`, 'm')],
      [[command, '--tenants'], new RegExp(`'${command}' needs --purge$`, 'm'), new RegExp(`^volcanic ${command} --purge`, 'm')]
    ])
  ]

  for (const [words, message, usage] of refused) {
    it(`refuses: ${words.map((word) => word || "''").join(' ')}`, () => {
      const { status, stdout, said } = volcanic(...words)
      expect(said).toMatch(message)
      expect(said).toMatch(usage)
      expect([status, stdout]).toEqual([1, ''])
    })
  }

  const accepted = [
    [...FLEET, '--dry-run', '--concurrency', '3', '--only', 'a,b', '--target=0002_x'],
    ['migrate', '--dry-run', '--control'],
    ['sessions', '--tenants', '--purge']
  ]
  for (const words of accepted) {
    // What it says next is of the build it finds, or that there is none.
    it(`understands: ${words.join(' ')}`, () => {
      const { status, stdout, said } = volcanic(...words)
      expect(said).not.toMatch(/^volcanic/m)
      expect(stdout).not.toMatch(/^volcanic/m)
      expect([status, said.length > 0]).toEqual([1, true])
    })
  }

  it('prints every command with --help, and with one it does not know', () => {
    const help = volcanic('migrate', '--help')
    expect([help.status, help.said]).toEqual([0, ''])
    for (const command of ['migrate --tenants', 'migrate --control', ...PURGES]) expect(help.stdout).toContain(`\nvolcanic ${command}`)
    expect(volcanic('--help')).toEqual(help)
    for (const words of [[], ['toString', '--purge'], ['migrations'], ['migrations', '--help']]) expect(volcanic(...words)).toEqual({ ...help, status: 1 })
  })
})
