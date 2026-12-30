//
// What `npm publish` would send, checked on the built `dist/`: everything a project reads at run
// time is there, and nothing it does not read. Run it after `npm run build`.
//
import { execFileSync } from 'node:child_process'
import { globSync, readFileSync } from 'node:fs'

const [{ files, size, unpackedSize }] = JSON.parse(
  execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { encoding: 'utf8', maxBuffer: 1 << 26 })
)
const published = new Set(files.map((file) => file.path))
const problems = []

// Assets `tsc` does not emit: missing from the package, the migrator has nothing to apply and every
// translation answers its own key.
const assets = [
  ...globSync('lib/database/migrations/*/*/*.sql'),
  ...globSync('lib/locales/*.json'),
  'types/global.d.ts',
  'types/orm.d.ts'
]
for (const asset of assets) if (!published.has(`dist/${asset}`)) problems.push(`dist/${asset} is not published`)

const { bin, exports } = JSON.parse(readFileSync('package.json', 'utf8'))
const named = [
  ...Object.values(bin),
  ...Object.values(exports).flatMap((entry) => (typeof entry === 'string' ? [entry] : Object.values(entry)))
]
for (const entry of new Set(named.map((name) => name.replace(/^\.\//, ''))))
  if (!published.has(entry)) problems.push(`package.json names ${entry}, which is not published`)

const UNWANTED = [
  [/(?<!\.d)\.ts$/, 'source'],
  [/\.map$/, 'a map of sources that are not published'],
  [/\/meta\//, 'a drizzle-kit snapshot, which only writing a migration reads'],
  [/(^|\/)(test|docs|scripts|node_modules)\//, 'development material'],
  [/(^|\/)\.(?!npmignore)/, 'a hidden file']
]
for (const path of published) {
  const found = UNWANTED.find(([pattern]) => pattern.test(path))
  if (found) problems.push(`${path} is ${found[1]}`)
}

if (problems.length) {
  console.error(`check-package: ${problems.length} problem(s)`)
  for (const problem of problems.slice(0, 20)) console.error(`  ${problem}`)
  process.exit(1)
}
console.log(`check-package: ${published.size} files, ${size} bytes packed, ${unpackedSize} unpacked`)
