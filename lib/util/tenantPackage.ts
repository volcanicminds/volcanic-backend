import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { Readable } from 'stream'
import type { IdentityProvider, PackageProfile, Tenant, TenantStrategy } from '../../types/global.js'

//
// The package of a tenant: a folder in the export directory, written by an export and read by an
// import (docs/API_V5.md §6.3).
//
//   <slug>-<version>-<instant>/
//     tenant.sql      the dump, with no credential in it
//     tenant.<name>   what each package of `tenantLifecycles` keeps outside the container
//     manifest.json   every file above with its hash, and what the customer needs to open them
//     envelope.json   the operator's part: the registry row and the identity providers
//
// The manifest is the customer's: it names no id, no locator and no path of this machine. The
// envelope binds itself to the manifest by its hash and travels only with the operator's copy.
//

export const MANIFEST = 'manifest.json'
export const ENVELOPE = 'envelope.json'
export const DUMP = 'tenant.sql'
/** A lifecycle's part is named after the dump's stem, as `exportFromPackages` writes it: `tenant.<name>`. */
const PART_PREFIX = `${path.basename(DUMP, path.extname(DUMP))}.`

const PACKAGE_FORMAT = 'volcanic-tenant-package'
const ENVELOPE_FORMAT = 'volcanic-tenant-envelope'
const NAME = /^[A-Za-z0-9_-]+$/

export interface PackageManifest {
  format: typeof PACKAGE_FORMAT
  version: 1
  createdAt: string
  tenant: { name: string; slug: string }
  /** One per package, chosen at the export: the dump is what `pack` wrote for it, and the download sends it as it is. */
  profile: PackageProfile
  /** The last migration of the container, for whoever reads the manifest; a restore decides on `migrations`. */
  schemaVersion: string | null
  /**
   * What the container had applied, in order, each with the SHA-256 of its file. A restore refuses
   * the ones it does not have, or has with another content, and applies the ones missing here: two
   * sets compare as sets, never by their last name.
   */
  migrations: { name: string; hash: string }[]
  strategy: TenantStrategy
  engine: string
  /** `schema` is the one the dump creates its tables in; null when it names none and loads into `public`. */
  dump: {
    file: string
    schema: string | null
    rowCounts: Record<string, number>
    /** Names of the functions whose text names the container; not one of them follows a restore under another locator. */
    boundFunctions: string[]
  }
  /**
   * Every package of `tenantLifecycles` at export time; `file` is null for one that keeps nothing
   * outside the container, `unpack` true for one whose `pack` left values to encrypt again.
   */
  packages: { name: string; file: string | null; unpack: boolean; description: Record<string, unknown> | null }[]
  files: { path: string; bytes: number; sha256: string }[]
}

/**
 * Whose export a package is, one per tenant in each plane: the next export of the same slot
 * replaces it, and the retention cleanup removes it. The export of a destruction has none.
 */
export type PackageSlot = 'control' | 'tenant'

export interface PackageEnvelope {
  format: typeof ENVELOPE_FORMAT
  version: 1
  manifestSha256: string
  /** The owner: the download and the rotation read this id, never the package's name. */
  tenant: Tenant
  slot?: PackageSlot
  /** Without their secrets, which never leave: an operator enters each one again after a restore. */
  identityProviders: IdentityProvider[]
  /** Absent when the exporting instance holds no signing key; such a package downloads but never restores. */
  signature?: PackageSignature
}

/** HMAC-SHA256 over the envelope without this field; `kid` names the key, so a rotated one still verifies. */
export interface PackageSignature {
  alg: 'HMAC-SHA256'
  kid: string
  value: string
}

/** A package that cannot be trusted as it is: missing, altered, or not one at all. */
export class PackageInvalidError extends Error {
  readonly code = 'RESTORE_PACKAGE_INVALID'
  constructor(message: string) {
    super(`The package cannot be used: ${message}`)
    this.name = 'PackageInvalidError'
  }
}

/** A package this platform did not sign: its dump would run as SQL with the data layer's role. */
export class PackageSignatureError extends Error {
  readonly code = 'RESTORE_SIGNATURE_INVALID'
  constructor(message: string) {
    super(`The package is not one this platform signed: ${message}`)
    this.name = 'PackageSignatureError'
  }
}

//
// The signature is what makes a restore safe, not the hashes: anyone can rewrite a dump and hash
// it again, and a dump is SQL that `psql` runs with the data layer's role. Only an envelope signed
// with a key of this platform is restored. `PACKAGE_SIGNING_KEY` signs and verifies;
// `PACKAGE_VERIFY_KEYS`, comma-separated, only verify: a rotated key, or the key of the instance a
// tenant moves from. The envelope binds the manifest by its hash and the manifest binds every
// file, so one MAC covers the whole package.
//
const SIGNATURE_ALG = 'HMAC-SHA256'
const SIGNATURE_CONTEXT = `${ENVELOPE_FORMAT}.v1\n`

/** The key that signs, if any, and every key that verifies, the signing one first. */
export function packageKeys(): { signing: string | null; verifying: string[] } {
  const signing = process.env.PACKAGE_SIGNING_KEY || null
  const previous = (process.env.PACKAGE_VERIFY_KEYS || '')
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean)
  return { signing, verifying: [...(signing ? [signing] : []), ...previous] }
}

/** A key's public name: enough to tell keys apart, nothing to rebuild one from. */
export const keyId = (key: string): string => crypto.createHash('sha256').update(key).digest('hex').slice(0, 16)

const mac = (key: string, unsigned: Omit<PackageEnvelope, 'signature'>): string =>
  crypto.createHmac('sha256', key).update(SIGNATURE_CONTEXT + JSON.stringify(unsigned)).digest('hex')

/**
 * Refuses an envelope that no key of this instance signed. The MAC is computed over the envelope
 * as parsed, without its signature: what the restore reads is what was verified.
 */
export function verifyEnvelope(envelope: PackageEnvelope): void {
  const { signature, ...unsigned } = envelope
  if (!signature || signature.alg !== SIGNATURE_ALG || typeof signature.kid !== 'string' || typeof signature.value !== 'string') {
    throw new PackageSignatureError('the envelope carries no signature: export it on an instance with PACKAGE_SIGNING_KEY')
  }
  const key = packageKeys().verifying.find((k) => keyId(k) === signature.kid)
  if (!key) {
    throw new PackageSignatureError(`it is signed with key ${signature.kid}, which is not in PACKAGE_SIGNING_KEY or PACKAGE_VERIFY_KEYS`)
  }
  const expected = Buffer.from(mac(key, unsigned), 'hex')
  const given = Buffer.from(signature.value, 'hex')
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    throw new PackageSignatureError('the signature does not match: the envelope or the manifest changed after the export')
  }
}

const OWNER_DIR = 0o700
const OWNER_FILE = 0o600

export const exportRoot = (): string => path.resolve(global.config?.options?.export_directory || './data/exports')

/**
 * Creates the folder of a new package and answers its name. Built from the slug, the version, the
 * instant and a random suffix, never from a request; `mkdir` without `recursive` on the last
 * segment, so two exports never share a folder, in the same millisecond either.
 *
 * Everything in it is a customer's data: the folder, and the root when it is created here, are the
 * server's user's alone, and the seal takes the files with them. A root that exists keeps its mode,
 * which is a volume's or an operator's choice.
 */
export function createPackage(tenant: Tenant, schemaVersion: string | null): { name: string; dir: string } {
  const root = exportRoot()
  fs.mkdirSync(root, { recursive: true, mode: OWNER_DIR })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const slug = String(tenant.slug || tenant.id).replace(/[^a-z0-9_-]/gi, '')
  const version = (schemaVersion || 'no-migration').replace(/[^a-z0-9_-]/gi, '')
  const name = `${slug}-${version}-${stamp}-${crypto.randomBytes(3).toString('hex')}`
  const dir = path.join(root, name)
  fs.mkdirSync(dir, { mode: OWNER_DIR })
  return { name, dir }
}

/** The folder of the package `name`, or null. A name is a file name: anything else is not looked up. */
export function packageDir(name: unknown): string | null {
  if (typeof name !== 'string' || !NAME.test(name)) return null
  const dir = path.join(exportRoot(), name)
  return fs.existsSync(dir) && fs.lstatSync(dir).isDirectory() ? dir : null
}

/** Every package in the export directory, by name. A folder being removed is not one: its name starts with a dot. */
export function packageNames(): string[] {
  const root = exportRoot()
  if (!fs.existsSync(root)) return []
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && NAME.test(entry.name))
    .map((entry) => entry.name)
}

export interface PeekedPackage {
  manifest: PackageManifest
  envelope: PackageEnvelope
}

type FileEntry = PackageManifest['files'][number]

const isFileEntry = (entry: unknown): entry is FileEntry => {
  const { path: file, bytes, sha256 } = (entry ?? {}) as Partial<FileEntry>
  return typeof file === 'string' && Number.isSafeInteger(bytes) && Number(bytes) >= 0 && typeof sha256 === 'string'
}

/**
 * The files a manifest lists, or null when what it holds is not a list of them. A manifest is JSON
 * from a folder on a disk: its type is a hope until this has read it.
 */
export const fileEntries = (manifest: PackageManifest): FileEntry[] | null =>
  Array.isArray(manifest.files) && manifest.files.every(isFileEntry) ? manifest.files : null

/** Whether every file a manifest lists is there with the size it records: a look, where `openPackage` hashes them all. */
export function isWhole(dir: string, manifest: PackageManifest): boolean {
  const files = fileEntries(manifest)
  if (!files?.length) return false
  return files.every((file) => {
    const full = path.resolve(dir, file.path)
    if (!full.startsWith(dir + path.sep)) return false
    const found = fs.lstatSync(full, { throwIfNoEntry: false })
    return !!found?.isFile() && found.size === file.bytes
  })
}

/**
 * A package's manifest and envelope as written, unchecked, or null when either is missing or is
 * not JSON, as in a folder still being written. Enough to say whose a package is and how old;
 * a download or a restore goes through `openPackage`.
 */
export function peekPackage(dir: string): PeekedPackage | null {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), 'utf8')) as PackageManifest
    const envelope = JSON.parse(fs.readFileSync(path.join(dir, ENVELOPE), 'utf8')) as PackageEnvelope
    return manifest && envelope && typeof envelope === 'object' ? { manifest, envelope } : null
  } catch {
    return null
  }
}

const REMOVING = '.removing-'

/**
 * Removes a package, first out of reach with one rename (`packageDir` refuses the dot), then from
 * the disk. False when it is still there: renamed, `sweepPackages` retries it; not renamed, the
 * next look at its slot finds it again.
 */
export function removePackage(name: string): boolean {
  const root = exportRoot()
  const claimed = path.join(root, `${REMOVING}${name}`)
  try {
    fs.renameSync(path.join(root, name), claimed)
    fs.rmSync(claimed, { recursive: true, force: true })
    return true
  } catch (error) {
    if (log.w) log.warn(`Package ${name} not removed: ${(error as Error)?.message}`)
    return false
  }
}

/** Removes what a `removePackage` renamed and could not delete. */
export function sweepPackages(): void {
  const root = exportRoot()
  if (!fs.existsSync(root)) return
  for (const entry of fs.readdirSync(root)) {
    if (!entry.startsWith(REMOVING)) continue
    try {
      fs.rmSync(path.join(root, entry), { recursive: true, force: true })
    } catch (error) {
      if (log.w) log.warn(`Package ${entry.slice(REMOVING.length)} still not removed: ${(error as Error)?.message}`)
    }
  }
}

const sha256 = async (file: string): Promise<string> => {
  const hash = crypto.createHash('sha256')
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/** Every file under `dir`, relative, in a stable order. A link is refused: it points outside what the hashes cover. */
function filesUnder(dir: string, relative = ''): string[] {
  const out: string[] = []
  for (const entry of fs.readdirSync(path.join(dir, relative), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = relative ? `${relative}/${entry.name}` : entry.name
    if (entry.isSymbolicLink()) throw new PackageInvalidError(`${rel} is a link`)
    if (entry.isDirectory()) out.push(...filesUnder(dir, rel))
    else if (entry.isFile()) out.push(rel)
  }
  return out
}

/** Writes the manifest over every file in `dir`, and answers it with its hash: the hash an export reports. */
export async function sealPackage(
  dir: string,
  body: Omit<PackageManifest, 'format' | 'version' | 'files'>
): Promise<{ manifest: PackageManifest; sha256: string; bytes: number }> {
  const files: PackageManifest['files'] = []
  for (const rel of filesUnder(dir).filter((f) => f !== MANIFEST && f !== ENVELOPE)) {
    const full = path.join(dir, rel)
    fs.chmodSync(full, OWNER_FILE)
    files.push({ path: rel, bytes: fs.statSync(full).size, sha256: await sha256(full) })
  }
  const manifest: PackageManifest = { format: PACKAGE_FORMAT, version: 1, ...body, files }
  fs.writeFileSync(path.join(dir, MANIFEST), JSON.stringify(manifest, null, 2), { flag: 'wx', mode: OWNER_FILE })
  const bytes = files.reduce((sum, f) => sum + f.bytes, 0)
  return { manifest, sha256: await sha256(path.join(dir, MANIFEST)), bytes }
}

export function writeEnvelope(dir: string, body: Omit<PackageEnvelope, 'format' | 'version' | 'signature'>): { signed: boolean } {
  const unsigned: Omit<PackageEnvelope, 'signature'> = { format: ENVELOPE_FORMAT, version: 1, ...body }
  const key = packageKeys().signing
  const envelope: PackageEnvelope = key
    ? { ...unsigned, signature: { alg: SIGNATURE_ALG, kid: keyId(key), value: mac(key, unsigned) } }
    : unsigned
  fs.writeFileSync(path.join(dir, ENVELOPE), JSON.stringify(envelope, null, 2), { flag: 'wx', mode: OWNER_FILE })
  return { signed: !!key }
}

const readJson = (file: string): Record<string, unknown> => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    throw new PackageInvalidError(`${path.basename(file)} is missing or is not JSON`)
  }
}

/**
 * Reads a package and checks it: the manifest's own format, every file it lists with the bytes
 * and hash it records, no file it does not list, and an envelope bound to this manifest. A hash
 * says a file did not change; whether it restores is the provider's check.
 */
export async function openPackage(dir: string): Promise<{ manifest: PackageManifest; envelope: PackageEnvelope; sha256: string }> {
  const manifest = readJson(path.join(dir, MANIFEST)) as unknown as PackageManifest
  if (manifest?.format !== PACKAGE_FORMAT || manifest.version !== 1) {
    throw new PackageInvalidError(`${MANIFEST} is not a version 1 ${PACKAGE_FORMAT}`)
  }
  const files = fileEntries(manifest)
  if (!files) throw new PackageInvalidError(`${MANIFEST} does not hold a list of files`)
  // The download sends the envelope by this field: a value it does not know is not read as either.
  if (manifest.profile !== 'client' && manifest.profile !== 'operator') {
    throw new PackageInvalidError(`${MANIFEST} names no profile, client or operator`)
  }
  // Read as an empty list, a missing one would let in a container ahead of this build.
  if (!Array.isArray(manifest.migrations) || !manifest.migrations.every((m) => typeof m?.name === 'string' && typeof m.hash === 'string')) {
    throw new PackageInvalidError(`${MANIFEST} does not say which migrations the container has applied`)
  }
  const envelope = readJson(path.join(dir, ENVELOPE)) as unknown as PackageEnvelope
  const digest = await sha256(path.join(dir, MANIFEST))
  if (envelope?.format !== ENVELOPE_FORMAT || envelope.version !== 1 || envelope.manifestSha256 !== digest) {
    throw new PackageInvalidError(`${ENVELOPE} does not belong to this manifest`)
  }

  const listed = new Set(files.map((f) => f.path))
  for (const rel of filesUnder(dir)) {
    if (rel !== MANIFEST && rel !== ENVELOPE && !listed.has(rel)) throw new PackageInvalidError(`${rel} is not in the manifest`)
  }
  for (const file of files) {
    const full = path.resolve(dir, file.path)
    if (!full.startsWith(dir + path.sep) || !fs.existsSync(full)) throw new PackageInvalidError(`${file.path} is missing`)
    if (fs.statSync(full).size !== file.bytes || (await sha256(full)) !== file.sha256) {
      throw new PackageInvalidError(`${file.path} is not the file the manifest records`)
    }
  }
  if (!listed.has(manifest.dump?.file)) throw new PackageInvalidError('the manifest names no dump')
  // A part is handed to a lifecycle's `restore` as a path: only the one name an export writes, and
  // only if the files list holds it, so a manifest cannot point a restore at a folder elsewhere.
  for (const part of Array.isArray(manifest.packages) ? manifest.packages : []) {
    // Read as false, a value that is not a boolean would restore in clear what `pack` decrypted.
    if (typeof part?.unpack !== 'boolean') throw new PackageInvalidError(`the package ${String(part?.name)} does not say whether it unpacks`)
    if (part.file == null) continue
    const named = typeof part.name === 'string' && NAME.test(part.name) && part.file === `${PART_PREFIX}${part.name}`
    if (!named || !(listed.has(part.file) || [...listed].some((rel) => rel.startsWith(`${part.file}/`)))) {
      throw new PackageInvalidError(`the part ${String(part.file)} is not a file of this package`)
    }
  }
  return { manifest, envelope, sha256: digest }
}

//
// A tar archive of a package, as a stream: the one file an operator downloads. POSIX ustar, which
// every `tar` reads; written here because it is sixty lines and a dependency would be the only one
// the core has for it.
//
const BLOCK = 512

function tarHeader(name: string, size: number, directory: boolean, mtime: number): Buffer {
  let prefix = ''
  let base = name
  if (Buffer.byteLength(name) > 100) {
    const cut = name.lastIndexOf('/', 155)
    prefix = name.slice(0, cut)
    base = name.slice(cut + 1)
    if (cut <= 0 || Buffer.byteLength(prefix) > 155 || Buffer.byteLength(base) > 100) {
      throw new PackageInvalidError(`${name} is too long for a tar entry`)
    }
  }
  if (size >= 8 ** 11) throw new PackageInvalidError(`${name} is too large for a tar entry`)

  const header = Buffer.alloc(BLOCK)
  const octal = (value: number, offset: number, length: number) =>
    header.write(value.toString(8).padStart(length - 1, '0') + '\0', offset, length, 'ascii')
  header.write(base, 0, 100, 'utf8')
  octal(directory ? 0o755 : 0o644, 100, 8)
  octal(0, 108, 8)
  octal(0, 116, 8)
  octal(size, 124, 12)
  octal(Math.floor(mtime / 1000), 136, 12)
  header.fill(' ', 148, 156)
  header.write(directory ? '5' : '0', 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  header.write(prefix, 345, 155, 'utf8')
  let sum = 0
  for (const byte of header) sum += byte
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
  return header
}

/** The package as a tar stream, under a folder named after it, with the files `include` keeps. */
export function tarPackage(dir: string, name: string, include: (relative: string) => boolean): Readable {
  const files = filesUnder(dir).filter(include)
  async function* entries() {
    const made = new Set<string>()
    const folder = (rel: string) => {
      const out: Buffer[] = []
      const parts = rel.split('/')
      for (let i = 1; i <= parts.length; i++) {
        const sub = parts.slice(0, i).join('/')
        if (!made.has(sub)) {
          made.add(sub)
          out.push(tarHeader(`${sub}/`, 0, true, Date.now()))
        }
      }
      return out
    }
    for (const rel of files) {
      const full = path.join(dir, rel)
      const { size, mtimeMs } = fs.statSync(full)
      yield* folder(path.posix.dirname(`${name}/${rel}`))
      yield tarHeader(`${name}/${rel}`, size, false, mtimeMs)
      let written = 0
      for await (const chunk of fs.createReadStream(full)) {
        written += (chunk as Buffer).length
        yield chunk as Buffer
      }
      if (written !== size) throw new PackageInvalidError(`${rel} changed while it was read`)
      if (size % BLOCK) yield Buffer.alloc(BLOCK - (size % BLOCK))
    }
    yield Buffer.alloc(BLOCK * 2)
  }
  return Readable.from(entries())
}
