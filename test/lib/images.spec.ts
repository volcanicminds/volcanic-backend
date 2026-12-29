//
// What the images of the framework must hold true, read from the files that build them. Building
// one needs Docker: these are the properties a change of two lines would lose without a sound.
//
import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'
import { fileURLToPath } from 'url'
import { expect } from 'expect'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8')

/** The instructions of the last stage, the one that becomes the image. */
const lastStage = (file: string) =>
  read(file)
    .split(/^FROM /m)
    .at(-1)!
    .split('\n')
    .filter((line) => line && !line.startsWith('#'))

describe('the images', () => {
  it('keep secrets, exports and logs out of the build context', () => {
    const ignored = read('.dockerignore').split('\n')
    expect(ignored).toEqual(expect.arrayContaining(['**/.env*', 'data', 'logs', '*.log', 'node_modules']))
    // The one exception is the example, which holds no secret.
    expect(ignored.filter((line) => line.startsWith('!'))).toEqual(['!**/.env.example'])
  })

  for (const file of ['Dockerfile', 'Dockerfile.prod']) {
    it(`${file} runs node as an unprivileged user, with no npm between it and the signals`, () => {
      const stage = lastStage(file)
      expect(stage.filter((line) => line.startsWith('USER '))).toEqual(['USER node'])
      const [command] = stage.filter((line) => line.startsWith('CMD '))
      expect(JSON.parse(command.slice(4))[0]).toBe('node')
      // Nothing is installed or copied as root after the switch.
      expect(stage.slice(stage.indexOf('USER node') + 1).some((line) => /^(RUN|COPY|ADD) /.test(line))).toBe(false)
    })

    it(`${file} installs from the lockfile only`, () => {
      expect(read(file)).toMatch(/^RUN npm ci /m)
      expect(read(file)).not.toMatch(/npm (install|i|update) /)
    })
  }

  it('the libraries of the data layer survive the prune, at the range the framework tests them with', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-'))
    try {
      fs.copyFileSync(path.join(root, 'package.json'), path.join(dir, 'package.json'))
      execFileSync(process.execPath, [path.join(root, 'scripts/runtime-peers.mjs')], { cwd: dir })
      const source = JSON.parse(read('package.json'))
      const { dependencies, devDependencies } = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
      for (const name of ['bcrypt', 'drizzle-orm', 'openid-client', 'pg']) {
        expect([name, dependencies[name], devDependencies[name]]).toEqual([name, source.devDependencies[name], undefined])
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
