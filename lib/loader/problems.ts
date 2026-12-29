import path from 'path'

//
// What is wrong with the application's own files, collected by the loaders and refused together.
//
// A route, a hook or a schema that cannot be loaded stops the boot: a server without it would
// start, answer its health check and fail its callers. Every loader reads all of its files and
// answers the list, so one start names every file to fix.
//

/** A file as the project sees it. */
export const relative = (file: string): string => path.relative(process.cwd(), file).replaceAll('\\', '/')

/** One line of the refusal: the file, and what is wrong with it. */
export function problemIn(file: string, cause: unknown): string {
  const name = relative(file)
  if (!(cause instanceof Error)) return `${name}: ${String(cause)}`
  // The message says what, the stack says where: the file at fault may be one this one imports.
  if (log.e) log.error({ err: cause }, `Cannot load ${name}`)
  return `${name}: ${cause.message}`
}

/** Stops the boot when there is anything to say. */
export function refuseProblems(problems: string[]): void {
  if (!problems.length) return
  const found = problems.length === 1 ? 'one problem' : `${problems.length} problems`
  throw new Error(`The application does not start, ${found} in its files:\n  - ${problems.join('\n  - ')}`)
}
