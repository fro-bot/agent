import type {OpenCodeV2ServerHandle, SessionSearchResult} from '@fro-bot/runtime'
import type {executeOpenCodeV2} from '../../features/agent/execution-v2.js'
import type {AgentResultV2} from '../../features/agent/live-observation-v2.js'
import type {AgentResult} from '../../features/agent/types.js'
import type {MetricsCollector} from '../../features/observability/index.js'
import type {LifecycleSpan} from '../../shared/lifecycle-tracer.js'
import type {BootstrapPhaseResult} from './bootstrap.js'
import type {CacheRestorePhaseResult} from './cache-restore.js'
import type {RoutingPhaseResult} from './routing.js'
import type {SessionPrepPhaseResult} from './session-prep.js'
import {buildAgentPrompt} from '@fro-bot/runtime'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {createMockLogger} from '../../shared/test-helpers.js'
import {computeDrainDeadlineMs, DEFAULT_DRAIN_TEARDOWN_RESERVE_MS, runExecute} from './execute.js'

const mocks = vi.hoisted(() => ({
  updateSession: vi.fn(),
  stopAndConfirmQuietV2: vi.fn(),
  parseResponseFile: vi.fn(),
  readResponseFile: vi.fn(),
  executeOpenCodeV2: vi.fn<typeof executeOpenCodeV2>(),
  removeResponseFile: vi.fn(),
  resolveOutputMode: vi.fn(),
  saveState: vi.fn(),
  getInput: vi.fn(),
  setOutput: vi.fn(),
  warning: vi.fn(),
  searchSessions: vi.fn(),
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
  },
}))

vi.mock('@actions/core', () => ({
  getInput: mocks.getInput,
  saveState: mocks.saveState,
  setOutput: mocks.setOutput,
  warning: mocks.warning,
}))

vi.mock('node:fs/promises', () => ({
  readFile: mocks.readResponseFile,
  rm: mocks.removeResponseFile,
}))

vi.mock('@fro-bot/runtime', async importOriginal => {
  const original: typeof import('@fro-bot/runtime') = await importOriginal()
  return {
    ...original,
    parseResponseFile: mocks.parseResponseFile,
    // Routed onto the readFile mock so these tests keep exercising recovery; the real no-follow refusals are tested in
    // response-read-safety.test.ts.
    readTextNoFollow: async (file: string): Promise<string> => mocks.readResponseFile(file, 'utf8') as Promise<string>,
  }
})

vi.mock('@fro-bot/runtime/session-v2', async importOriginal => {
  const original: typeof import('@fro-bot/runtime/session-v2') = await importOriginal()
  return {...original, searchSessionsV2: mocks.searchSessions}
})

vi.mock('../../features/agent/index.js', () => ({
  resolveOutputMode: mocks.resolveOutputMode,
}))

vi.mock('../../features/agent/execution-v2.js', () => ({
  executeOpenCodeV2: mocks.executeOpenCodeV2,
  createActionClientV2: vi.fn(() => ({updateSession: mocks.updateSession})),
}))

vi.mock('../../features/agent/drain-v2.js', () => ({stopAndConfirmQuietV2: mocks.stopAndConfirmQuietV2}))

vi.mock('../../shared/logger.js', () => ({createLogger: vi.fn(() => mocks.logger)}))

function createAgentResult(overrides: Partial<AgentResult> = {}): AgentResult {
  return {
    success: false,
    exitCode: 1,
    duration: 1,
    sessionId: 'overflowed-session',
    error: 'context overflow',
    tokenUsage: null,
    model: null,
    cost: null,
    prsCreated: [],
    commitsCreated: [],
    commentsPosted: 0,
    llmError: {
      type: 'context_overflow',
      message: 'The model context window was exceeded.',
      retryable: false,
    },
    observationGap: false,
    ...overrides,
  }
}

function createBootstrap(
  timeoutMs: number,
  overrides: Partial<
    Pick<
      BootstrapPhaseResult,
      'credential' | 'delivery' | 'deliveryReceiptPath' | 'expectDelivery' | 'responseFilePath'
    >
  > = {},
): BootstrapPhaseResult {
  return {
    inputs: {
      githubToken: 'github-token',
      authJson: '{}',
      trustedHeadSha: '',
      prompt: null,
      systemPromptAppend: null,
      outputMode: 'branch-pr',
      sessionRetention: 50,
      storeConfig: {enabled: false, bucket: '', region: '', prefix: 'test'},
      agent: null,
      model: null,
      timeoutMs,
      serverBootstrapTimeoutMs: 5000,
      opencodeVersion: '1.0.0',
      skipCache: false,
      systematicVersion: '1.0.0',
      opencodeConfig: null,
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
    },
    logger: mocks.logger,
    opencodeResult: {path: 'opencode', version: '1.0.0'},
    delivery: overrides.delivery ?? 'model-gh',
    credential: overrides.credential ?? 'withhold',
    expectDelivery: overrides.expectDelivery ?? {kind: 'off'},
    responseFilePath: overrides.responseFilePath ?? null,
    responseFilePathCandidates: null,
    deliveryReceiptPath: overrides.deliveryReceiptPath ?? null,
    trustedHeadSha: '',
    sandboxTools: null,
  }
}

function createRouting(): RoutingPhaseResult {
  return {
    githubClient: {} as RoutingPhaseResult['githubClient'],
    triggerResult: {
      shouldProcess: true,
      context: {
        eventType: 'pull_request',
        eventName: 'pull_request',
        repo: {owner: 'owner', repo: 'repo'},
        ref: 'refs/pull/42/merge',
        sha: 'sha',
        runId: 123,
        actor: 'actor',
        action: 'opened',
        author: {login: 'author', association: 'CONTRIBUTOR', isBot: false},
        target: null,
        commentBody: null,
        commentId: null,
        hasMention: false,
        command: null,
        isBotReviewRequested: false,
        raw: {},
      },
    },
    agentContext: {
      eventName: 'pull_request',
      repo: 'owner/repo',
      ref: 'refs/pull/42/merge',
      actor: 'actor',
      runId: '123',
      issueNumber: 42,
      issueTitle: 'Review pull request',
      issueType: 'pr',
      commentBody: null,
      commentAuthor: null,
      commentId: null,
      defaultBranch: 'main',
      diffContext: null,
      hydratedContext: null,
      authorAssociation: 'CONTRIBUTOR',
      isRequestedReviewer: false,
    },
    botLogin: 'fro-bot',
  }
}

function createSessionPrep(): SessionPrepPhaseResult {
  return {
    recentSessions: [],
    priorWorkContext: [],
    attachmentResult: null,
    normalizedWorkspace: '/workspace',
    logicalKey: {key: 'pr:42', entityType: 'pr', entityId: '42'},
    continueSessionId: 'overflowed-session',
    isContinuation: true,
    sessionTitle: 'Review pull request',
  }
}

function createCacheRestore(): CacheRestorePhaseResult {
  return {
    cacheResult: {hit: true, key: 'cache-key', restoredPath: '/cache', corrupted: false, source: 'cache'},
    cacheStatus: 'hit',
    serverHandle: {
      url: 'http://127.0.0.1:4096',
      directory: '/workspace',
      fetch: vi.fn(),
      registerOwnedSession: vi.fn(),
      shutdown: vi.fn(),
    } as unknown as OpenCodeV2ServerHandle,
  }
}

function createMetrics(): MetricsCollector {
  return {
    start: vi.fn(),
    end: vi.fn(),
    setCacheStatus: vi.fn(),
    setCacheSource: vi.fn(),
    addSessionUsed: vi.fn(),
    addSessionCreated: vi.fn(),
    addPRCreated: vi.fn(),
    addCommitCreated: vi.fn(),
    incrementComments: vi.fn(),
    setTokenUsage: vi.fn(),
    recordError: vi.fn(),
    getMetrics: vi.fn(),
  }
}

async function restart(first: AgentResultV2, second: AgentResultV2) {
  mocks.searchSessions.mockResolvedValue({success: true, data: []})
  mocks.executeOpenCodeV2.mockResolvedValueOnce(first).mockResolvedValueOnce(second)
  return runExecute(createBootstrap(0), createRouting(), createCacheRestore(), createSessionPrep(), createMetrics())
}

async function runWithHook(beforeAgent: () => Promise<void>): Promise<void> {
  await runExecute(
    createBootstrap(1_000),
    createRouting(),
    createCacheRestore(),
    createSessionPrep(),
    createMetrics(),
    undefined,
    undefined,
    beforeAgent,
  )
}

describe('runExecute overflow recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.executeOpenCodeV2.mockReset()
    mocks.readResponseFile.mockRejectedValue(Object.assign(new Error('ENOENT'), {code: 'ENOENT'}))
    mocks.parseResponseFile.mockReset()
    mocks.resolveOutputMode.mockReturnValue('branch-pr')
    mocks.getInput.mockReturnValue('branch-pr')
    mocks.updateSession.mockResolvedValue({success: true, data: undefined})
    mocks.stopAndConfirmQuietV2.mockResolvedValue({quiet: true})
    mocks.removeResponseFile.mockResolvedValue(undefined)
    mocks.searchSessions.mockResolvedValue({success: true, data: []})
  })

  it('does not warn on legacy branch/PR language while resolving auto safely', async () => {
    // #given a manual auto request whose prompt contains former legacy delivery language
    vi.stubEnv('SKIP_AGENT_EXECUTION', 'true')
    mocks.getInput.mockReturnValue('auto')
    mocks.resolveOutputMode.mockReturnValue('working-dir')
    const baseBootstrap = createBootstrap(1_000)
    const bootstrap: BootstrapPhaseResult = {
      ...baseBootstrap,
      inputs: {...baseBootstrap.inputs, outputMode: 'auto', prompt: 'please create a pr'},
    }
    const baseRouting = createRouting()
    const routing: RoutingPhaseResult = {
      ...baseRouting,
      triggerResult: {
        ...baseRouting.triggerResult,
        context: {...baseRouting.triggerResult.context, eventType: 'workflow_dispatch', eventName: 'workflow_dispatch'},
      },
    }

    // #when the execute phase resolves the delivery contract
    const result = await runExecute(bootstrap, routing, createCacheRestore(), createSessionPrep(), createMetrics())

    // #then prompt wording has no effect and does not emit a migration warning
    expect(result.resolvedOutputMode).toBe('working-dir')
    expect(mocks.warning).not.toHaveBeenCalled()
    expect(result.outputModeMigration).toEqual({requested: 'auto', resolved: 'working-dir'})
    expect(mocks.setOutput).not.toHaveBeenCalled()
  })

  it.each([
    {input: '', configured: 'auto', resolved: 'working-dir', requested: 'omitted'},
    {input: 'auto', configured: 'auto', resolved: 'working-dir', requested: 'auto'},
    {input: 'branch-pr', configured: 'branch-pr', resolved: 'branch-pr', requested: 'explicit'},
  ] as const)(
    'emits the requested-state migration record for $requested',
    async ({input, configured, resolved, requested}) => {
      // #given a valid manual output-mode request in each public compatibility state
      vi.stubEnv('SKIP_AGENT_EXECUTION', 'true')
      mocks.getInput.mockReturnValue(input)
      mocks.resolveOutputMode.mockReturnValue(resolved)
      const baseBootstrap = createBootstrap(1_000)
      const bootstrap: BootstrapPhaseResult = {
        ...baseBootstrap,
        inputs: {...baseBootstrap.inputs, outputMode: configured},
      }
      const baseRouting = createRouting()
      const routing: RoutingPhaseResult = {
        ...baseRouting,
        triggerResult: {
          ...baseRouting.triggerResult,
          context: {
            ...baseRouting.triggerResult.context,
            eventType: 'workflow_dispatch',
            eventName: 'workflow_dispatch',
          },
        },
      }

      // #when the execute phase resolves and publishes the migration contract
      const result = await runExecute(bootstrap, routing, createCacheRestore(), createSessionPrep(), createMetrics())

      // #then the scalar result and structured output preserve the requested state
      expect(result.resolvedOutputMode).toBe(resolved)
      expect(result.outputModeMigration).toEqual({requested, resolved})
      expect(mocks.setOutput).not.toHaveBeenCalled()
    },
  )

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  describe('the hook that runs just before the agent starts', () => {
    it('gets the output-mode state once, before the first execution and not again for a restart', async () => {
      // #given an overflowing first execution, so the phase starts the agent twice
      mocks.getInput.mockReturnValue('')
      mocks.resolveOutputMode.mockReturnValue('working-dir')
      const order: string[] = []
      mocks.executeOpenCodeV2
        .mockImplementationOnce(async () => {
          order.push('agent')
          return createAgentResult()
        })
        .mockImplementationOnce(async () => {
          order.push('agent')
          return createAgentResult({success: true, exitCode: 0, sessionId: 'recovery-session', llmError: null})
        })
      const beforeAgent = vi.fn(async () => {
        order.push('hook')
      })

      // #when
      await runWithHook(beforeAgent)

      // #then
      expect(order).toEqual(['hook', 'agent', 'agent'])
      expect(beforeAgent).toHaveBeenCalledExactlyOnceWith({requested: 'omitted', resolved: 'working-dir'})
    })

    it('is not called when no agent runs', async () => {
      vi.stubEnv('SKIP_AGENT_EXECUTION', 'true')
      const beforeAgent = vi.fn(async () => {})

      await runWithHook(beforeAgent)

      expect(beforeAgent).not.toHaveBeenCalled()
    })
  })

  it('hands the execution span to every execution it starts, the overflow restart included', async () => {
    // #given an overflowing first execution and a traced run
    const span = {addEvent: vi.fn()} as unknown as LifecycleSpan
    mocks.executeOpenCodeV2
      .mockResolvedValueOnce(createAgentResult())
      .mockResolvedValueOnce(
        createAgentResult({success: true, exitCode: 0, error: null, sessionId: 'recovered-session', llmError: null}),
      )

    // #when
    await runExecute(
      createBootstrap(1_000),
      createRouting(),
      createCacheRestore(),
      createSessionPrep(),
      createMetrics(),
      undefined,
      span,
    )

    // #then
    expect(mocks.executeOpenCodeV2).toHaveBeenCalledTimes(2)
    expect(mocks.executeOpenCodeV2.mock.calls[0]?.[6]).toBe(span)
    expect(mocks.executeOpenCodeV2.mock.calls[1]?.[6]).toBe(span)
  })

  it('archives the overflowed session and restarts once with fresh bounded context', async () => {
    // #given the first execution overflows without delivering a response
    const recoveryContext: readonly SessionSearchResult[] = [{sessionId: 'prior-session', matches: []}]
    const firstResult = createAgentResult()
    const recoveredResult = createAgentResult({
      success: true,
      exitCode: 0,
      error: null,
      sessionId: 'recovered-session',
      commentsPosted: 1,
      llmError: null,
    })
    mocks.searchSessions.mockResolvedValue({success: true, data: recoveryContext})
    mocks.executeOpenCodeV2.mockResolvedValueOnce(firstResult).mockResolvedValueOnce(recoveredResult)
    // the backend's creation reads the clock once before the execution start does
    const nowSpy = vi
      .spyOn(Date, 'now')
      .mockReturnValueOnce(1_000)
      .mockReturnValueOnce(1_000)
      .mockReturnValueOnce(1_100)
      .mockReturnValue(1_100)

    // #when the execute phase runs
    let result: Awaited<ReturnType<typeof runExecute>>
    try {
      result = await runExecute(
        createBootstrap(1_000),
        createRouting(),
        createCacheRestore(),
        createSessionPrep(),
        createMetrics(),
      )
    } finally {
      nowSpy.mockRestore()
    }

    // #then the overflowed session is archived and the fresh attempt receives bounded recovery state
    expect(mocks.updateSession).toHaveBeenCalledWith(
      expect.objectContaining({sessionId: 'overflowed-session', archived: true}),
    )
    expect(mocks.searchSessions).toHaveBeenCalledWith(
      'pr:42',
      expect.anything(),
      '/workspace',
      {limit: 5, excludeSessionIds: ['overflowed-session']},
      mocks.logger,
    )
    expect(mocks.executeOpenCodeV2).toHaveBeenCalledTimes(2)

    const secondPrompt = mocks.executeOpenCodeV2.mock.calls[1]?.[0]
    const secondConfig = mocks.executeOpenCodeV2.mock.calls[1]?.[2]
    expect(secondPrompt?.sessionContext?.priorWorkContext).toEqual(recoveryContext)
    expect(secondPrompt?.currentThreadSessionId).toBeNull()
    expect(secondPrompt?.isContinuation).toBe(false)
    expect(secondConfig?.continueSessionId).toBeUndefined()
    expect(secondConfig?.timeoutMs).toBe(900)
    expect(result).toMatchObject({
      success: true,
      sessionId: 'recovered-session',
      commentsPosted: 1,
      overflowRecovery: {recovered: true, archivedSessionId: 'overflowed-session', archiveSucceeded: true},
    })
  })

  describe('the usage an overflow restart hands the release', () => {
    const source = (rootSessionId: string, vouched = true) => ({rootSessionId, baseline: null, since: 1_000, vouched})
    const recovered = createAgentResult({
      success: true,
      exitCode: 0,
      error: null,
      sessionId: 'recovered-session',
      llmError: null,
    })

    it("keeps both attempts' roots, the first one retained from before the archive, in order", async () => {
      // #given
      const result = await restart(
        {...createAgentResult(), usageSources: [source('overflowed-session')]},
        {...recovered, usageSources: [source('recovered-session')]},
      )

      // #then
      expect(result.usageSources?.map(entry => entry.rootSessionId)).toEqual([
        'overflowed-session',
        'recovered-session',
      ])
    })

    it("keeps the first attempt's tracked children on its source, taken before the archive", async () => {
      // #given the first attempt tracked a child in its own ledger, which the restart then replaces
      mocks.searchSessions.mockResolvedValue({success: true, data: []})
      mocks.executeOpenCodeV2
        .mockImplementationOnce(async (_prompt, _logger, _config, _handle, ledger) => {
          // Settled, so the drain has nothing to stop and the restart is safe.
          ledger?.adopt('ses_kid', 'child')
          ledger?.settle('ses_kid')
          return {...createAgentResult(), usageSources: [source('overflowed-session')]}
        })
        .mockResolvedValueOnce({...recovered, usageSources: [source('recovered-session')]})

      // #when
      const result = await runExecute(
        createBootstrap(0),
        createRouting(),
        createCacheRestore(),
        createSessionPrep(),
        createMetrics(),
      )

      // #then only the first attempt's source carries it
      expect(result.usageSources?.map(entry => entry.tracked)).toEqual([['ses_kid'], undefined])
    })

    it('has nothing to read when either attempt has no source', async () => {
      // #given / #when / #then
      expect(
        (await restart(createAgentResult(), {...recovered, usageSources: [source('r')]})).usageSources,
      ).toBeUndefined()
      expect(
        (await restart({...createAgentResult(), usageSources: [source('o')]}, recovered)).usageSources,
      ).toBeUndefined()
    })

    it('reads no usage on the launch path: a server whose session reads hang cannot delay or stop the restart', async () => {
      // #given an eligible overflow under an Action deadline, and a server whose every request hangs
      const hanging = vi.fn(async (_path: string): Promise<Response> => new Promise<Response>(() => undefined))
      const cacheRestore = createCacheRestore()
      const serverHandle = {...cacheRestore.serverHandle, fetch: hanging} as unknown as OpenCodeV2ServerHandle
      const nowSpy = vi
        .spyOn(Date, 'now')
        .mockReturnValueOnce(1_000)
        .mockReturnValueOnce(1_000)
        .mockReturnValueOnce(1_100)
        .mockReturnValue(1_100)
      mocks.searchSessions.mockResolvedValue({success: true, data: []})
      mocks.executeOpenCodeV2
        .mockResolvedValueOnce({...createAgentResult(), usageSources: [source('overflowed-session')]})
        .mockResolvedValueOnce({...recovered, usageSources: [source('recovered-session')]})

      try {
        // #when
        const result = await runExecute(
          createBootstrap(1_000),
          createRouting(),
          {...cacheRestore, serverHandle},
          createSessionPrep(),
          createMetrics(),
        )

        // #then the restart ran with its full remaining budget and nothing was requested of the server
        expect(mocks.executeOpenCodeV2).toHaveBeenCalledTimes(2)
        expect(mocks.executeOpenCodeV2.mock.calls[1]?.[2]?.timeoutMs).toBe(900)
        expect(result).toMatchObject({success: true, overflowRecovery: {recovered: true}})
        expect(hanging).not.toHaveBeenCalled()
      } finally {
        nowSpy.mockRestore()
      }
    })
  })

  it('starts the replacement session through the same execution path with the same operator policy text', async () => {
    // #given an operator policy input, and a first execution that overflows
    // `executeOpenCodeV2` is mocked here, so the entry sync itself is asserted in execution-v2.test.ts: a run without
    // `continueSessionId` (which is what this restart is) creates a session and syncs both entries before its prompt.
    const bootstrap = createBootstrap(1_000)
    mocks.searchSessions.mockResolvedValue({success: true, data: []})
    mocks.executeOpenCodeV2
      .mockResolvedValueOnce(createAgentResult())
      .mockResolvedValueOnce(createAgentResult({success: true, exitCode: 0, error: null, llmError: null}))

    // #when
    await runExecute(
      {...bootstrap, inputs: {...bootstrap.inputs, systemPromptAppend: 'OPERATOR-POLICY-MARKER'}},
      createRouting(),
      createCacheRestore(),
      createSessionPrep(),
      createMetrics(),
    )

    // #then both executions receive the text, and the restart is a new session, so it takes the sync's fresh-session path
    expect(mocks.executeOpenCodeV2).toHaveBeenCalledTimes(2)
    expect(mocks.executeOpenCodeV2.mock.calls.map(call => call[0].systemPromptAppend)).toEqual([
      'OPERATOR-POLICY-MARKER',
      'OPERATOR-POLICY-MARKER',
    ])
    expect(mocks.executeOpenCodeV2.mock.calls[1]?.[2]?.continueSessionId).toBeUndefined()
  })

  it('still recovers from an overflow when the timeout is 0, and keeps the recovery attempt unbounded', async () => {
    // #given the `timeout` input is 0 (no Action deadline) and the first execution overflows
    const recoveredResult = createAgentResult({
      success: true,
      exitCode: 0,
      error: null,
      sessionId: 'recovered-session',
      commentsPosted: 1,
      llmError: null,
    })
    mocks.executeOpenCodeV2.mockResolvedValueOnce(createAgentResult()).mockResolvedValueOnce(recoveredResult)
    // the backend's creation reads the clock once before the execution start does
    const nowSpy = vi
      .spyOn(Date, 'now')
      .mockReturnValueOnce(1_000)
      .mockReturnValueOnce(1_000)
      .mockReturnValueOnce(5_000)
      .mockReturnValue(5_000)

    // #when the execute phase runs, with time having passed since it started
    let result: Awaited<ReturnType<typeof runExecute>>
    try {
      result = await runExecute(
        createBootstrap(0),
        createRouting(),
        createCacheRestore(),
        createSessionPrep(),
        createMetrics(),
      )
    } finally {
      nowSpy.mockRestore()
    }

    // #then recovery ran, and its execution config still means "no deadline" (0), not a finite remainder
    expect(mocks.executeOpenCodeV2).toHaveBeenCalledTimes(2)
    expect(mocks.executeOpenCodeV2.mock.calls[1]?.[2]?.timeoutMs).toBe(0)
    expect(result).toMatchObject({
      success: true,
      sessionId: 'recovered-session',
      overflowRecovery: {recovered: true, archivedSessionId: 'overflowed-session', archiveSucceeded: true},
    })
  })

  it('archives the second overflow and does not start a third attempt', async () => {
    // #given both the original and fresh sessions overflow without delivering a response
    const secondOverflowResult = createAgentResult({sessionId: 'recovery-overflowed-session'})
    mocks.executeOpenCodeV2.mockResolvedValueOnce(createAgentResult()).mockResolvedValueOnce(secondOverflowResult)
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValueOnce(1_000).mockReturnValueOnce(1_100).mockReturnValue(1_100)

    // #when the execute phase runs
    let result: Awaited<ReturnType<typeof runExecute>>
    try {
      result = await runExecute(
        createBootstrap(1_000),
        createRouting(),
        createCacheRestore(),
        createSessionPrep(),
        createMetrics(),
      )
    } finally {
      nowSpy.mockRestore()
    }

    // #then recovery is bounded to exactly one restart and both failed sessions are archived
    expect(mocks.executeOpenCodeV2).toHaveBeenCalledTimes(2)
    expect(mocks.updateSession).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({sessionId: 'overflowed-session', archived: true}),
    )
    expect(mocks.updateSession).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({sessionId: 'recovery-overflowed-session', archived: true}),
    )
    expect(result).toMatchObject({
      success: false,
      sessionId: 'recovery-overflowed-session',
      overflowRecovery: {recovered: false, archivedSessionId: 'overflowed-session', archiveSucceeded: true},
    })
  })

  it('records a failed first archive and warns while continuing recovery', async () => {
    // #given the first archive fails but the fresh attempt succeeds
    const recoveredResult = createAgentResult({
      success: true,
      exitCode: 0,
      error: null,
      sessionId: 'recovered-session',
      llmError: null,
    })
    mocks.updateSession
      .mockResolvedValueOnce({success: false, error: {kind: 'server'}})
      .mockResolvedValueOnce({success: true, data: undefined})
    mocks.executeOpenCodeV2.mockResolvedValueOnce(createAgentResult()).mockResolvedValueOnce(recoveredResult)
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValueOnce(1_000).mockReturnValueOnce(1_100).mockReturnValue(1_100)

    // #when the execute phase runs
    let result: Awaited<ReturnType<typeof runExecute>>
    try {
      result = await runExecute(
        createBootstrap(1_000),
        createRouting(),
        createCacheRestore(),
        createSessionPrep(),
        createMetrics(),
      )
    } finally {
      nowSpy.mockRestore()
    }

    // #then the failed archive is visible in metadata and the run still attempts recovery
    expect(mocks.logger.warning).toHaveBeenCalledWith(
      'Overflowed session archive failed; next run may re-continue it',
      {sessionId: 'overflowed-session'},
    )
    expect(result.overflowRecovery).toMatchObject({
      recovered: true,
      archivedSessionId: 'overflowed-session',
      archiveSucceeded: false,
    })
  })

  it.each([
    ['the primary file carries a verdict the surface does not take', {primary: true}],
    ['the response is only at a fallback path', {primary: false}],
  ])('does not restart when delivery would post what is there: %s', async (_label, {primary}) => {
    // #given an overflowed attempt that left an answer, on a comment surface
    const responseFilePath = '/fixture/fro-bot-response.md'
    const fallbackPath = '/fixture/workspace/fro-bot-response.md'
    const {parseResponseFile} = await vi.importActual<typeof import('@fro-bot/runtime')>('@fro-bot/runtime')
    mocks.parseResponseFile.mockImplementation(parseResponseFile)
    mocks.readResponseFile.mockImplementation(async (file: string) => {
      if (primary && file === responseFilePath) return '---\nverdict: approve\n---\nLooks good.\n'
      if (!primary && file === fallbackPath) return 'Looks good.\n'
      throw Object.assign(new Error('missing'), {code: 'ENOENT'})
    })
    mocks.executeOpenCodeV2.mockResolvedValueOnce(createAgentResult())
    const bootstrap = createBootstrap(1_000, {delivery: 'file-convention', responseFilePath})
    const routing = createRouting()
    const comment = {...routing.triggerResult.context, eventType: 'issue_comment' as const}

    // #when
    const result = await runExecute(
      {...bootstrap, responseFilePathCandidates: {expectedPath: responseFilePath, fallbackPaths: [fallbackPath]}},
      {...routing, triggerResult: {...routing.triggerResult, context: comment}},
      createCacheRestore(),
      createSessionPrep(),
      createMetrics(),
    )

    // #then the answer is left in place and nothing is replayed
    expect(mocks.executeOpenCodeV2).toHaveBeenCalledOnce()
    expect(mocks.removeResponseFile).not.toHaveBeenCalled()
    expect(result.overflowRecovery).toBeUndefined()
  })

  it.each([
    ['the primary file', {primary: true}],
    ['a fallback path, the primary missing', {primary: false}],
  ])('restarts over a review without a verdict, which delivery would refuse: %s', async (_label, {primary}) => {
    // #given an overflowed attempt that left prose alone, on the surface that requires a verdict
    const responseFilePath = '/fixture/fro-bot-response.md'
    const fallbackPath = '/fixture/workspace/fro-bot-response.md'
    const {parseResponseFile} = await vi.importActual<typeof import('@fro-bot/runtime')>('@fro-bot/runtime')
    mocks.parseResponseFile.mockImplementation(parseResponseFile)
    mocks.readResponseFile.mockImplementation(async (file: string) => {
      if (file === (primary ? responseFilePath : fallbackPath)) return 'Looks good.\n'
      throw Object.assign(new Error('missing'), {code: 'ENOENT'})
    })
    const recovered = createAgentResult({success: true, exitCode: 0, error: null, llmError: null, sessionId: 'next'})
    mocks.executeOpenCodeV2.mockResolvedValueOnce(createAgentResult()).mockResolvedValueOnce(recovered)
    const bootstrap = createBootstrap(60_000, {delivery: 'file-convention', responseFilePath})

    // #when
    const result = await runExecute(
      {...bootstrap, responseFilePathCandidates: {expectedPath: responseFilePath, fallbackPaths: [fallbackPath]}},
      createRouting(),
      createCacheRestore(),
      createSessionPrep(),
      createMetrics(),
    )

    // #then
    expect(mocks.executeOpenCodeV2).toHaveBeenCalledTimes(2)
    expect(result.sessionId).toBe('next')
  })

  it('deletes a stale file-convention response before the fresh attempt', async () => {
    // #given the first attempt overflows after writing a response artifact
    const responseFilePath = '/fixture/fro-bot-response.md'
    const recoveredResult = createAgentResult({
      success: true,
      exitCode: 0,
      error: null,
      sessionId: 'recovered-session',
      llmError: null,
    })
    mocks.executeOpenCodeV2.mockResolvedValueOnce(createAgentResult()).mockResolvedValueOnce(recoveredResult)
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValueOnce(1_000).mockReturnValueOnce(1_100).mockReturnValue(1_100)

    // #when the execute phase runs in file-convention delivery mode
    let result: Awaited<ReturnType<typeof runExecute>>
    try {
      result = await runExecute(
        createBootstrap(1_000, {delivery: 'file-convention', responseFilePath}),
        createRouting(),
        createCacheRestore(),
        createSessionPrep(),
        createMetrics(),
      )
    } finally {
      nowSpy.mockRestore()
    }

    // #then the stale artifact is removed before the recovery execution starts
    expect(mocks.removeResponseFile).toHaveBeenCalledWith(responseFilePath, {force: true})
    const removeCallOrder = mocks.removeResponseFile.mock.invocationCallOrder[0]
    const recoveryCallOrder = mocks.executeOpenCodeV2.mock.invocationCallOrder[1]
    expect(removeCallOrder).toBeLessThan(recoveryCallOrder ?? Number.POSITIVE_INFINITY)
    expect(result.sessionId).toBe('recovered-session')
  })

  it('continues recovery with empty prior-work context when the recovery search fails', async () => {
    // #given recovery prior-work search throws after the overflowed session is archived
    const searchError = new Error('session search unavailable')
    const recoveredResult = createAgentResult({
      success: true,
      exitCode: 0,
      error: null,
      sessionId: 'recovered-session',
      llmError: null,
    })
    mocks.searchSessions.mockRejectedValue(searchError)
    mocks.executeOpenCodeV2.mockResolvedValueOnce(createAgentResult()).mockResolvedValueOnce(recoveredResult)
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValueOnce(1_000).mockReturnValueOnce(1_100).mockReturnValue(1_100)

    // #when the execute phase runs
    let result: Awaited<ReturnType<typeof runExecute>>
    try {
      result = await runExecute(
        createBootstrap(1_000),
        createRouting(),
        createCacheRestore(),
        createSessionPrep(),
        createMetrics(),
      )
    } finally {
      nowSpy.mockRestore()
    }

    // #then the fresh attempt still runs with no prior-work excerpts
    const recoveryPrompt = mocks.executeOpenCodeV2.mock.calls[1]?.[0]
    expect(recoveryPrompt?.sessionContext?.priorWorkContext).toEqual([])
    expect(mocks.logger.warning).toHaveBeenCalledWith(
      'Recovery prior-work search failed; proceeding with empty context',
      {error: searchError},
    )
    expect(result.sessionId).toBe('recovered-session')
  })

  it('keeps the original overflow failure when the shared deadline is exhausted', async () => {
    // #given the first attempt overflows and all remaining execution budget is consumed
    const firstResult = createAgentResult()
    mocks.executeOpenCodeV2.mockResolvedValueOnce(firstResult)
    // the backend's creation reads the clock once before the execution start does
    const nowSpy = vi
      .spyOn(Date, 'now')
      .mockReturnValueOnce(1_000)
      .mockReturnValueOnce(1_000)
      .mockReturnValueOnce(2_000)
      .mockReturnValue(2_000)

    // #when the execute phase runs with no remaining budget
    let result: Awaited<ReturnType<typeof runExecute>>
    try {
      result = await runExecute(
        createBootstrap(1_000),
        createRouting(),
        createCacheRestore(),
        createSessionPrep(),
        createMetrics(),
      )
    } finally {
      nowSpy.mockRestore()
    }

    // #then the first failure is returned and no fresh execution starts
    expect(mocks.executeOpenCodeV2).toHaveBeenCalledOnce()
    expect(mocks.updateSession).toHaveBeenCalledOnce()
    expect(result).toMatchObject({success: false, sessionId: 'overflowed-session'})
    expect(result.overflowRecovery).toBeUndefined()
  })

  it('does not restart an overflow attempt when a response file is already present', async () => {
    // #given the overflowed attempt has no inferred artifacts but a response file is present
    const deliveredOverflowResult = createAgentResult({commentsPosted: 0})
    const recoveredResult = createAgentResult({
      success: true,
      exitCode: 0,
      error: null,
      sessionId: 'recovered-session',
      llmError: null,
    })
    mocks.executeOpenCodeV2.mockResolvedValueOnce(deliveredOverflowResult).mockResolvedValueOnce(recoveredResult)
    mocks.readResponseFile.mockResolvedValue('A valid response body')
    mocks.parseResponseFile.mockReturnValue({success: true, data: {body: 'A valid response body', verdict: 'approve'}})

    // #when the execute phase runs
    const result = await runExecute(
      createBootstrap(1_000, {delivery: 'file-convention', responseFilePath: '/fixture/fro-bot-response.md'}),
      createRouting(),
      createCacheRestore(),
      createSessionPrep(),
      createMetrics(),
    )

    // #then no second delivery path is opened
    expect(mocks.executeOpenCodeV2).toHaveBeenCalledOnce()
    expect(mocks.updateSession).not.toHaveBeenCalled()
    expect(mocks.searchSessions).not.toHaveBeenCalled()
    expect(mocks.readResponseFile).toHaveBeenCalledOnce()
    expect(result.commentsPosted).toBe(0)
  })

  it('recovers when a response file exists but is not a valid deliverable', async () => {
    // #given the overflowed attempt left an empty response file
    const overflowResult = createAgentResult({commentsPosted: 0})
    const recoveredResult = createAgentResult({
      success: true,
      exitCode: 0,
      error: null,
      sessionId: 'recovered-session',
      llmError: null,
    })
    mocks.executeOpenCodeV2.mockResolvedValueOnce(overflowResult).mockResolvedValueOnce(recoveredResult)
    mocks.readResponseFile.mockResolvedValue('')
    mocks.parseResponseFile.mockReturnValue({
      success: false,
      error: {reason: 'empty', message: 'Response file is empty'},
    })

    // #when the execute phase runs
    const result = await runExecute(
      createBootstrap(1_000, {delivery: 'file-convention', responseFilePath: '/fixture/fro-bot-response.md'}),
      createRouting(),
      createCacheRestore(),
      createSessionPrep(),
      createMetrics(),
    )

    // #then recovery replaces the invalid artifact
    expect(mocks.executeOpenCodeV2).toHaveBeenCalledTimes(2)
    expect(mocks.updateSession).toHaveBeenCalledOnce()
    expect(result.overflowRecovery?.recovered).toBe(true)
  })

  it('does not recover when response-file status is unknown', async () => {
    // #given response-file inspection fails with an error other than missing-file
    const overflowResult = createAgentResult({commentsPosted: 0})
    const recoveredResult = createAgentResult({
      success: true,
      exitCode: 0,
      error: null,
      sessionId: 'recovered-session',
      llmError: null,
    })
    mocks.executeOpenCodeV2.mockResolvedValueOnce(overflowResult).mockResolvedValueOnce(recoveredResult)
    mocks.readResponseFile.mockRejectedValue(Object.assign(new Error('permission denied'), {code: 'EACCES'}))

    // #when the execute phase runs
    const result = await runExecute(
      createBootstrap(1_000, {delivery: 'file-convention', responseFilePath: '/fixture/fro-bot-response.md'}),
      createRouting(),
      createCacheRestore(),
      createSessionPrep(),
      createMetrics(),
    )

    // #then unknown delivery status conservatively suppresses recovery
    expect(mocks.executeOpenCodeV2).toHaveBeenCalledOnce()
    expect(mocks.updateSession).not.toHaveBeenCalled()
    expect(mocks.searchSessions).not.toHaveBeenCalled()
    expect(result.overflowRecovery).toBeUndefined()
  })

  it('does not recover a credential-provisioned overflow without a response file', async () => {
    // #given the overflowed attempt has no inferred artifacts and no response file
    const overflowResult = createAgentResult({commentsPosted: 0})
    const recoveredResult = createAgentResult({
      success: true,
      exitCode: 0,
      error: null,
      sessionId: 'recovered-session',
      llmError: null,
    })
    mocks.executeOpenCodeV2.mockResolvedValueOnce(overflowResult).mockResolvedValueOnce(recoveredResult)

    // #when the execute phase runs for a bootstrap that provisioned the credential on a pull_request routing event
    const result = await runExecute(
      createBootstrap(1_000, {
        delivery: 'file-convention',
        credential: 'provision',
        responseFilePath: '/fixture/fro-bot-response.md',
      }),
      createRouting(),
      createCacheRestore(),
      createSessionPrep(),
      createMetrics(),
    )

    // #then the bootstrap disposition, not the routing event name, prevents a fresh recovery attempt
    expect(mocks.executeOpenCodeV2).toHaveBeenCalledOnce()
    expect(mocks.updateSession).not.toHaveBeenCalled()
    expect(mocks.searchSessions).not.toHaveBeenCalled()
    expect(result.commentsPosted).toBe(0)
  })

  it('recovers an overflow for a bootstrap that withheld the credential, whatever the routing event name is', async () => {
    // #given the bootstrap withheld the credential and routing reports an event name that would provision it
    const recoveredResult = createAgentResult({
      success: true,
      exitCode: 0,
      error: null,
      sessionId: 'recovered-session',
      llmError: null,
    })
    mocks.executeOpenCodeV2.mockResolvedValueOnce(createAgentResult()).mockResolvedValueOnce(recoveredResult)
    const baseRouting = createRouting()
    const routing: RoutingPhaseResult = {
      ...baseRouting,
      triggerResult: {
        ...baseRouting.triggerResult,
        context: {...baseRouting.triggerResult.context, eventType: 'workflow_dispatch', eventName: 'workflow_dispatch'},
      },
    }
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValueOnce(1_000).mockReturnValueOnce(1_100).mockReturnValue(1_100)

    // #when the execute phase runs
    let result: Awaited<ReturnType<typeof runExecute>>
    try {
      result = await runExecute(
        createBootstrap(1_000, {credential: 'withhold'}),
        routing,
        createCacheRestore(),
        createSessionPrep(),
        createMetrics(),
      )
    } finally {
      nowSpy.mockRestore()
    }

    // #then the overflowed attempt is replayed because the bootstrap disposition allows it
    expect(mocks.executeOpenCodeV2).toHaveBeenCalledTimes(2)
    expect(result.sessionId).toBe('recovered-session')
  })

  it('does not recover non-context-overflow terminal errors', async () => {
    // #given the first attempt returns an unrelated terminal LLM error
    const nonOverflowResult = createAgentResult({
      llmError: {type: 'quota_exceeded', message: 'quota exceeded', retryable: true},
    })
    mocks.executeOpenCodeV2.mockResolvedValueOnce(nonOverflowResult)

    // #when the execute phase runs
    const result = await runExecute(
      createBootstrap(1_000),
      createRouting(),
      createCacheRestore(),
      createSessionPrep(),
      createMetrics(),
    )

    // #then existing terminal behavior remains a single execution attempt
    expect(mocks.executeOpenCodeV2).toHaveBeenCalledOnce()
    expect(mocks.updateSession).not.toHaveBeenCalled()
    expect(mocks.searchSessions).not.toHaveBeenCalled()
    expect(result.llmError?.type).toBe('quota_exceeded')
  })

  it('records the suggested action of an LLM error into the run metrics', async () => {
    // #given the attempt fails with a classified error that carries a suggested action
    mocks.executeOpenCodeV2.mockResolvedValueOnce(
      createAgentResult({
        llmError: {
          type: 'model_not_found',
          message: 'Model not found: a/b.',
          retryable: false,
          suggestedAction: 'Fix the model id',
        },
        classificationPath: 'fallback',
      }),
    )
    const metrics = createMetrics()

    // #when the execute phase runs
    await runExecute(createBootstrap(1_000), createRouting(), createCacheRestore(), createSessionPrep(), metrics)

    // #then the metric carries the action alongside the message
    expect(metrics.recordError).toHaveBeenCalledWith(
      'model_not_found',
      'Model not found: a/b.',
      false,
      'fallback',
      'Fix the model id',
    )
  })

  it('leaves a successful first attempt unchanged', async () => {
    // #given the first attempt completes successfully
    const successfulResult = createAgentResult({
      success: true,
      exitCode: 0,
      error: null,
      llmError: null,
      sessionId: 'successful-session',
    })
    mocks.executeOpenCodeV2.mockResolvedValueOnce(successfulResult)

    // #when the execute phase runs
    const result = await runExecute(
      createBootstrap(1_000),
      createRouting(),
      createCacheRestore(),
      createSessionPrep(),
      createMetrics(),
    )

    // #then the recovery path remains untouched
    expect(mocks.executeOpenCodeV2).toHaveBeenCalledOnce()
    expect(mocks.updateSession).not.toHaveBeenCalled()
    expect(mocks.searchSessions).not.toHaveBeenCalled()
    expect(result).toMatchObject({success: true, sessionId: 'successful-session', llmError: null})
    expect(result.overflowRecovery).toBeUndefined()
  })
})

describe('computeDrainDeadlineMs', () => {
  it('reserves 30 seconds for teardown by default', () => {
    // #given the invocation's total timeout and how long execution already took
    // #when the remaining drain budget is computed with the default reserve
    const deadlineMs = computeDrainDeadlineMs(120_000, 10_000)

    // #then the reserve is subtracted alongside the elapsed execution time
    expect(DEFAULT_DRAIN_TEARDOWN_RESERVE_MS).toBe(30_000)
    expect(deadlineMs).toBe(120_000 - 30_000 - 10_000)
  })

  it('never returns a negative budget', () => {
    // #given execution and the reserve already exceed the total timeout
    // #when the remaining drain budget is computed
    const deadlineMs = computeDrainDeadlineMs(1_000, 900)

    // #then the budget floors at zero rather than going negative
    expect(deadlineMs).toBe(0)
  })

  it('sets no deadline when the total timeout is 0, whatever execution or the reserve already spent', () => {
    // #given the `timeout` input is 0, which means no Action-internal deadline
    // #when the remaining drain budget is computed, with and without a reserve override
    const withDefaultReserve = computeDrainDeadlineMs(0, 5_000)
    const withOverriddenReserve = computeDrainDeadlineMs(0, 0, 10_000)

    // #then drain has no deadline, the same convention `createExecutionDeadline().remainingMs()` uses
    expect(withDefaultReserve).toBe(Number.POSITIVE_INFINITY)
    expect(withOverriddenReserve).toBe(Number.POSITIVE_INFINITY)
  })

  it('accepts an overridden teardown reserve', () => {
    // #given a caller-supplied reserve, distinct from the default
    // #when the remaining drain budget is computed
    const deadlineMs = computeDrainDeadlineMs(100_000, 5_000, 10_000)

    // #then the override is used instead of the default 30 seconds
    expect(deadlineMs).toBe(100_000 - 10_000 - 5_000)
  })
})

function createEligibleInputs(overrides: {readonly isFork?: boolean} = {}): {
  bootstrap: BootstrapPhaseResult
  routing: RoutingPhaseResult
} {
  const bootstrap: BootstrapPhaseResult = {
    ...createBootstrap(1_000, {delivery: 'file-convention', responseFilePath: '/fixture/fro-bot-response.md'}),
    trustedHeadSha: 'a'.repeat(40),
  }
  const baseRouting = createRouting()
  const routing: RoutingPhaseResult = {
    ...baseRouting,
    triggerResult: {
      ...baseRouting.triggerResult,
      context: {
        ...baseRouting.triggerResult.context,
        eventType: 'issue_comment',
        eventName: 'issue_comment',
        author: {login: 'maintainer', association: 'COLLABORATOR', isBot: false},
      },
    },
    agentContext: {
      ...baseRouting.agentContext,
      eventName: 'issue_comment',
      issueType: 'pr',
      hydratedContext: {
        type: 'pull_request',
        headBranch: 'feature/brokered-fix',
        isFork: overrides.isFork ?? false,
      } as RoutingPhaseResult['agentContext']['hydratedContext'],
    },
  }
  return {bootstrap, routing}
}

async function runAndGetPromptOptions(
  inputs: ReturnType<typeof createEligibleInputs>,
  plan?: Parameters<typeof runExecute>[5],
) {
  mocks.executeOpenCodeV2.mockResolvedValueOnce(
    createAgentResult({success: true, exitCode: 0, error: null, llmError: null, sessionId: 'session-1'}),
  )
  await runExecute(inputs.bootstrap, inputs.routing, createCacheRestore(), createSessionPrep(), createMetrics(), plan)
  return mocks.executeOpenCodeV2.mock.calls[0]?.[0]
}

async function renderSelector(overrides: Parameters<typeof createBootstrap>[1]): Promise<string> {
  const bootstrap = createBootstrap(1_000, {delivery: 'model-gh', ...overrides})
  const promptOptions = await runAndGetPromptOptions({bootstrap, routing: createRouting()})
  if (promptOptions === undefined) throw new Error('execution was not reached')
  return buildAgentPrompt(promptOptions, createMockLogger()).text
}

describe('runExecute delivery check prompt fields', () => {
  const receiptPath = '/runner/temp/fro-bot-response/55-1/nonce.receipt.json'

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.executeOpenCodeV2.mockReset()
    mocks.resolveOutputMode.mockReturnValue('branch-pr')
    mocks.getInput.mockReturnValue('branch-pr')
    mocks.searchSessions.mockResolvedValue({success: true, data: []})
  })

  it('renders both selector fields for an infer run', async () => {
    // #given a model-gh run declared infer, with the receipt path bootstrap created
    // #when the prompt execute.ts hands the runner is rendered
    const text = await renderSelector({expectDelivery: {kind: 'infer'}, deliveryReceiptPath: receiptPath})

    // #then the agent sees the declaration and the absolute receipt path
    expect(text).toContain('expected_delivery: infer')
    expect(text).toContain(`delivery_receipt: ${receiptPath}`)
  })

  it('renders only the declaration for a comment run', async () => {
    const text = await renderSelector({expectDelivery: {kind: 'comment', number: 12}})

    expect(text).toContain('expected_delivery: comment:12')
    expect(text).not.toContain('delivery_receipt:')
  })

  it('renders neither field for a run with no declaration', async () => {
    const text = await renderSelector({})

    expect(text).not.toContain('expected_delivery:')
    expect(text).not.toContain('delivery_receipt:')
  })
})

describe('runExecute brokered push prompt flag', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.executeOpenCodeV2.mockReset()
    mocks.resolveOutputMode.mockReturnValue('branch-pr')
    mocks.getInput.mockReturnValue('branch-pr')
    mocks.searchSessions.mockResolvedValue({success: true, data: []})
  })

  it('tells the prompt builder brokered push will run for an eligible same-repo PR mention', async () => {
    // #given / #when
    const promptOptions = await runAndGetPromptOptions(createEligibleInputs())

    // #then
    expect(promptOptions?.brokeredPushActive).toBe(true)
  })

  it('does not set the flag for a fork PR', async () => {
    // #given / #when
    const promptOptions = await runAndGetPromptOptions(createEligibleInputs({isFork: true}))

    // #then
    expect(promptOptions?.brokeredPushActive).toBe(false)
  })

  it('does not set the flag when the run is not file-convention delivery', async () => {
    // #given an otherwise-eligible mention under model-gh delivery
    const inputs = createEligibleInputs()
    const bootstrap = {...inputs.bootstrap, delivery: 'model-gh' as const, responseFilePath: null}

    // #when
    const promptOptions = await runAndGetPromptOptions({...inputs, bootstrap})

    // #then
    expect(promptOptions?.brokeredPushActive).toBe(false)
  })

  it('tells the prompt builder a provisioned run holds the credential, and turns the broker flag off', async () => {
    // #given an otherwise-eligible mention whose credential is provisioned (a listed mention event)
    const inputs = createEligibleInputs()
    const bootstrap = {...inputs.bootstrap, credential: 'provision' as const}

    // #when the phase resolves its own plan
    const promptOptions = await runAndGetPromptOptions({...inputs, bootstrap})

    // #then the prompt tells the agent it may use gh and git for work, and promises no brokered push
    expect(promptOptions?.credentialProvisioned).toBe(true)
    expect(promptOptions?.brokeredPushActive).toBe(false)
    expect(promptOptions?.responseDelivery).toBe('file-convention')
  })

  it('does not mark a withheld run as provisioned', async () => {
    // #given / #when
    const promptOptions = await runAndGetPromptOptions(createEligibleInputs())

    // #then
    expect(promptOptions?.credentialProvisioned).toBe(false)
  })

  it('uses the threaded plan instead of recomputing it', async () => {
    // #given an eligible mention but a plan resolved once upstream as ineligible
    const promptOptions = await runAndGetPromptOptions(createEligibleInputs(), {
      eligible: false,
      reason: 'decided upstream',
    })

    // #then the prompt follows the single upstream decision
    expect(promptOptions?.brokeredPushActive).toBe(false)
  })
})
