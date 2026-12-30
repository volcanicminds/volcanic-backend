/* eslint-disable @typescript-eslint/no-explicit-any */
import { readFileSync } from 'node:fs'
import path from 'node:path'

/** What the project says of itself. A deployment without its `package.json` starts all the same. */
function projectPackage(): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')) ?? {}
  } catch {
    return {}
  }
}

/**
 * Minimal mark printed at startup
 */

export function print(logg: any = log): void {
  const pkg = projectPackage()
  if (logg.i) logg.info('Ciao')
  if (logg.i) logg.info(`              ,--.                  ,--.      `)
  if (logg.i) logg.info(`.--.  ,--,---.|  |,---.,--,--,--,--\\\`--',---. `)
  if (logg.i) logg.info(` \\  ''  | .-. |  / .--' ,-.  |      ,--/ .--' `)
  if (logg.i) logg.info(`  \\    /' '-' |  \\ \`--\\ '-'  |  ||  |  \\ \`--. `)
  if (logg.i) logg.info(`   \`--'  \`---'\`--'\`---'\`--\`--\`--''--\`--'\`---' `)
  if (logg.i) logg.info('')
  if (logg.t && pkg.name) logg.trace(`Package ${pkg.name}`)
  if (logg.i && pkg.license) logg.info(`License ${pkg.license}`)
  if (logg.i && pkg.version) logg.info(`Version ${pkg.version}`)
  if (logg.i && pkg.codename) logg.info(`Codename ${pkg.codename}`)
  if (logg.i) logg.info(`Environment ${process.env.NODE_ENV}`)
  if (logg.d) logg.debug(`Platform ${process.platform} ${process.arch}`)
  if (logg.t) logg.trace(`Root path ${process.cwd()}`)
  if (logg.d) logg.debug(`Node ${process.version}`)
  if (logg.t) logg.trace(`Release ${JSON.stringify(process.release)}`)
  if (logg.t) logg.trace(`Versions ${JSON.stringify(process.versions)}`)
}
