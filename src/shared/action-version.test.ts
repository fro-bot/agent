import {Buffer} from 'node:buffer'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {afterEach, beforeEach, describe, expect, it} from 'vitest'
import {parseActionVersion, readActionVersion} from './action-version.js'

describe('parseActionVersion', () => {
  it.each([
    '1.2.3',
    '0.154.0',
    '1.2.3-rc.1',
    '1.2.3+build.5',
    '10.20.30-alpha.1+exp.sha.5114f85',
    '1.0.0-0.3.7',
    '1.0.0+001',
    '1.0.0-x-y-z.--',
  ])('accepts %s', version => {
    expect(parseActionVersion(version)).toBe(version)
  })

  it.each([
    undefined,
    null,
    1,
    '',
    'v1.2.3',
    '1.2',
    '1.2.3.4',
    'latest',
    'v0',
    ' 1.2.3',
    '1.2.3\n',
    '1.2.3 x',
    '01.2.3',
    '1.02.3',
    '1.2.03',
    '1.2.3-01',
    '1.2.3-rc..1',
    '1.2.3-',
    '1.2.3+a..b',
    '1.2.3+',
    `1.2.3-${'a'.repeat(64)}`,
  ])('rejects %j', value => {
    expect(parseActionVersion(value)).toBeUndefined()
  })
})

describe('readActionVersion', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'action-version-'))
  })

  afterEach(async () => {
    await rm(dir, {recursive: true, force: true})
  })

  const packageJson = (fields: Record<string, unknown>): string =>
    JSON.stringify({name: '@fro-bot/agent-workspace', ...fields})

  async function candidate(text: string): Promise<URL> {
    const path = join(dir, 'package.json')
    await writeFile(path, text)
    return pathToFileURL(path)
  }

  it('is the version of a release-shaped package.json', async () => {
    // #given the package.json a release tag carries
    const url = await candidate(packageJson({version: '0.153.0'}))

    // #when/#then
    expect(readActionVersion([url])).toBe('0.153.0')
  })

  it('is a prerelease version too', async () => {
    // #given
    const url = await candidate(packageJson({version: '1.0.0-rc.1'}))

    // #when/#then
    expect(readActionVersion([url])).toBe('1.0.0-rc.1')
  })

  it('is undefined for the development placeholder main carries', async () => {
    // #given
    const url = await candidate(packageJson({version: '0.0.0-development'}))

    // #when/#then
    expect(readActionVersion([url])).toBeUndefined()
  })

  it('is undefined when the file is missing', () => {
    // #given/#when/#then
    expect(readActionVersion([pathToFileURL(join(dir, 'absent.json'))])).toBeUndefined()
  })

  it.each([
    ['invalid JSON', '{"name": "@fro-bot/agent-workspace", "version": '],
    ['a JSON value that is not an object', '"1.2.3"'],
    ['null', 'null'],
    ['no version', JSON.stringify({name: '@fro-bot/agent-workspace'})],
    ['a version that is not a string', JSON.stringify({name: '@fro-bot/agent-workspace', version: 1})],
    ['a version that is not SemVer', JSON.stringify({name: '@fro-bot/agent-workspace', version: 'v1.2'})],
    ['a version with a leading zero', JSON.stringify({name: '@fro-bot/agent-workspace', version: '01.2.3'})],
  ])('is undefined for %s', async (_label, text) => {
    // #given
    const url = await candidate(text)

    // #when/#then
    expect(readActionVersion([url])).toBeUndefined()
  })

  it('is undefined for a file over the size bound, even when its first 64 KiB are a valid release package.json', async () => {
    // #given a valid release package.json followed by whitespace past 64 KiB: cut at the bound it would still parse
    const url = await candidate(`${packageJson({version: '1.2.3'})}${' '.repeat(64 * 1024 + 16)}`)

    // #when/#then
    expect(readActionVersion([url])).toBeUndefined()
  })

  it('reads a file of exactly the bound', async () => {
    // #given a valid release package.json of exactly 64 KiB
    const base = packageJson({version: '1.2.3', padding: ''})
    const text = packageJson({version: '1.2.3', padding: 'x'.repeat(64 * 1024 - base.length)})
    expect(Buffer.byteLength(text)).toBe(64 * 1024)
    const url = await candidate(text)

    // #when/#then
    expect(readActionVersion([url])).toBe('1.2.3')
  })

  it('is undefined when the path is not a regular file', async () => {
    // #given a directory where the file should be
    const path = join(dir, 'package.json')
    await mkdir(path)

    // #when/#then
    expect(readActionVersion([pathToFileURL(path)])).toBeUndefined()
  })

  it('ignores a package.json that is not the workspace root', async () => {
    // #given another package's file
    const url = await candidate(JSON.stringify({name: 'something-else', version: '9.9.9'}))

    // #when/#then
    expect(readActionVersion([url])).toBeUndefined()
  })

  it('tries the next candidate when the first is missing', async () => {
    // #given
    const url = await candidate(packageJson({version: '2.0.0'}))

    // #when/#then
    expect(readActionVersion([pathToFileURL(join(dir, 'absent.json')), url])).toBe('2.0.0')
  })

  it('is undefined for a candidate URL that is not a file URL, and never throws', () => {
    // #given/#when/#then
    expect(readActionVersion([new URL('https://example.com/package.json')])).toBeUndefined()
  })

  it('resolves the default candidates to the repo-root package.json from source, and finds the development placeholder there', async () => {
    // #given the checked-in package.json, which holds the placeholder between releases
    const root = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8')) as {
      name: string
      version: string
    }

    // #when/#then the default read finds the same file: its name matches, and its version is reported unless it is the placeholder
    expect(root.name).toBe('@fro-bot/agent-workspace')
    expect(readActionVersion()).toBe(root.version === '0.0.0-development' ? undefined : root.version)
  })
})
