import type {OpenCodeV2ServerHandle, OpenCodeV2ShutdownResult} from '@fro-bot/runtime'
import type {ActionInputs, CacheResult} from '../../shared/types.js'
import type {BootstrapPhaseResult} from './bootstrap.js'
import * as path from 'node:path'
import {ACTION_TRACING_OFF} from '@fro-bot/runtime'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {createMetricsCollector} from '../../features/observability/index.js'
import {createRecordingTracer, spanNamed} from '../../shared/lifecycle-tracer.testing.js'
import {createMockLogger} from '../../shared/test-helpers.js'

const mocks = vi.hoisted(() => ({
  restoreCache: vi.fn(),
  checkpointDatabase: vi.fn(),
  cleanStorage: vi.fn(),
  verifyDatabaseUsable: vi.fn(),
  ensureProjectId: vi.fn(),
  startActionOpenCodeV2: vi.fn(),
  setFailed: vi.fn(),
  setSecret: vi.fn(),
}))

vi.mock('@actions/core', () => ({
  setFailed: mocks.setFailed,
  setSecret: mocks.setSecret,
  info: vi.fn(),
  warning: vi.fn(),
  debug: vi.fn(),
}))

vi.mock('../../services/cache/index.js', () => ({
  buildCacheKeyComponents: () => ({agentIdentity: 'github', repo: 'owner/repo', ref: 'main', os: 'Linux'}),
  restoreCache: mocks.restoreCache,
  checkpointDatabase: mocks.checkpointDatabase,
  cleanStorage: mocks.cleanStorage,
  verifyDatabaseUsable: mocks.verifyDatabaseUsable,
}))

vi.mock('../../services/setup/project-id.js', () => ({ensureProjectId: mocks.ensureProjectId}))

vi.mock('../../shared/env.js', () => ({
  getGitHubWorkspace: () => '/tmp/../workspace',
  getOpenCodeAuthPath: () => '/xdg/opencode/auth.json',
  getOpenCodeStoragePath: () => '/xdg/opencode/storage',
  getGitHubRunId: () => 777,
  getGitHubRunAttempt: () => 2,
}))

vi.mock('./v2-server.js', () => ({startActionOpenCodeV2: mocks.startActionOpenCodeV2}))

vi.mock('../../shared/logger.js', () => ({
  createLogger: () => ({debug: vi.fn(), info: vi.fn(), warning: vi.fn(), error: vi.fn()}),
}))

const V2_VERSION = '2.2.5'

function inputs(overrides: Partial<ActionInputs> = {}): ActionInputs {
  return {
    githubToken: 'ghp_test',
    authJson: '{"anthropic":{"type":"api","key":"sk-ant-test"}}',
    trustedHeadSha: '',
    prompt: null,
    systemPromptAppend: null,
    sessionRetention: 50,
    opencodeVersion: V2_VERSION,
    outputMode: 'branch-pr',
    agent: null,
    model: {providerID: 'anthropic', modelID: 'claude-sonnet'},
    timeoutMs: 600_000,
    serverBootstrapTimeoutMs: 5000,
    skipCache: false,
    systematicVersion: 'latest',
    opencodeConfig: '{"share":"disabled"}',
    systematicConfig: null,
    dedupWindow: 0,
    responseMode: 'github',
    credentialEvents: [],
    expectDelivery: {kind: 'off'},
    reviewSkipLabel: null,
    brokeredPushExtraPaths: [],
    repoSkills: false,
    isolateAgent: false,
    agentStateHome: null,
    tracing: {enabled: false},
    storeConfig: {enabled: false, bucket: '', region: '', prefix: 'fro-bot-state'},
    ...overrides,
  }
}

function bootstrap(
  version: string,
  overrides: Partial<ActionInputs> = {},
  credential: BootstrapPhaseResult['credential'] = 'provision',
): BootstrapPhaseResult {
  return {
    inputs: inputs(overrides),
    logger: createMockLogger(),
    opencodeResult: {path: '/opt/opencode', version},
    delivery: 'model-gh',
    credential,
    responseFilePath: null,
    expectDelivery: {kind: 'off'},
    responseFilePathCandidates: null,
    trustedHeadSha: '',
    sandboxTools: null,
  }
}

function cacheHit(): CacheResult {
  return {hit: true, key: 'k', restoredPath: '/xdg/opencode/storage', corrupted: false, source: 'cache'}
}

function v2Handle(): {handle: OpenCodeV2ServerHandle; shutdown: ReturnType<typeof vi.fn>} {
  const shutdown = vi.fn(async (): Promise<OpenCodeV2ShutdownResult> => ({
    interrupts: {stopped: [], notRunning: [], unconfirmed: []},
    exit: {outcome: 'graceful', code: 0, signal: null},
  }))
  return {
    shutdown,
    handle: {
      url: 'http://127.0.0.1:1',
      pid: 1,
      directory: '/workspace',
      fetch: vi.fn(),
      authorizationHeader: () => 'Basic x',
      exited: new Promise(() => undefined),
      registerOwnedSession: () => undefined,
      shutdown,
      endStdin: vi.fn(),
    },
  }
}

describe('runCacheRestore on OpenCode V2', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.restoreCache.mockResolvedValue(cacheHit())
    mocks.checkpointDatabase.mockResolvedValue({status: 'nothing-to-checkpoint'})
    mocks.verifyDatabaseUsable.mockResolvedValue({usable: true})
    mocks.ensureProjectId.mockResolvedValue({projectId: 'a'.repeat(40), source: 'cached'})
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('starts the V2 server with the run, restore and credential facts', async () => {
    // #given
    const {handle} = v2Handle()
    mocks.startActionOpenCodeV2.mockResolvedValue({success: true, data: handle})
    const {runCacheRestore} = await import('./cache-restore.js')

    // #when
    await runCacheRestore(bootstrap(V2_VERSION), createMetricsCollector(), null, ACTION_TRACING_OFF)

    // #then
    const call = mocks.startActionOpenCodeV2.mock.calls[0]?.[0] as Record<string, unknown>
    expect(call).toMatchObject({
      binaryPath: '/opt/opencode',
      workspacePath: '/workspace',
      authJson: '{"anthropic":{"type":"api","key":"sk-ant-test"}}',
      opencodeConfig: '{"share":"disabled"}',
      systematicVersion: 'latest',
      model: 'anthropic/claude-sonnet',
      dbPath: path.join('/xdg/opencode', 'opencode.db'),
      authPath: '/xdg/opencode/auth.json',
      runId: 777,
      runAttempt: 2,
    })
    expect(call.env).toBe(process.env)
    // the password is registered for masking through the Actions runner
    ;(call.maskSecret as (value: string) => void)('pw')
    expect(mocks.setSecret).toHaveBeenCalledWith('pw')
  })

  it('threads the repo skills source to the V2 start, and passes none when there is none', async () => {
    // #given a trusted run's staged source
    mocks.startActionOpenCodeV2.mockResolvedValue({success: true, data: v2Handle().handle})
    const {runCacheRestore} = await import('./cache-restore.js')
    const repoSkills = {
      symlinkedSkillIds: [],
      sourceDir: '/runner/tmp/x/source-tree/.agents/skills',
      stagingRoot: '/runner/tmp/x',
    }

    // #when restoring with it, then without it
    await runCacheRestore(bootstrap(V2_VERSION), createMetricsCollector(), repoSkills, ACTION_TRACING_OFF)
    await runCacheRestore(bootstrap(V2_VERSION), createMetricsCollector(), null, ACTION_TRACING_OFF)

    // #then the V2 start received the source the first time, and null the second
    expect(mocks.startActionOpenCodeV2.mock.calls[0]?.[0]).toMatchObject({repoSkills})
    expect(mocks.startActionOpenCodeV2.mock.calls[1]?.[0]).toMatchObject({repoSkills: null})
  })

  it('threads the tracing host to the V2 start unchanged, off or on with the relay port and run identity', async () => {
    // #given an off host and an on host
    mocks.startActionOpenCodeV2.mockResolvedValue({success: true, data: v2Handle().handle})
    const {runCacheRestore} = await import('./cache-restore.js')
    const on = {
      host: 'action',
      tracing: 'on',
      relayPort: 43_210,
      identity: {repository: 'owner/repo', runId: '777', attempt: '2', job: 'review', trigger: 'pull_request'},
    } as const

    // #when restoring with each
    await runCacheRestore(bootstrap(V2_VERSION), createMetricsCollector(), null, ACTION_TRACING_OFF)
    await runCacheRestore(bootstrap(V2_VERSION), createMetricsCollector(), null, on)

    // #then the V2 start received exactly what the run decided
    expect(mocks.startActionOpenCodeV2.mock.calls[0]?.[0]).toMatchObject({tracing: ACTION_TRACING_OFF})
    expect(mocks.startActionOpenCodeV2.mock.calls[1]?.[0]).toMatchObject({tracing: on})
  })

  it.each([
    ['withhold', 'schedule'],
    ['provision', 'issue_comment'],
  ] as const)(
    'tells the V2 start the bootstrap credential disposition %s, whatever GITHUB_EVENT_NAME holds',
    async (credential, contradictingEventName) => {
      // #given a bootstrap result whose disposition disagrees with the event name in the environment
      vi.stubEnv('GITHUB_EVENT_NAME', contradictingEventName)
      mocks.startActionOpenCodeV2.mockResolvedValue({success: true, data: v2Handle().handle})
      const {runCacheRestore} = await import('./cache-restore.js')

      // #when restoring
      await runCacheRestore(bootstrap(V2_VERSION, {}, credential), createMetricsCollector(), null, ACTION_TRACING_OFF)

      // #then the V2 start received the bootstrap disposition, not one resolved from the environment
      expect(mocks.startActionOpenCodeV2.mock.calls[0]?.[0]).toMatchObject({credential})
    },
  )

  it('repairs the restored database before the spawn, exactly as V1 does', async () => {
    // #given a restore hit whose log needed a checkpoint
    mocks.checkpointDatabase.mockResolvedValue({status: 'checkpointed'})
    mocks.startActionOpenCodeV2.mockResolvedValue({success: true, data: v2Handle().handle})
    const order: string[] = []
    mocks.checkpointDatabase.mockImplementation(async () => {
      order.push('checkpoint')
      return {status: 'checkpointed'}
    })
    mocks.startActionOpenCodeV2.mockImplementation(async () => {
      order.push('spawn')
      return {success: true, data: v2Handle().handle}
    })
    const {runCacheRestore} = await import('./cache-restore.js')

    // #when
    await runCacheRestore(bootstrap(V2_VERSION), createMetricsCollector(), null, ACTION_TRACING_OFF)

    // #then
    expect(order).toEqual(['checkpoint', 'spawn'])
  })

  it('hands a complete start to the execution loop: the V2 handle is returned live and the run is not failed', async () => {
    // #given
    const {handle, shutdown} = v2Handle()
    mocks.startActionOpenCodeV2.mockResolvedValue({success: true, data: handle})
    const {runCacheRestore} = await import('./cache-restore.js')

    // #when
    const result = await runCacheRestore(bootstrap(V2_VERSION), createMetricsCollector(), null, ACTION_TRACING_OFF)

    // #then the server is left running for the loop and nothing failed
    expect(result).toMatchObject({serverHandle: handle})
    expect(shutdown).not.toHaveBeenCalled()
    expect(mocks.setFailed).not.toHaveBeenCalled()
  })

  it('names the stage of a failed V2 start and returns null', async () => {
    // #given
    mocks.startActionOpenCodeV2.mockResolvedValue({
      success: false,
      error: {stage: 'import-wait', message: 'no progress for 60s'},
    })
    const {runCacheRestore} = await import('./cache-restore.js')

    // #when
    const result = await runCacheRestore(bootstrap(V2_VERSION), createMetricsCollector(), null, ACTION_TRACING_OFF)

    // #then
    expect(result).toBeNull()
    expect(mocks.setFailed).toHaveBeenCalledTimes(1)
    expect(mocks.setFailed).toHaveBeenCalledWith('OpenCode V2 start failed (import-wait): no progress for 60s')
  })

  it('passes a null model when the model input is unset', async () => {
    mocks.startActionOpenCodeV2.mockResolvedValue({success: true, data: v2Handle().handle})
    const {runCacheRestore} = await import('./cache-restore.js')

    await runCacheRestore(bootstrap(V2_VERSION, {model: null}), createMetricsCollector(), null, ACTION_TRACING_OFF)

    expect(mocks.startActionOpenCodeV2.mock.calls[0]?.[0]).toMatchObject({model: null})
  })

  describe('with the lifecycle trace', () => {
    it('masks the server password through the run’s registry, which also tells GitHub', async () => {
      // #given a traced run's registry, whose masker is core.setSecret
      const {handle} = v2Handle()
      mocks.startActionOpenCodeV2.mockResolvedValue({success: true, data: handle})
      const {tracer, registry} = createRecordingTracer()
      const {runCacheRestore} = await import('./cache-restore.js')
      const mask = vi.spyOn(registry, 'mask')

      // #when the start mints and masks a password
      await runCacheRestore(bootstrap(V2_VERSION), createMetricsCollector(), null, ACTION_TRACING_OFF, {
        span: tracer.startSpan('cache restore'),
        registry,
      })
      ;(mocks.startActionOpenCodeV2.mock.calls[0]?.[0] as {maskSecret: (value: string) => void}).maskSecret(
        'mid-run-server-password-1',
      )

      // #then the registry saw it, so the scrubber knows it
      expect(mask).toHaveBeenCalledWith('mid-run-server-password-1', 'server-credential')
      expect(registry.literals()).toContain('mid-run-server-password-1')
    })

    it('hands the restore tiers and the server start their spans, and ends a failed start failed with its error', async () => {
      // #given a start that fails at the import wait
      mocks.startActionOpenCodeV2.mockResolvedValue({
        success: false,
        error: {stage: 'import-wait', message: 'no progress for 60s'},
      })
      const {tracer, registry, exported} = createRecordingTracer()
      const {runCacheRestore} = await import('./cache-restore.js')
      const phase = tracer.startSpan('cache restore')

      // #when
      const result = await runCacheRestore(bootstrap(V2_VERSION), createMetricsCollector(), null, ACTION_TRACING_OFF, {
        span: phase,
        registry,
      })
      phase.end({outcome: 'failed'})
      tracer.root.end()
      await tracer.flush()

      // #then the restore was given the phase span, and the server start is its failed child
      expect(result).toBeNull()
      expect(mocks.restoreCache.mock.calls[0]?.[0]).toHaveProperty('traceSpan')
      expect(mocks.startActionOpenCodeV2.mock.calls[0]?.[0]).toHaveProperty('traceSpan')
      const server = spanNamed(exported, 'server start')
      expect(server.parentSpanId).toBe(spanNamed(exported, 'cache restore').spanId)
      expect(server.attributes['fro_bot.outcome']).toBe('failed')
      expect(server.attributes['fro_bot.reason']).toBe('import-wait-failed')
      expect(server.events.find(event => event.name === 'exception')?.attributes['exception.message']).toBe(
        'no progress for 60s',
      )
    })

    it('still masks with GitHub alone and opens no span when the run has no trace', async () => {
      // #given no trace argument, as every caller before this change
      const {handle} = v2Handle()
      mocks.startActionOpenCodeV2.mockResolvedValue({success: true, data: handle})
      const {runCacheRestore} = await import('./cache-restore.js')

      // #when
      await runCacheRestore(bootstrap(V2_VERSION), createMetricsCollector(), null, ACTION_TRACING_OFF)
      ;(mocks.startActionOpenCodeV2.mock.calls[0]?.[0] as {maskSecret: (value: string) => void}).maskSecret('pw-2')

      // #then
      expect(mocks.setSecret).toHaveBeenCalledWith('pw-2')
      expect(mocks.restoreCache.mock.calls[0]?.[0]).not.toHaveProperty('traceSpan')
      expect(mocks.startActionOpenCodeV2.mock.calls[0]?.[0]).not.toHaveProperty('traceSpan')
    })
  })
})
