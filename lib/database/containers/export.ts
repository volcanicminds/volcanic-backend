/* eslint-disable @typescript-eslint/no-explicit-any */
import { spawn, type ChildProcess } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { Transform, type Readable, type Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { toolEnvironment } from './connection.js'

//
// Moving a container's SQL between Postgres and a file, through `pg_dump` and `psql`.
//
// Four refusals, and they are the whole design:
//
//   - **a missing tool is a failure, not a smaller export.** If `pg_dump` or `psql` is not on
//     the path, or exits non-zero, the operation fails. An export that "mostly worked" is worse
//     than none: it is a backup somebody will trust;
//   - **the caller never chooses a path or a server.** The provider passes its own connection
//     string, and the file is one the core created inside the configured directory;
//   - **the text of a dump is never rewritten.** A schema changes name through `ALTER SCHEMA`, run
//     by the server after the dump and in its transaction: a name is also a column, a value or a
//     piece of a function, and only the server tells them apart;
//   - **a dump is read line by line before `psql` sees it.** Outside a `COPY` block a line that
//     starts with a backslash is a `psql` meta-command, and a meta-command runs on the machine,
//     not in the database: one is refused. This is a second line and not a parser of `psql`,
//     which also reads a backslash in the middle of a line: what keeps a hostile dump out is the
//     package signature (lib/util/tenantPackage.ts), checked before any of this runs.
//

/** The schema a package's dump names under the `schema` strategy, in place of the tenant's locator. */
export const PACKAGE_SCHEMA = 'vm_package'

/** How the temporary databases of an export are called: one left behind by a crash is safe to drop. */
export const SCRATCH_PREFIX = 'vm_scratch_'

export class ExportToolMissingError extends Error {
  readonly code = 'EXPORT_TOOL_MISSING'
  constructor(tool: string) {
    super(`${tool} is not available: an export cannot be produced, and a partial one will not be written instead.`)
    this.name = 'ExportToolMissingError'
  }
}

export class ExportFailedError extends Error {
  readonly code = 'EXPORT_FAILED'
  constructor(message: string) {
    super(`The export did not complete: ${message}`)
    this.name = 'ExportFailedError'
  }
}

/** A dump that does not load back to the rows it was made from, or carries a line `psql` would run on the machine. */
export class RestoreIntegrityError extends Error {
  readonly code = 'RESTORE_INTEGRITY_FAILED'
  constructor(message: string) {
    super(`The package does not restore to what it recorded: ${message}`)
    this.name = 'RestoreIntegrityError'
  }
}

/** A dump that stops in the middle of a table. When it comes from a live `pg_dump`, the process has the reason. */
class TruncatedDumpError extends RestoreIntegrityError {
  constructor() {
    super('the dump ends in the middle of a table')
  }
}

/** Fails with the tool's name when it is not installed: the one failure a retry never fixes. */
export async function requireTools(...tools: string[]): Promise<void> {
  for (const tool of tools) await finished(tool, spawn(tool, ['--version'], { stdio: 'ignore', env: toolEnvironment() }))
}

/**
 * The exit of a child process, as a promise. `ENOENT` is the tool missing. A `pg_dump` older than
 * the server refuses to dump it, which is the same situation: the tool on this machine cannot
 * produce this export, and saying so with the two versions is what tells an operator to install
 * the right client instead of debugging their schema.
 */
function finished(tool: string, child: ReturnType<typeof spawn>): Promise<void> {
  let stderr = ''
  child.stderr?.on('data', (chunk) => {
    if (stderr.length < 8192) stderr += String(chunk)
  })
  return new Promise((resolve, reject) => {
    child.on('error', (error: any) => reject(error?.code === 'ENOENT' ? new ExportToolMissingError(tool) : new ExportFailedError(error?.message)))
    child.on('close', (code) => {
      if (code === 0) return resolve()
      const lines = stderr.trim().split('\n')
      // A recent pg_dump names the versions on a `detail:` line after the error, an older one on the first line.
      const versions = lines.find((line) => /server version/i.test(line) && /pg_dump version/i.test(line))
      if (versions) return reject(new ExportToolMissingError(`pg_dump (${versions.replace(/^pg_dump: (error|detail): /, '')})`))
      reject(new ExportFailedError(lines[0] || `${tool} exited with ${code}`))
    })
  })
}

/**
 * Runs `tool` on the server of `url` while `use` consumes or feeds its streams, and settles when
 * both are done. A failure on either side ends the process, so no half-fed `psql` commits and no
 * `pg_dump` writes on after its reader is gone.
 */
async function running(tool: 'pg_dump' | 'psql', url: string, args: string[], use: (child: ChildProcess) => Promise<void>): Promise<void> {
  // `--no-password`: a missing password is a failure, never a prompt nobody is there to answer.
  const child = spawn(tool, ['--no-password', ...args], { stdio: ['pipe', 'pipe', 'pipe'], env: toolEnvironment(url) })
  const exit = finished(tool, child)
  try {
    await Promise.all([use(child), exit])
  } catch (error) {
    // A pipe that broke, or a dump cut short, is the process that died, and its own words say why.
    const died = ['EPIPE', 'ERR_STREAM_PREMATURE_CLOSE'].includes((error as any)?.code)
    if (died || (tool === 'pg_dump' && error instanceof TruncatedDumpError)) {
      const exited = await exit.then(() => null, (e) => e)
      if (exited) throw exited
    }
    child.kill()
    await exit.catch(() => undefined)
    throw error
  }
}

/**
 * `pg_dump` of one schema, or of the whole database when `schema` is null. The name is quoted
 * because `--schema` takes a pattern, which folds an unquoted one to lowercase.
 * `--no-owner --no-privileges`: the roles of this server mean nothing where the dump is loaded.
 */
const dumpArgs = (schema: string | null) => [...(schema ? ['--schema', `"${schema}"`] : []), '--no-owner', '--no-privileges']

/** The dump of `schema`, or of the whole database of `url`, into `sink`. */
export async function dumpInto(url: string, schema: string | null, sink: Writable): Promise<void> {
  await running('pg_dump', url, dumpArgs(schema), (child) => pipeline(child.stdout!, dumpReader(), sink))
}

/** `source`, and `closing` after it, into `psql` on `url`, in ONE transaction: a failure leaves nothing loaded. */
export async function loadFrom(url: string, source: Readable, closing = ''): Promise<void> {
  const args = ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '--single-transaction']
  await running('psql', url, args, (child) => {
    child.stdout!.resume()
    return pipeline(source, dumpReader(closing), child.stdin!)
  })
}

/** One container straight into another database, with `closing` run after it: nothing is written to a disk. */
export async function copyContainer(fromUrl: string, schema: string | null, toUrl: string, closing = ''): Promise<void> {
  await running('pg_dump', fromUrl, dumpArgs(schema), (child) => loadFrom(toUrl, child.stdout!, closing))
}

/** What follows a dump that names `from`, for its tables to end up in `to`, a name that is free. */
export const renameSchema = (from: string, to: string): string => `ALTER SCHEMA "${from}" RENAME TO "${to}";\n`

/**
 * The same when `to` is there already, claimed empty by whoever is loading. Without `CASCADE`: a
 * schema that holds something is somebody's, and the whole load is undone.
 */
export const replaceSchema = (from: string, to: string): string => `DROP SCHEMA "${to}";\n${renameSchema(from, to)}`

/**
 * The lines of a plain `pg_dump`, as they are, followed by `closing`. Refuses every meta-command
 * but the two `pg_dump` writes itself (`\restrict` and `\unrestrict`), and a dump that ends inside
 * a table: `closing` would be read as its rows.
 */
export function dumpReader(closing = ''): Transform {
  let inCopy = false
  let number = 0
  const line = (text: string): string => {
    number++
    if (inCopy) {
      if (text === '\\.') inCopy = false
      return text
    }
    if (text.startsWith('\\') && !/^\\(?:un)?restrict [A-Za-z0-9]+$/.test(text)) {
      // `pg_dump` writes a function as it was typed, so the line may be one of its own.
      throw new RestoreIntegrityError(
        `line ${number} of the dump is a psql meta-command outside the data: ${text.slice(0, 40)}. ` +
          'The text of a function may hold it: there, no line may start with a backslash'
      )
    }
    if (/^COPY .* FROM stdin;$/.test(text)) inCopy = true
    return text
  }

  // A chunk may end inside a multi-byte character: the decoder holds it for the next one.
  const decoder = new StringDecoder('utf8')
  let rest = ''
  return new Transform({
    transform(chunk, _encoding, done) {
      try {
        const lines = (rest + decoder.write(chunk)).split('\n')
        rest = lines.pop()!
        done(null, lines.map((l) => line(l) + '\n').join(''))
      } catch (error) {
        done(error as Error)
      }
    },
    flush(done) {
      try {
        rest += decoder.end()
        const last = rest ? line(rest) : ''
        if (inCopy) throw new TruncatedDumpError()
        done(null, closing ? `${last}\n${closing}` : last)
      } catch (error) {
        done(error as Error)
      }
    }
  })
}
