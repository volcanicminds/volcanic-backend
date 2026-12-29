#!/usr/bin/env node
//
// The operator's half of the two migrators, the control plane's and the fleet's.
//
// Deliberately thin: it parses arguments, prints a table and chooses an exit code. Everything
// that decides anything lives in `migrateControl` and `migrateFleet`, so a person at a terminal and a deploy script
// calling the exported function get the same behaviour and, more to the point, the same
// refusals. Two implementations of "migrate the fleet" would drift, and the one that drifts is
// always the one nobody tested.
//
//   npx volcanic migrate --tenants --snapshot <ref> [--dry-run]
//                        [--concurrency N] [--only a,b] [--target 0002_name]
//
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const AS_WELL = { lines: ['Every active container as well as the control plane, instead of it alone.'] }

/**
 * Everything the command line accepts. A command with two modes has one entry for each, and `asked`
 * is the flag that chooses it: nothing here has a default, because all of it changes the database.
 */
const MODES = [
  {
    command: 'sessions',
    synopsis: '--purge [--tenants]',
    asked: 'purge',
    flags: {
      purge: { lines: ['REQUIRED. Removes the session rows no renewal can use any more (T-11.12).'] },
      tenants: AS_WELL
    }
  },
  {
    command: 'auth-flows',
    synopsis: '--purge [--tenants]',
    asked: 'purge',
    flags: {
      purge: {
        lines: ['REQUIRED. Removes the login flows that are over, once their sends have left', 'the per-subject window (T-12.18).']
      },
      tenants: AS_WELL
    }
  },
  {
    command: 'access-log',
    synopsis: '--purge [--tenants]',
    asked: 'purge',
    flags: {
      purge: {
        lines: [
          'REQUIRED. Removes the access log rows past the retention of their plane:',
          'ACCESS_LOG_RETENTION_DAYS (default 90) for tenant rows,',
          'ACCESS_LOG_CONTROL_RETENTION_DAYS (default 180) for platform rows (T-12.33).'
        ]
      },
      tenants: AS_WELL
    }
  },
  {
    command: 'migrate',
    synopsis: '--tenants --snapshot <reference> [options]',
    asked: 'tenants',
    flags: {
      tenants: { lines: ['Migrate the containers of the tenants.'] },
      snapshot: { takes: '<ref>', lines: ['REQUIRED. The backup you would restore from. Recorded in the run log.'] },
      'dry-run': { lines: ['Report what would happen, container by container, and touch nothing.'] },
      concurrency: {
        takes: '<n>',
        lines: ['Containers at a time (default 2, maximum 16).'],
        wrong: (text) => (/^[1-9]\d*$/.test(text) ? null : 'must be a whole number from 1')
      },
      only: {
        takes: 'a,b',
        lines: ['Only these tenants, by slug or id. For retrying failures or a staged rollout.'],
        wrong: (text) => (listOf(text).length ? null : 'names no tenant')
      },
      target: { takes: '<name>', lines: ['Stop each container at this migration instead of the newest.'] }
    }
  },
  {
    command: 'migrate',
    synopsis: '--control [--dry-run]',
    asked: 'control',
    flags: {
      control: { lines: ['Migrate the control plane instead of the fleet. Waits for another run on it.'] },
      'dry-run': { lines: ['List what would be applied, and touch nothing.'] }
    }
  }
]

const listOf = (text = '') => text.split(',').map((s) => s.trim()).filter(Boolean)
const synopsisOf = (mode) => `volcanic ${mode.command} ${mode.synopsis}`
const usageOf = (name, { takes, lines }) =>
  `  ${`--${name}${takes ? ` ${takes}` : ''}`.padEnd(19)}${lines.join(`\n${' '.repeat(21)}`)}`

const USAGE = `
${MODES.map((mode) => [synopsisOf(mode), '', ...Object.entries(mode.flags).map(([name, one]) => usageOf(name, one)), ''].join('\n')).join('\n')}
Run it with --dry-run first. It is not a formality: it is the only step that costs nothing.
`

/** Ends the process before the database is opened: a word that is not understood is never passed over. */
function refuse(message, ...usage) {
  console.error([`volcanic: ${message}`, ...usage].join('\n'))
  process.exit(1)
}

/** What was asked for: the name of the mode's flag, and the value of each flag given (`true` for one that takes none). */
function parse([command, ...words]) {
  const modes = MODES.filter((mode) => mode.command === command)
  const help = command === '--help' || (modes.length > 0 && words.includes('--help'))
  if (!modes.length || help) {
    console.log(USAGE)
    process.exit(help ? 0 : 1)
  }

  const given = new Map()
  for (let i = 0; i < words.length; i++) {
    const [, name, inline] = /^--([^=]+)(?:=(.*))?$/s.exec(words[i]) ?? []
    const owner = modes.find((mode) => name && Object.hasOwn(mode.flags, name))
    if (!owner) refuse(`'${command}' does not know ${name ? `--${name}` : words[i]}`, ...modes.map(synopsisOf))
    const one = owner.flags[name]
    if (given.has(name)) refuse(`--${name} is given twice`, usageOf(name, one))
    if (!one.takes) {
      if (inline !== undefined) refuse(`--${name} takes no value`, usageOf(name, one))
      given.set(name, true)
      continue
    }
    const next = words[i + 1]
    const text = inline ?? (next === undefined || next.startsWith('--') ? '' : words[++i])
    const wrong = text.trim() ? one.wrong?.(text) : 'needs a value'
    if (wrong) refuse(`--${name} ${wrong}`, usageOf(name, one))
    given.set(name, text)
  }

  const [mode, other] = modes.filter(({ asked }) => given.has(asked))
  if (!mode) refuse(`'${command}' needs ${modes.map(({ asked }) => `--${asked}`).join(' or ')}`, ...modes.map(synopsisOf))
  if (other) refuse(`--${mode.asked} and --${other.asked} do not go together`, ...modes.map(synopsisOf))
  for (const name of given.keys()) {
    if (Object.hasOwn(mode.flags, name)) continue
    const owner = modes.find(({ flags }) => Object.hasOwn(flags, name))
    refuse(`--${name} does not go with --${mode.asked}`, synopsisOf(owner), usageOf(name, owner.flags[name]))
  }
  return { command, asked: mode.asked, given }
}

async function load(specifier) {
  const root = path.resolve(import.meta.dirname, '..')
  try {
    return await import(pathToFileURL(path.join(root, 'dist', specifier)).href)
  } catch {
    console.error(`Cannot load ${specifier}: the package is not built. Run \`npm run build\` first.`)
    process.exit(1)
  }
}

async function main() {
  const purges = { sessions: 'sessionManager', 'auth-flows': 'authFlowManager', 'access-log': 'accessLogManager' }
  const { command, asked, given } = parse(process.argv.slice(2))

  globalThis.log = (await load('lib/util/logger.js')).createLogger()

  const config = await (await load('lib/loader/general.js')).load()
  globalThis.config = config

  const dataLayer = await load('db.js')
  const layer = await dataLayer.start(config.options)

  try {
    // Each manager decides what "expired" means. Sessions: rows whose two clocks have run out, so
    // a revoked session stays until its own deadline and the reason it ended survives it. Access
    // log: rows past the retention of their own plane.
    if (asked === 'purge') {
      // The paging over the registry lives in `purgeContainers` (lib/database/purge.ts), where
      // it is tested past the first thousand tenants.
      const { removed, containers, failed } = await dataLayer.purgeContainers(layer, layer[purges[command]], { tenants: given.has('tenants') })
      console.log(`${command}: ${removed} expired row(s) removed from ${containers} container(s)`)
      for (const { container, error } of failed) console.error(`${command}: ${container} not purged: ${error.message}`)
      return failed.length > 0 ? 1 : 0
    }

    if (asked === 'control') {
      const { dryRun, migrations, version } = await layer.migrateControl({ dryRun: given.has('dry-run') })
      const list = migrations.join(', ')
      if (dryRun) console.log(list ? `control plane, would apply: ${list}` : 'control plane: nothing to apply')
      else console.log(`control plane is at ${version || 'no migration'}, ${list ? `applied: ${list}` : 'nothing to apply'}`)
      return 0
    }

    // Interrupting is a supported way to stop, not a crash: the containers already migrated
    // stay migrated, and the run reports what it did not reach.
    const stopping = new AbortController()
    const stop = () => {
      console.error('\nInterrupted: finishing the containers in flight, then stopping.')
      stopping.abort()
    }
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)

    const result = await layer.migrateTenants({
      snapshot: given.get('snapshot'),
      dryRun: given.has('dry-run'),
      concurrency: Number(given.get('concurrency') ?? 2),
      only: listOf(given.get('only')),
      target: given.get('target'),
      signal: stopping.signal
    })

    report(result)
    // Partial failure is explicit: the exit code says something went wrong and the output
    // says which containers, because "3 of 100 failed" is never the end of the question.
    return result.failed.length > 0 || result.interrupted ? 1 : 0
  } finally {
    await layer.shutdown()
  }
}

function report(result) {
  const width = Math.max(4, ...result.outcomes.map((o) => o.slug.length))
  console.log('')
  console.log(`snapshot: ${result.snapshot}${result.dryRun ? '   (DRY RUN, nothing was changed)' : ''}`)
  console.log('')
  for (const o of result.outcomes) {
    const move = o.status === 'up-to-date' ? o.to || 'empty' : `${o.from || 'empty'} -> ${o.to || '?'}`
    console.log(`  ${o.slug.padEnd(width)}  ${o.status.padEnd(14)}  ${move}${o.error ? `  ${o.error}` : ''}`)
  }
  console.log('')

  const count = (status) => result.outcomes.filter((o) => o.status === status).length
  console.log(
    `  ${result.total} container(s): ${count('migrated')} migrated, ${count('would-migrate')} would migrate, ` +
      `${count('up-to-date')} already current, ${count('locked')} locked, ${count('not-attempted')} not attempted, ` +
      `${result.failed.length} failed`
  )
  if (result.failed.length) {
    console.error('\nfailed:')
    for (const o of result.failed) console.error(`  ${o.slug} (${o.locator}): ${o.error}`)
  }
  if (result.missingMigrations.length) {
    console.error(`\napplied to some container, with no file in this installation: ${result.missingMigrations.join(', ')}`)
  }
  console.log('')
}

main()
  .then((code) => process.exit(code ?? 0))
  .catch(async (error) => {
    // The whole cause chain, for the same reason the per-container failures carry it: the
    // ORM's "Failed query: <sql>" says what was attempted and not what the database said
    // about it, and the second half is the only one the operator does not already have.
    let describe = (e) => e?.message || String(e)
    try {
      describe = (await load('lib/database/migrations/fleet.js')).describeError
    } catch {
      // Fall back to the plain message rather than losing the error to a failed import.
    }
    console.error(describe(error))
    process.exit(1)
  })
