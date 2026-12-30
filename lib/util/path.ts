import { globSync } from 'node:fs'
import path from 'path'
import { fileURLToPath } from 'url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

/** `name` as a pattern that matches it: a project may live in `/srv/[site]`. Braces cannot be escaped. */
const literal = (name: string) => name.replaceAll('\\', '/').replace(/[[()*?]/g, '[$&]')

/** Two patterns, the framework's next to this package's `lib/util` and the project's under its root. */
export function normalizePatterns(path1: Array<string>, path2: Array<string>): Array<string> {
  const up = path1.findIndex((part) => part !== '..')
  return [
    path.posix.join(literal(path.join(__dirname, ...path1.slice(0, up))), ...path1.slice(up)),
    path.posix.join(literal(process.cwd()), ...path2)
  ]
}

/**
 * The files of a pattern of `normalizePatterns`, in the same order on every machine: what is loaded
 * twice under one name is won by the last. Folders that are links are entered, hidden files are not.
 */
export function filesOf(pattern: string): string[] {
  return globSync(pattern, { followSymlinks: true }).sort()
}
