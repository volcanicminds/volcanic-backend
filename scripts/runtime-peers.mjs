// Moves the libraries the Postgres data layer needs at runtime from `devDependencies` to
// `dependencies`, in the package.json of the current directory. It is a step of `Dockerfile.prod`:
// the framework ships them as optional peers, and an image that serves a database needs them after
// `npm prune --omit=dev`. Run it in a build container only, never on a working copy.
import { readFileSync, writeFileSync } from 'node:fs'

const RUNTIME_PEERS = ['bcrypt', 'drizzle-orm', 'openid-client', 'pg']

const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
for (const name of RUNTIME_PEERS) {
  const range = manifest.devDependencies?.[name]
  if (!range) throw new Error(`runtime-peers: '${name}' is not among the devDependencies`)
  manifest.dependencies[name] = range
  delete manifest.devDependencies[name]
}
writeFileSync('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
