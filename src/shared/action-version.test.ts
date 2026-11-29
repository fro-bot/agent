import {mkdtemp, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {afterEach, beforeEach, describe, expect, it} from 'vitest'
import {parseActionVersion, readActionVersion} from './action-version.js'

describe('parseActionVersion', () => {
  it.each(['1.2.3', '0.154.0'])('accepts %s', version => {
    expect(parseActionVersion(version)).toBe(version)
  })

  it.each([undefined, 1, '', '0.0.0-development', '0.0.0', 'v1.2.3', '1.2', '1.2.3-rc.1', '1.2.3\n'])(
    'rejects %j',
    value => {
      expect(parseActionVersion(value)).toBeUndefined()
    },
  )
})

describe('readActionVersion', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'action-version-'))
  })

  afterEach(async () => {
    await rm(dir, {recursive: true, force: true})
  })

  async function packageJson(text: string): Promise<URL> {
    const path = join(dir, 'package.json')
    await writeFile(path, text)
    return pathToFileURL(path)
  }

  it('reads a release version', async () => {
    // #given a release tag's package.json
    const url = await packageJson(JSON.stringify({name: '@fro-bot/agent-workspace', version: '0.154.0'}))

    // #when / #then
    expect(readActionVersion(url)).toBe('0.154.0')
  })

  it("leaves main's development version unset", async () => {
    const url = await packageJson(JSON.stringify({version: '0.0.0-development'}))

    expect(readActionVersion(url)).toBeUndefined()
  })

  it('leaves a missing file or bad JSON unset', async () => {
    expect(readActionVersion(pathToFileURL(join(dir, 'missing.json')))).toBeUndefined()
    expect(readActionVersion(await packageJson('{not json'))).toBeUndefined()
  })
})
