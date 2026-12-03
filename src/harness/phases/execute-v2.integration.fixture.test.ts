/**
 * The sandbox fixture of the real-binary V2 suites, without the binary: what two sandboxes share and what they keep to
 * themselves, and that the start the suites go through installs the plugins once for both.
 */

import type {StartActionOpenCodeV2Deps} from './v2-server.js'
import {existsSync, mkdirSync, writeFileSync} from 'node:fs'
import path from 'node:path'
import {ACTION_TRACING_OFF, type clearHeldClaims} from '@fro-bot/runtime'
import {afterEach, describe, expect, it, vi} from 'vitest'
import {pluginCacheDir, resolvePluginSpecsV2} from '../../services/setup/plugin-install-v2.js'
import {createMockLogger, unwrapOk} from '../../shared/test-helpers.js'
import {ok} from '../../shared/types.js'
import {createSandbox, disposeSuite, sharedPluginCacheRoots, type Sandbox} from './execute-v2.integration.fixture.js'
import {startActionOpenCodeV2} from './v2-server.js'

type InstallPlugins = StartActionOpenCodeV2Deps['installPlugins']

const SPECS = unwrapOk(resolvePluginSpecsV2('latest')).specs

/** A start that stops at the spawn: everything before it (credentials, plugin preparation) runs for real. */
async function startUntilSpawn(box: Sandbox, installPlugins: InstallPlugins): Promise<void> {
  await startActionOpenCodeV2({
    binaryPath: '/opt/opencode',
    workspacePath: box.repo,
    authJson: JSON.stringify({fake: {type: 'api', key: 'sk-fake-fixture-test'}}),
    opencodeConfig: null,
    credential: 'provision',
    systematicVersion: 'latest',
    model: 'fake/fixture-model',
    dbPath: box.dbPath,
    authPath: box.authPath,
    env: box.env,
    runId: 1,
    runAttempt: 1,
    tracing: ACTION_TRACING_OFF,
    logger: createMockLogger(),
    deps: {
      installPlugins,
      startServer: vi.fn<StartActionOpenCodeV2Deps['startServer']>(async () => ({
        success: false,
        error: {kind: 'spawn-failed', message: 'stopped at the spawn by the test'},
      })),
      clearClaims: vi.fn<typeof clearHeldClaims>(async () => ok({status: 'no-database'})),
      waitForImport: vi.fn(async () => ({success: true, data: undefined}) as const),
      readDatabaseFacts: () => ({bytes: null, sessions: null}),
    },
  })
}

describe('the V2 integration sandbox fixture', () => {
  const sandboxes: Sandbox[] = []

  afterEach(async () => {
    await disposeSuite(sandboxes.splice(0), [])
  })

  it('shares one plugin cache between sandboxes and keeps everything else private to each', () => {
    // #given two sandboxes
    const first = createSandbox()
    const second = createSandbox()
    sandboxes.push(first, second)

    // #then they read one cache home, which lives outside both roots and is the one cache the suite removes
    expect(first.cacheHome).toBe(second.cacheHome)
    expect(first.env.XDG_CACHE_HOME).toBe(first.cacheHome)
    expect(second.env.XDG_CACHE_HOME).toBe(first.cacheHome)
    expect(first.cacheHome.startsWith(first.root + path.sep)).toBe(false)
    expect(second.cacheHome.startsWith(second.root + path.sep)).toBe(false)
    expect(sharedPluginCacheRoots()).toEqual([first.cacheHome])

    // #then the roots, homes, checkouts and databases are distinct
    expect(first.root).not.toBe(second.root)
    expect(first.repo).not.toBe(second.repo)
    expect(first.dbPath).not.toBe(second.dbPath)
    expect(first.env.HOME).not.toBe(second.env.HOME)
    expect(first.env.XDG_DATA_HOME).not.toBe(second.env.XDG_DATA_HOME)
    expect(first.env.RUNNER_TEMP).not.toBe(second.env.RUNNER_TEMP)
  })

  it('installs the plugins once for two sandboxes: the second start finds the shared cache warm', async () => {
    // #given two sandboxes and an installer that fills the cache it is given, as the real one does
    const first = createSandbox()
    const second = createSandbox()
    sandboxes.push(first, second)
    const installPlugins = vi.fn<InstallPlugins>(async installOptions => {
      expect(installOptions.cacheHome).toBe(first.cacheHome)
      for (const spec of installOptions.specs) {
        mkdirSync(pluginCacheDir(first.cacheHome, spec), {recursive: true})
        writeFileSync(path.join(pluginCacheDir(first.cacheHome, spec), 'package.json'), '{}')
      }
      return ok(undefined)
    })

    // #when both sandboxes are started
    await startUntilSpawn(first, installPlugins)
    await startUntilSpawn(second, installPlugins)

    // #then the installer ran for the first start only, for exactly the specs the suites run with
    expect(installPlugins).toHaveBeenCalledTimes(1)
    expect(installPlugins.mock.calls[0]?.[0].specs).toEqual(SPECS)
  })

  it('removes the shared cache with the suite and starts a fresh one afterwards', async () => {
    // #given a sandbox, and the cache it created
    const box = createSandbox()
    const cache = box.cacheHome
    expect(existsSync(cache)).toBe(true)

    // #when the suite is disposed
    await disposeSuite([box], [])

    // #then the sandbox and the cache are gone, and the next sandbox does not reuse the removed path
    expect(existsSync(box.root)).toBe(false)
    expect(existsSync(cache)).toBe(false)
    expect(sharedPluginCacheRoots()).toEqual([])
    const next = createSandbox()
    sandboxes.push(next)
    expect(next.cacheHome).not.toBe(cache)
  })
})
