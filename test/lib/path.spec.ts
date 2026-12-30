//
// Where the loaders look for files, and in what order they get them.
//
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect } from 'expect'
import { filesOf, normalizePatterns } from '../../lib/util/path.js'

describe('util/path · normalizePatterns', () => {
  it('returns two glob patterns: one lib-relative, one cwd/src-relative', () => {
    const [libPattern, srcPattern] = normalizePatterns(
      ['..', 'api', '**', 'routes.{ts,js}'],
      ['src', 'api', '**', 'routes.{ts,js}']
    )
    expect(libPattern.endsWith('/api/**/routes.{ts,js}')).toBe(true)
    expect(srcPattern.startsWith(process.cwd().replaceAll('\\', '/'))).toBe(true)
    expect(srcPattern.endsWith('/src/api/**/routes.{ts,js}')).toBe(true)
  })

  it('always uses forward slashes (windows-safe)', () => {
    const patterns = normalizePatterns(['..', 'config', 'general.{ts,js}'], ['src', 'config', 'general.{ts,js}'])
    patterns.forEach((p) => expect(p.includes('\\')).toBe(false))
  })
})

describe('util/path · filesOf', () => {
  const cwd = process.cwd()
  let root: string

  /** A project in a folder called `name`, with the files the test asks for, as the working directory. */
  const project = (name: string, files: string[]) => {
    const home = path.join(root, name)
    for (const file of files) {
      mkdirSync(path.dirname(path.join(home, file)), { recursive: true })
      writeFileSync(path.join(home, file), '')
    }
    process.chdir(home)
    return home
  }
  const routes = () => {
    const [, mine] = normalizePatterns(['..', 'api', '**', 'routes.{ts,js}'], ['src', 'api', '**', 'routes.{ts,js}'])
    return filesOf(mine).map((file) => path.relative(process.cwd(), file))
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'vb-path-')))
  })

  afterEach(() => {
    process.chdir(cwd)
    rmSync(root, { recursive: true, force: true })
  })

  it('answers whole paths, in alphabetical order, at every depth', () => {
    const home = project('app', ['src/api/zeta/routes.ts', 'src/api/alfa/routes.js', 'src/api/alfa/deep/routes.ts', 'src/api/alfa/other.ts'])

    expect(routes()).toEqual(['src/api/alfa/deep/routes.ts', 'src/api/alfa/routes.js', 'src/api/zeta/routes.ts'])
    expect(filesOf(normalizePatterns(['..'], ['src', 'api', 'zeta', '*.ts'])[1])).toEqual([path.join(home, 'src/api/zeta/routes.ts')])
  })

  it('enters a folder that is a link, and no hidden one', () => {
    const home = project('app', ['src/api/own/routes.ts', 'src/api/.draft/routes.ts'])
    mkdirSync(path.join(root, 'shared'))
    writeFileSync(path.join(root, 'shared/routes.ts'), '')
    symlinkSync(path.join(root, 'shared'), path.join(home, 'src/api/linked'), 'dir')

    expect(routes()).toEqual(['src/api/linked/routes.ts', 'src/api/own/routes.ts'])
  })

  // The path of the project is not a pattern: read as one, the server starts with no routes at all.
  for (const name of ['[site]', 'app (copy)', 'a+(b)', '!old', '[!a]', '@scope', '{one}', 'a#b', 'x[a-z]y', '?', 'a*b'])
    it(`finds the files of a project whose folder is called ${name}`, () => {
      project(name, ['src/api/own/routes.ts'])
      expect(routes()).toEqual(['src/api/own/routes.ts'])
    })

  it('answers nothing for a folder that is not there', () => {
    project('app', ['package.json'])
    expect(routes()).toEqual([])
  })
})
