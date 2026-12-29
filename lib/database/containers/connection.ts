import { createRequire } from 'node:module'

//
// The connection string of the server, and how `pg_dump` and `psql` are told which one to reach.
//
// Through their environment, never through their arguments: the arguments of a process are readable
// by every account of the machine (`ps`), and a connection string carries a password. The
// environment they get is built from nothing, so the secrets of this process (the keys of the
// tokens and of the second factors) never reach a program that has no use for them.
//

/** What the tools need of this process to run at all: where they are, where they write, which language. */
const FROM_THE_MACHINE = ['PATH', 'HOME', 'TMPDIR', 'TZ', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'LD_LIBRARY_PATH', 'SystemRoot']

/**
 * The `PG*` variables an operator may have set for this process, where the connection string says
 * nothing. `PGSERVICE` and `PGOPTIONS` stay out: a service file wins over the variables below, so
 * it would send the tools to another server than the one asked for.
 */
const FROM_THE_OPERATOR = [
  'PGHOST',
  'PGPORT',
  'PGUSER',
  'PGPASSWORD',
  'PGPASSFILE',
  'PGSSLMODE',
  'PGSSLNEGOTIATION',
  'PGSSLROOTCERT',
  'PGSSLCERT',
  'PGSSLKEY',
  'PGCHANNELBINDING',
  'PGCONNECT_TIMEOUT'
]

/** The parameters of a connection string that `libpq` also reads from its environment. */
const PARAMETERS: Record<string, string> = {
  passfile: 'PGPASSFILE',
  options: 'PGOPTIONS',
  application_name: 'PGAPPNAME',
  client_encoding: 'PGCLIENTENCODING',
  connect_timeout: 'PGCONNECT_TIMEOUT',
  target_session_attrs: 'PGTARGETSESSIONATTRS',
  channel_binding: 'PGCHANNELBINDING',
  gssencmode: 'PGGSSENCMODE',
  sslmode: 'PGSSLMODE',
  sslnegotiation: 'PGSSLNEGOTIATION',
  sslrootcert: 'PGSSLROOTCERT',
  sslcert: 'PGSSLCERT',
  sslkey: 'PGSSLKEY',
  sslcrl: 'PGSSLCRL'
}

/** A connection string in its parts, decoded. An empty one is not in the string: the drivers and `libpq` have their own default. */
export interface Connection {
  /** A name, an address, or the folder of a socket. */
  host: string
  port: string
  user: string
  password: string
  database: string
  parameters: Record<string, string>
}

//
// The parser of `pg`, resolved from `pg` and not from here: it is a dependency of its own that this
// package does not name, and what the pool accepts and what the tools accept are one reading.
//
const { parse } = createRequire(createRequire(import.meta.url).resolve('pg'))('pg-connection-string') as typeof import('pg-connection-string')

/**
 * The encryption parameters, kept from the parser: it opens the files three of them name, and
 * judges the mode with what it found. Here they are names to pass on.
 */
const ENCRYPTION = /(?<=[?&])(?:sslmode|sslrootcert|sslcert|sslkey)=[^&#]*/g

/** The parts `parse` answers under names of their own, and the two that `socket:` spells differently. */
const PARTS = ['host', 'port', 'user', 'password', 'database', 'db', 'encoding']

/**
 * A connection string, parsed as `pg` parses it: `postgres://`, its forms with a socket
 * (`postgres://user:pw@/db?host=/folder`, `socket:/folder?db=name`) and `/folder name`. The
 * parser's own error may carry the string it could not read, and with it the password, into
 * whatever logs the error: this one names the problem and nothing else.
 */
export function parseConnection(url: string): Connection {
  let parsed: Record<string, unknown> | null = null
  // The parser takes any scheme, and reads a word with none as a database on a host called `base`.
  if (/^(?:postgres(?:ql)?:|socket:|\/)/.test(url)) {
    try {
      parsed = { ...parse(url.replace(ENCRYPTION, '')) }
    } catch {
      // Said below, without the string.
    }
  }
  if (!parsed) throw new Error('The database connection string is not a valid postgres:// URL')

  const parameters: Record<string, string> = {}
  for (const [name, value] of Object.entries(parsed)) {
    if (PARTS.includes(name) || value === null || value === undefined) continue
    // `ssl` comes back as a boolean where the string says one.
    if (typeof value === 'string' || typeof value === 'boolean') parameters[name] = String(value)
  }
  for (const [given] of url.matchAll(ENCRYPTION)) for (const [name, value] of new URLSearchParams(given)) parameters[name] = value

  const part = (name: string): string => (typeof parsed[name] === 'string' ? parsed[name] : '')
  return { host: part('host'), port: part('port'), user: part('user'), password: part('password'), database: part('database'), parameters }
}

/** The database a connection string reaches: the one it names, or the one `pg` falls back to. */
export function databaseOf(url: string): string {
  const { database, user } = parseConnection(url)
  return database || process.env.PGDATABASE || user || process.env.PGUSER || ''
}

/**
 * The same server, a different database.
 *
 * Under the `container` strategy a tenant's data is a database of its own, so the connection string
 * is the control one with the database swapped. Written again from its parts, never by string
 * surgery: a password with a `/` in it is not a reason to connect somewhere else. The folder of a
 * socket goes in the `host` parameter, which every form of the string can carry.
 */
export function databaseUrl(controlUrl: string, database: string): string {
  const { host, port, user, password, parameters } = parseConnection(controlUrl)
  const folder = host.startsWith('/')
  const query = new URLSearchParams(folder ? { host, ...parameters } : parameters).toString()
  const account = encodeURIComponent(user) + (password ? `:${encodeURIComponent(password)}` : '')
  const address = folder ? 'localhost' : host.includes(':') ? `[${host}]` : encodeURIComponent(host)
  return `postgres://${account ? `${account}@` : ''}${address}${port ? `:${port}` : ''}/${encodeURIComponent(database)}${query ? `?${query}` : ''}`
}

/** `ssl` and `sslmode` as `libpq` spells them: `no-verify` is a word of `pg` alone, for what `libpq` calls `require`. */
function encryptionOf({ ssl, sslmode }: Record<string, string>): string {
  if (sslmode) return sslmode === 'no-verify' ? 'require' : sslmode
  return ssl === 'true' ? 'require' : ssl === 'false' ? 'disable' : ''
}

/** The whole environment of `pg_dump` and `psql`: the machine's, and the server of `url` when there is one to reach. */
export function toolEnvironment(url?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  const keep = (names: string[]) => {
    for (const name of names) if (process.env[name] !== undefined) env[name] = process.env[name]
  }
  keep(FROM_THE_MACHINE)
  if (url === undefined) return env

  keep(FROM_THE_OPERATOR)
  const { host, port, user, password, parameters } = parseConnection(url)
  const set = (name: string, value: string) => {
    if (value) env[name] = value
  }
  set('PGHOST', host)
  set('PGPORT', port)
  set('PGUSER', user)
  set('PGPASSWORD', password)
  set('PGDATABASE', databaseOf(url))
  for (const [name, value] of Object.entries(parameters)) if (Object.hasOwn(PARAMETERS, name)) set(PARAMETERS[name], value)
  set('PGSSLMODE', encryptionOf(parameters))
  return env
}
