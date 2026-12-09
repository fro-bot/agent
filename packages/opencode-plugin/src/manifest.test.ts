import {readFileSync} from 'node:fs'
import {describe, expect, it} from 'vitest'

interface Manifest {
  readonly peerDependencies?: Record<string, string>
  readonly peerDependenciesMeta?: Record<string, {readonly optional?: boolean}>
}

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as Manifest

describe('the plugin manifest', () => {
  it('declares the OpenCode SDK as an optional peer, so installing the plugin does not fetch it', () => {
    // #given stock OpenCode supplies the SDK from its embedded runtime module map, so the installed copy never executes
    // #then the peer keeps its range and is marked optional: a missing optional peer is skipped, not installed
    expect(manifest.peerDependencies?.['@opencode/plugin']).toBe('^2.2.0')
    expect(manifest.peerDependenciesMeta?.['@opencode/plugin']).toEqual({optional: true})
  })

  it('leaves effect a regular peer', () => {
    expect(manifest.peerDependencies?.effect).toBe('^4.0.0')
    expect(manifest.peerDependenciesMeta?.effect).toBeUndefined()
  })
})
