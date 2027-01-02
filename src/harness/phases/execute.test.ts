import type {OpenCodeV2ServerHandle} from '@fro-bot/runtime'
import type {executeOpenCodeV2} from '../../features/agent/execution-v2.js'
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
  executeOpenCodeV2: vi.fn<typeof executeOpenCodeV2>(),
  resolveOutputMode: vi.fn(),
  saveState: vi.fn(),
  getInput: vi.fn(),
  setOutput: vi.fn(),
  warning: vi.fn(),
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

vi.mock('../../features/agent/index.js', () => ({
  resolveOutputMode: mocks.resolveOutputMode,
}))

vi.mock('../../features/agent/execution-v2.js', () => ({
  executeOpenCodeV2: mocks.executeOpenCodeV2,
}))

vi.mock('../../shared/logger.js', () => ({createLogger: vi.fn(() => mocks.logger)}))

function createAgentResult(overrides: Partial<AgentResult> = {}): AgentResult {
  return {
    success: true,
    exitCode: 0,
    duration: 1,
    sessionId: 'session-1',
    error: null,
    tokenUsage: null,
    model: null,
    cost: null,
    prsCreated: [],
    commitsCreated: [],
    commentsPosted: 0,
    llmError: null,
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
    continueSessionId: 'continued-session',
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

describe('runExecute', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.executeOpenCodeV2.mockReset()
    mocks.resolveOutputMode.mockReturnValue('branch-pr')
    mocks.getInput.mockReturnValue('branch-pr')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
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

  describe('the hook that runs just before the agent starts', () => {
    it('gets the output-mode state once, before the execution', async () => {
      // #given
      mocks.getInput.mockReturnValue('')
      mocks.resolveOutputMode.mockReturnValue('working-dir')
      const order: string[] = []
      mocks.executeOpenCodeV2.mockImplementationOnce(async () => {
        order.push('agent')
        return createAgentResult()
      })
      const beforeAgent = vi.fn(async () => {
        order.push('hook')
      })

      // #when
      await runWithHook(beforeAgent)

      // #then
      expect(order).toEqual(['hook', 'agent'])
      expect(beforeAgent).toHaveBeenCalledExactlyOnceWith({requested: 'omitted', resolved: 'working-dir'})
    })

    it('is not called when no agent runs', async () => {
      vi.stubEnv('SKIP_AGENT_EXECUTION', 'true')
      const beforeAgent = vi.fn(async () => {})

      await runWithHook(beforeAgent)

      expect(beforeAgent).not.toHaveBeenCalled()
    })
  })

  it('runs the agent once, on the server and ledger of this invocation, whatever it fails with', async () => {
    // #given a failed attempt
    mocks.executeOpenCodeV2.mockResolvedValueOnce(
      createAgentResult({
        success: false,
        exitCode: 1,
        error: 'quota exceeded',
        llmError: {type: 'quota_exceeded', message: 'quota exceeded', retryable: true},
      }),
    )
    const cacheRestore = createCacheRestore()
    const span = {addEvent: vi.fn()} as unknown as LifecycleSpan

    // #when
    const result = await runExecute(
      createBootstrap(1_000),
      createRouting(),
      cacheRestore,
      createSessionPrep(),
      createMetrics(),
      undefined,
      span,
    )

    // #then
    expect(mocks.executeOpenCodeV2).toHaveBeenCalledOnce()
    expect(mocks.executeOpenCodeV2.mock.calls[0]?.[3]).toBe(cacheRestore.serverHandle)
    expect(mocks.executeOpenCodeV2.mock.calls[0]?.[4]).toBe(result.ownershipLedger)
    expect(mocks.executeOpenCodeV2.mock.calls[0]?.[6]).toBe(span)
    expect(result).toMatchObject({success: false, sessionId: 'session-1', llmError: {type: 'quota_exceeded'}})
  })

  it('keeps an uncertain prompt send on the result', async () => {
    // #given
    mocks.executeOpenCodeV2.mockResolvedValueOnce({...createAgentResult(), sendUncertain: true})

    // #when
    const result = await runExecute(
      createBootstrap(1_000),
      createRouting(),
      createCacheRestore(),
      createSessionPrep(),
      createMetrics(),
    )

    // #then
    expect(result.sendUncertain).toBe(true)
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
