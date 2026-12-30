// Copy non-TS runtime assets that `tsc` does not emit into `dist/`.
// The i18n loader resolves dictionaries relative to the compiled file
// (dist/lib/loader -> dist/lib/locales), so the JSON catalogs MUST be present
// under dist/ at runtime. Without this the published package ships with an
// empty i18n catalog and every translation falls back to its key.
import { cpSync, existsSync } from 'node:fs'
import path from 'node:path'

const assets = [
  ['lib/locales', 'dist/lib/locales'],
  // Core declaration files (`.d.ts`) are NOT emitted by `tsc` into `dist/`, but
  // `dist/index.d.ts` re-exports types from `./types/global.js` (which imports
  // `./orm.js`). Without these under `dist/types/`, consumers get unresolved
  // types (attw "Internal resolution error"). The data layer's own types are declared in
  // `.ts` files under `lib/database/` (`ports.ts` and the adapters), which tsc emits, so they
  // need no copy.
  ['types/global.d.ts', 'dist/types/global.d.ts'],
  ['types/orm.d.ts', 'dist/types/orm.d.ts'],
  // The migration SQL. `tsc` emits no `.sql`, and the runner resolves the folders
  // relative to the compiled `dist/db.js`, so without this the published package ships a
  // migrator with nothing to apply: `npx volcanic migrate` would report "nothing to do" on
  // an empty database, which is the one answer a migrator must never give wrongly.
  ['lib/database/migrations/control', 'dist/lib/database/migrations/control'],
  ['lib/database/migrations/tenant', 'dist/lib/database/migrations/tenant']
]

for (const [from, to] of assets) {
  if (existsSync(from)) {
    // Hidden entries (a tool's `.claude`, `.DS_Store`) are no asset, and neither is `meta`:
    // drizzle-kit compares against its snapshots to write the next migration, the runner reads
    // the `.sql` alone.
    cpSync(from, to, {
      recursive: true,
      filter: (src) => !path.basename(src).startsWith('.') && path.basename(src) !== 'meta'
    })
    console.log(`copy-assets: ${from} -> ${to}`)
  }
}
