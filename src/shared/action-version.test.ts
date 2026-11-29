import {afterEach, describe, expect, it, vi} from 'vitest'
import {bakedActionVersion, parseActionVersion} from './action-version.js'

afterEach(() => {
  vi.unstubAllGlobals()
})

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

describe('bakedActionVersion', () => {
  it('is undefined in unbundled code, where nothing defines the constant', () => {
    // #given/#when/#then reading an undefined global must not throw
    expect(bakedActionVersion()).toBeUndefined()
  })

  it('is the version the build defined', () => {
    // #given a bundle built with FRO_BOT_ACTION_VERSION=1.2.3
    vi.stubGlobal('FRO_BOT_BAKED_ACTION_VERSION', '1.2.3')

    // #when/#then
    expect(bakedActionVersion()).toBe('1.2.3')
  })

  it.each(['not-a-version', '', 'v1.2.3'])('is undefined when the baked value is %j', value => {
    // #given
    vi.stubGlobal('FRO_BOT_BAKED_ACTION_VERSION', value)

    // #when/#then
    expect(bakedActionVersion()).toBeUndefined()
  })
})
