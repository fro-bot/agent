/**
 * Tests for the transport-neutral run-cancellation orchestrator.
 *
 * Deterministic fakes throughout — no real S3/Discord, no sleeps.
 * BDD `// #given/#when/#then` per repo convention.
 */

import type {CoordinationConfig, RunState} from '@fro-bot/runtime'
import type {ApprovalRegistry, PendingApprovalDTO} from '../approvals/registry.js'
import type {GatewayLogger} from '../discord/client.js'
import type {AbortRegistry} from './abort-registry.js'
import type {CancelActorContext, CancelRunDeps} from './cancel.js'
import type {ChannelQueue} from './queue.js'
import type {RunIndex} from './run-index.js'
import type {RunTask} from './run.js'

import {err, ok} from '@fro-bot/runtime'
import {describe, expect, it, vi} from 'vitest'
import {createQuestionCoordinator} from '../approvals/question-coordinator.js'
import {createQuestionRegistry} from '../approvals/question-registry.js'
import {createRequestGate} from '../approvals/request-gate.js'
import {createAbortRegistry} from './abort-registry.js'
import {cancelRun, createInFlightCancels} from './cancel.js'
import {createChannelQueue} from './queue.js'
import {makeInMemoryReplySink, makeInMemoryRequest} from './test-helpers.js'
import {DROPPED_BY_CANCEL_NOTICE, inArrivalOrder} from './waiting-line.js'

// ---------------------------------------------------------------------------
// Factories
// ---------------------------------------------------------------------------

function makeLogger(): GatewayLogger {
  return {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()}
}

function makeActor(): CancelActorContext {
  return {kind: 'web-operator', githubUserId: 42, login: 'octocat', sessionCorrelationId: 'sess-1'}
}

function makeDiscordActor(): CancelActorContext {
  return {kind: 'discord-user', discordUserId: '111222333444555666'}
}

function makeRunState(overrides: Partial<RunState> = {}): RunState {
  return {
    run_id: 'run-1',
    surface: 'discord',
    thread_id: 'thread-1',
    entity_ref: 'acme/widget',
    phase: 'PENDING',
    started_at: '2026-07-03T00:00:00.000Z',
    last_heartbeat: '2026-07-03T00:00:00.000Z',
    holder_id: 'gateway',
    details: {channelId: 'ch-a'},
    ...overrides,
  }
}

/** In-memory getObject/conditionalPut fake so transitionRun's read-modify-write works end to end. */
function makeCoordinationConfig(initialState: RunState, initialEtag = 'etag-1'): CoordinationConfig {
  let stored = {state: initialState, etag: initialEtag}
  return {
    storeAdapter: {
      upload: vi.fn(async () => ok(undefined)),
      download: vi.fn(async () => ok(undefined)),
      getObject: vi.fn(async () => ok({data: JSON.stringify(stored.state), etag: stored.etag})),
      conditionalPut: vi.fn(async (_key: string, data: string, opts: {readonly ifMatch?: string}) => {
        if (opts.ifMatch !== undefined && opts.ifMatch !== stored.etag) {
          return err(new Error('etag mismatch (412)'))
        }
        const nextEtag = `etag-${Math.random().toString(36).slice(2)}`
        stored = {state: JSON.parse(data) as RunState, etag: nextEtag}
        return ok({etag: nextEtag})
      }),
      list: vi.fn(async () => ok([])),
    },
    storeConfig: {enabled: true, bucket: 'test-bucket', region: 'us-east-1', prefix: 'fro-bot-state'},
    lockTtlSeconds: 900,
    heartbeatIntervalMs: 30_000,
    staleThresholdMs: 60_000,
    pendingStaleThresholdMs: 30 * 60_000,
  }
}

function makeRunIndex(repo = 'acme/widget'): Pick<RunIndex, 'lookup'> {
  return {lookup: vi.fn(async () => ({repo, surface: 'discord' as const}))}
}

function makeQueue(overrides: Partial<ChannelQueue<RunTask>> = {}): ChannelQueue<RunTask> {
  return {
    enqueue: vi.fn().mockReturnValue('queued'),
    pendingCount: vi.fn().mockReturnValue(0),
    takeNext: vi.fn().mockReturnValue(undefined),
    waitingChannels: vi.fn().mockReturnValue([]),
    clear: vi.fn().mockReturnValue([]),
    removeBy: vi.fn().mockReturnValue(undefined),
    isFull: vi.fn(() => false),
    updateLast: vi.fn(() => undefined),
    ...overrides,
  }
}

function makeAbortRegistry(
  overrides: Partial<AbortRegistry> = {},
): Pick<AbortRegistry, 'has' | 'abort' | 'getMetadata'> {
  return {
    has: vi.fn().mockReturnValue(false),
    abort: vi.fn().mockReturnValue(true),
    getMetadata: vi.fn().mockReturnValue(undefined),
    ...overrides,
  }
}

function makeApprovalRegistry(
  overrides: Partial<Pick<ApprovalRegistry, 'describePendingForScope' | 'handleDecision'>> = {},
): Pick<ApprovalRegistry, 'describePendingForScope' | 'handleDecision'> {
  return {
    describePendingForScope: vi.fn().mockReturnValue([]),
    handleDecision: vi.fn().mockResolvedValue('ok'),
    ...overrides,
  }
}

function makeDeps(overrides: Partial<CancelRunDeps> & {readonly runState: RunState}): CancelRunDeps {
  const {runState, ...rest} = overrides
  return {
    coordinationConfig: rest.coordinationConfig ?? makeCoordinationConfig(runState),
    identity: rest.identity ?? 'discord-gateway',
    runIndex: rest.runIndex ?? makeRunIndex(),
    queue: rest.queue ?? makeQueue(),
    abortRegistry: rest.abortRegistry ?? makeAbortRegistry(),
    isRunQuarantined: rest.isRunQuarantined ?? vi.fn().mockReturnValue(false),
    approvalRegistry: rest.approvalRegistry ?? makeApprovalRegistry(),
    inFlightCancels: rest.inFlightCancels ?? createInFlightCancels(),
    postCancelNotice: rest.postCancelNotice ?? vi.fn().mockResolvedValue(undefined),
    runObserver: rest.runObserver,
    now: rest.now ?? (() => new Date('2026-07-03T12:00:00.000Z').getTime()),
  }
}

// ---------------------------------------------------------------------------
// not-found
// ---------------------------------------------------------------------------

describe('cancelRun — not-found', () => {
  it('returns not-found for an unknown runId', async () => {
    // #given — runIndex.lookup misses
    const deps = makeDeps({
      runState: makeRunState(),
      runIndex: {lookup: vi.fn().mockResolvedValue(undefined)},
    })

    // #when
    const result = await cancelRun({runId: 'unknown-run', actor: makeActor(), logger: makeLogger()}, deps)

    // #then
    expect(result).toEqual({outcome: 'not-found'})
  })
})

// ---------------------------------------------------------------------------
// already-terminal
// ---------------------------------------------------------------------------

describe('cancelRun — already-terminal', () => {
  it('short-circuits on a terminal phase without a transition attempt or notice', async () => {
    // #given — the run is already COMPLETED
    const runState = makeRunState({phase: 'COMPLETED'})
    const coordinationConfig = makeCoordinationConfig(runState)
    const postCancelNotice = vi.fn().mockResolvedValue(undefined)
    const deps = makeDeps({runState, coordinationConfig, postCancelNotice})

    // #when
    const result = await cancelRun({runId: 'run-1', actor: makeActor(), logger: makeLogger()}, deps)

    // #then — origin AE1: idempotent, no transition, no notice
    expect(result).toEqual({outcome: 'already-terminal', phase: 'COMPLETED'})
    expect(coordinationConfig.storeAdapter.conditionalPut).not.toHaveBeenCalled()
    expect(postCancelNotice).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// Queued cancel
// ---------------------------------------------------------------------------

describe('cancelRun — queued', () => {
  it('removes from queue, commits CANCELLED with cancelledBy details, notifies observer, sends notice', async () => {
    // #given — a PENDING run with a matching queue entry
    const runState = makeRunState({phase: 'PENDING'})
    const task = {runId: 'run-1'} as unknown as RunTask
    const queue = makeQueue({removeBy: vi.fn().mockReturnValue(task)})
    const observe = vi.fn().mockResolvedValue(undefined)
    const postCancelNotice = vi.fn().mockResolvedValue(undefined)
    const deps = makeDeps({runState, queue, runObserver: {observe}, postCancelNotice})

    // #when
    const result = await cancelRun({runId: 'run-1', actor: makeActor(), logger: makeLogger()}, deps)

    // #then
    expect(result).toEqual({outcome: 'cancelled', wasQueued: true})
    expect(queue.removeBy).toHaveBeenCalledWith('ch-a', expect.any(Function))
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({phase: 'CANCELLED'}))
    const observedState = observe.mock.calls[0]?.[0] as RunState
    expect(observedState.details.cancelledBy).toMatchObject({
      kind: 'web-operator',
      githubUserId: 42,
      login: 'octocat',
      sessionCorrelationId: 'sess-1',
    })
    expect(postCancelNotice).toHaveBeenCalledWith('thread-1', 'run-1', makeActor())
  })

  it('does not touch an active run on the same channel (other queue entries untouched)', async () => {
    // #given — origin AE2: queue.removeBy is scoped by predicate/channel; only the target is affected
    const runState = makeRunState({phase: 'PENDING'})
    const task = {runId: 'run-1'} as unknown as RunTask
    const removeBy = vi.fn().mockReturnValue(task)
    const queue = makeQueue({removeBy})
    const deps = makeDeps({runState, queue})

    // #when
    await cancelRun({runId: 'run-1', actor: makeActor(), logger: makeLogger()}, deps)

    // #then — removeBy called once, scoped to the target channel; the predicate is
    // responsible for matching only run-1 (verified indirectly: only one call made).
    expect(removeBy).toHaveBeenCalledTimes(1)
    expect(removeBy).toHaveBeenCalledWith('ch-a', expect.any(Function))
  })
})

// ---------------------------------------------------------------------------
// Executing cancel
// ---------------------------------------------------------------------------

describe('cancelRun — executing', () => {
  it('settles approvals via handleDecision, aborts AFTER settlement, sends notice', async () => {
    // #given — abort registry has the run; one pending approval
    const runState = makeRunState({phase: 'EXECUTING'})
    const pending: PendingApprovalDTO[] = [{requestID: 'req-1', permission: 'bash'}]
    const callOrder: string[] = []
    const handleDecision = vi.fn().mockImplementation(async () => {
      callOrder.push('handleDecision')
      return 'ok'
    })
    const abort = vi.fn().mockImplementation(() => {
      callOrder.push('abort')
      return true
    })
    const approvalRegistry = makeApprovalRegistry({
      describePendingForScope: vi.fn().mockReturnValue(pending),
      handleDecision,
    })
    const abortRegistry = makeAbortRegistry({has: vi.fn().mockReturnValue(true), abort})
    const postCancelNotice = vi.fn().mockResolvedValue(undefined)
    const deps = makeDeps({runState, approvalRegistry, abortRegistry, postCancelNotice})

    // #when
    const result = await cancelRun({runId: 'run-1', actor: makeActor(), logger: makeLogger()}, deps)

    // #then
    expect(result).toEqual({outcome: 'cancelled', wasQueued: false})
    expect(handleDecision).toHaveBeenCalledWith({
      requestID: 'req-1',
      approvalScopeId: 'thread-1',
      decision: 'reject',
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- vitest asymmetric matcher typing
      actor: expect.objectContaining({kind: 'web-operator', githubUserId: 42}),
    })
    expect(abort).toHaveBeenCalledWith(
      'run-1',
      'operator cancel',
      expect.objectContaining({kind: 'web-operator', githubUserId: 42, login: 'octocat'}),
    )
    // #and — settlement happens BEFORE the abort fires
    expect(callOrder).toEqual(['handleDecision', 'abort'])
    expect(postCancelNotice).toHaveBeenCalledWith('thread-1', 'run-1', makeActor())
  })

  it('asserts no direct registry-state mutation — only handleDecision is called for settlement', async () => {
    // #given
    const runState = makeRunState({phase: 'EXECUTING'})
    const pending: PendingApprovalDTO[] = [{requestID: 'req-1', permission: 'bash'}]
    const handleDecision = vi.fn().mockResolvedValue('ok')
    const approvalRegistry = makeApprovalRegistry({
      describePendingForScope: vi.fn().mockReturnValue(pending),
      handleDecision,
    })
    const abortRegistry = makeAbortRegistry({has: vi.fn().mockReturnValue(true)})
    const deps = makeDeps({runState, approvalRegistry, abortRegistry})

    // #when
    await cancelRun({runId: 'run-1', actor: makeActor(), logger: makeLogger()}, deps)

    // #then — the fake only exposes describePendingForScope + handleDecision; a call to
    // any other mutator would be a TypeScript error at the mock construction site, and
    // handleDecision is the sole settlement call observed.
    expect(handleDecision).toHaveBeenCalledTimes(1)
  })

  it('partial failure: first entry rejection throws, second still settled, cancellation proceeds', async () => {
    // #given — two pending approvals; the first handleDecision call throws
    const runState = makeRunState({phase: 'EXECUTING'})
    const pending: PendingApprovalDTO[] = [
      {requestID: 'req-1', permission: 'bash'},
      {requestID: 'req-2', permission: 'bash'},
    ]
    const handleDecision = vi
      .fn()
      .mockImplementationOnce(async () => {
        throw new Error('postReply failed')
      })
      .mockImplementationOnce(async () => 'ok')
    const approvalRegistry = makeApprovalRegistry({
      describePendingForScope: vi.fn().mockReturnValue(pending),
      handleDecision,
    })
    const abortRegistry = makeAbortRegistry({has: vi.fn().mockReturnValue(true)})
    const deps = makeDeps({runState, approvalRegistry, abortRegistry})
    const logger = makeLogger()

    // #when
    const result = await cancelRun({runId: 'run-1', actor: makeActor(), logger}, deps)

    // #then — both entries attempted despite the first throwing; cancellation still proceeds
    expect(handleDecision).toHaveBeenCalledTimes(2)
    expect(handleDecision).toHaveBeenNthCalledWith(1, expect.objectContaining({requestID: 'req-1'}))
    expect(handleDecision).toHaveBeenNthCalledWith(2, expect.objectContaining({requestID: 'req-2'}))
    expect(result).toEqual({outcome: 'cancelled', wasQueued: false})
    expect(logger.warn).toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// Double-miss rendezvous
// ---------------------------------------------------------------------------

describe('cancelRun — executing with a pending agent question', () => {
  it('reaches run teardown, which rejects the question (never skips it); the cancel result is unchanged', async () => {
    // #given a real abort registry, and a run that does what run.ts does: tear down its
    // question coordinator when its effective signal aborts
    const runState = makeRunState({phase: 'EXECUTING'})
    const logger = makeLogger()
    const registry = createQuestionRegistry({logger, gate: createRequestGate({logger})})
    const effects = {
      replyQuestion: vi.fn().mockResolvedValue({ok: true}),
      rejectQuestion: vi.fn().mockResolvedValue({ok: true}),
    }
    const coordinator = createQuestionCoordinator({
      logger,
      registry,
      effects,
      scopeId: 'thread-1',
      runId: 'run-1',
      computeDeadlineMs: () => 60_000,
    })
    await coordinator.onAsked({
      requestID: 'que_1',
      sessionID: 'ses_1',
      questions: [{question: 'Which?', header: 'H', options: [], multiple: false, custom: true}],
    })
    const abortRegistry = createAbortRegistry()
    const signal = abortRegistry.register('run-1')
    const tornDown = new Promise<void>(resolve => {
      signal.addEventListener('abort', () => {
        coordinator.dispose('run ended').then(resolve, resolve)
      })
    })
    const deps = makeDeps({runState, abortRegistry})

    // #when the operator cancels
    const result = await cancelRun({runId: 'run-1', actor: makeActor(), logger: makeLogger()}, deps)
    await tornDown

    // #then the question was rejected once, never answered with an empty reply, and left the registry
    expect(result).toEqual({outcome: 'cancelled', wasQueued: false})
    expect(effects.rejectQuestion).toHaveBeenCalledExactlyOnceWith('que_1')
    expect(effects.replyQuestion).not.toHaveBeenCalled()
    expect(registry.pending()).toEqual([])
  })
})

describe('cancelRun — quarantined', () => {
  it.each([
    ['no abort entry, record still EXECUTING', false],
    ['abort entry not yet deleted', true],
  ])('refuses without touching anything (%s)', async (_label, hasAbortEntry) => {
    // #given a run in its quarantine hold, whose record has not been terminalized
    const runState = makeRunState({phase: 'EXECUTING'})
    const coordinationConfig = makeCoordinationConfig(runState)
    const abortRegistry = makeAbortRegistry({has: vi.fn().mockReturnValue(hasAbortEntry)})
    const approvalRegistry = makeApprovalRegistry()
    const queue = makeQueue()
    const postCancelNotice = vi.fn().mockResolvedValue(undefined)
    const deps = makeDeps({
      runState,
      coordinationConfig,
      abortRegistry,
      approvalRegistry,
      queue,
      postCancelNotice,
      isRunQuarantined: vi.fn().mockReturnValue(true),
    })

    // #when
    const result = await cancelRun({runId: 'run-1', actor: makeActor(), logger: makeLogger()}, deps)

    // #then it is a distinct outcome and nothing was written, aborted, settled, dequeued or announced
    expect(result).toEqual({outcome: 'quarantined'})
    expect(coordinationConfig.storeAdapter.conditionalPut).not.toHaveBeenCalled()
    expect(abortRegistry.abort).not.toHaveBeenCalled()
    expect(approvalRegistry.handleDecision).not.toHaveBeenCalled()
    expect(queue.removeBy).not.toHaveBeenCalled()
    expect(postCancelNotice).not.toHaveBeenCalled()
  })

  it('refuses when quarantine starts during approval settlement: abort delivers to nothing, rendezvous writes nothing', async () => {
    // #given an executing run with a pending approval; settling it is when the run quarantines (abort entry deleted)
    const runState = makeRunState({phase: 'EXECUTING'})
    const coordinationConfig = makeCoordinationConfig(runState)
    let quarantined = false
    let hasAbortEntry = true
    const approvalRegistry = makeApprovalRegistry({
      describePendingForScope: vi.fn().mockReturnValue([{requestID: 'req-1', permission: 'bash'}]),
      handleDecision: vi.fn().mockImplementation(async () => {
        quarantined = true
        hasAbortEntry = false
        return 'ok'
      }),
    })
    const abortRegistry = makeAbortRegistry({
      has: vi.fn(() => hasAbortEntry),
      abort: vi.fn(() => hasAbortEntry),
    })
    const postCancelNotice = vi.fn().mockResolvedValue(undefined)
    const deps = makeDeps({
      runState,
      coordinationConfig,
      abortRegistry,
      approvalRegistry,
      postCancelNotice,
      isRunQuarantined: vi.fn(() => quarantined),
    })

    // #when
    const result = await cancelRun({runId: 'run-1', actor: makeActor(), logger: makeLogger()}, deps)

    // #then the record is untouched and nothing is announced
    expect(result).toEqual({outcome: 'quarantined'})
    expect(coordinationConfig.storeAdapter.conditionalPut).not.toHaveBeenCalled()
    expect(postCancelNotice).not.toHaveBeenCalled()
  })

  it('still reports an already-terminal record as terminal', async () => {
    // #given a quarantined run whose FAILED record landed
    const runState = makeRunState({phase: 'FAILED'})
    const deps = makeDeps({runState, isRunQuarantined: vi.fn().mockReturnValue(true)})

    // #when
    const result = await cancelRun({runId: 'run-1', actor: makeActor(), logger: makeLogger()}, deps)

    // #then the truthful record wins
    expect(result).toEqual({outcome: 'already-terminal', phase: 'FAILED'})
  })
})

describe('cancelRun — double-miss rendezvous', () => {
  it('commits CANCELLED directly when no queue entry and no abort-registry entry exist', async () => {
    // #given — origin AE7: pre-ACK window, queue miss AND registry miss
    const runState = makeRunState({phase: 'ACKNOWLEDGED'})
    const queue = makeQueue({removeBy: vi.fn().mockReturnValue(undefined)})
    const abortRegistry = makeAbortRegistry({has: vi.fn().mockReturnValue(false)})
    const observe = vi.fn().mockResolvedValue(undefined)
    const deps = makeDeps({runState, queue, abortRegistry, runObserver: {observe}})

    // #when
    const result = await cancelRun({runId: 'run-1', actor: makeActor(), logger: makeLogger()}, deps)

    // #then
    expect(result).toEqual({outcome: 'cancelled', wasQueued: false})
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({phase: 'CANCELLED'}))
  })

  it('412 then re-read terminal → already-terminal', async () => {
    // #given — the coordination config's conditionalPut 412s once, then the re-read shows CANCELLED
    // (i.e. the run's own transition won the race first).
    const runState = makeRunState({phase: 'ACKNOWLEDGED'})
    let getObjectCallCount = 0
    const coordinationConfig: CoordinationConfig = {
      storeAdapter: {
        upload: vi.fn(async () => ok(undefined)),
        download: vi.fn(async () => ok(undefined)),
        getObject: vi.fn(async () => {
          getObjectCallCount += 1
          if (getObjectCallCount === 1) {
            return ok({data: JSON.stringify(runState), etag: 'etag-1'})
          }
          // Second read (after 412) sees the run already CANCELLED by someone else.
          return ok({data: JSON.stringify({...runState, phase: 'CANCELLED'}), etag: 'etag-99'})
        }),
        conditionalPut: vi.fn(async () => err(new Error('412'))),
        list: vi.fn(async () => ok([])),
      },
      storeConfig: {enabled: true, bucket: 'test-bucket', region: 'us-east-1', prefix: 'fro-bot-state'},
      lockTtlSeconds: 900,
      heartbeatIntervalMs: 30_000,
      staleThresholdMs: 60_000,
      pendingStaleThresholdMs: 30 * 60_000,
    }
    const queue = makeQueue({removeBy: vi.fn().mockReturnValue(undefined)})
    const abortRegistry = makeAbortRegistry({has: vi.fn().mockReturnValue(false)})
    const deps = makeDeps({runState, coordinationConfig, queue, abortRegistry})

    // #when
    const result = await cancelRun({runId: 'run-1', actor: makeActor(), logger: makeLogger()}, deps)

    // #then
    expect(result).toEqual({outcome: 'already-terminal', phase: 'CANCELLED'})
  })

  it('412 then re-read still EXECUTING → bounded retry then retry outcome', async () => {
    // #given — every conditionalPut 412s and every re-read shows a non-terminal phase,
    // simulating the run advancing faster than the rendezvous loop can observe stability.
    const runState = makeRunState({phase: 'ACKNOWLEDGED'})
    const coordinationConfig: CoordinationConfig = {
      storeAdapter: {
        upload: vi.fn(async () => ok(undefined)),
        download: vi.fn(async () => ok(undefined)),
        getObject: vi.fn(async () => ok({data: JSON.stringify({...runState, phase: 'EXECUTING'}), etag: 'etag-x'})),
        conditionalPut: vi.fn(async () => err(new Error('412'))),
        list: vi.fn(async () => ok([])),
      },
      storeConfig: {enabled: true, bucket: 'test-bucket', region: 'us-east-1', prefix: 'fro-bot-state'},
      lockTtlSeconds: 900,
      heartbeatIntervalMs: 30_000,
      staleThresholdMs: 60_000,
      pendingStaleThresholdMs: 30 * 60_000,
    }
    const queue = makeQueue({removeBy: vi.fn().mockReturnValue(undefined)})
    const abortRegistry = makeAbortRegistry({has: vi.fn().mockReturnValue(false)})
    const deps = makeDeps({runState, coordinationConfig, queue, abortRegistry})

    // #when
    const result = await cancelRun({runId: 'run-1', actor: makeActor(), logger: makeLogger()}, deps)

    // #then — bounded retry exhausted without a terminal resolution
    expect(result).toEqual({outcome: 'retry'})
  })
})

// ---------------------------------------------------------------------------
// Thread notice failure
// ---------------------------------------------------------------------------

describe('cancelRun — thread notice failure', () => {
  it('cancellation still succeeds when postCancelNotice rejects', async () => {
    // #given — the injected notice callback rejects (belt-and-suspenders .catch in cancel.ts)
    const runState = makeRunState({phase: 'PENDING'})
    const task = {runId: 'run-1'} as unknown as RunTask
    const queue = makeQueue({removeBy: vi.fn().mockReturnValue(task)})
    const postCancelNotice = vi.fn().mockRejectedValue(new Error('discord unreachable'))
    const logger = makeLogger()
    const deps = makeDeps({runState, queue, postCancelNotice})

    // #when
    const result = await cancelRun({runId: 'run-1', actor: makeActor(), logger}, deps)

    // #then — outcome unaffected
    expect(result).toEqual({outcome: 'cancelled', wasQueued: true})
    expect(postCancelNotice).toHaveBeenCalledWith('thread-1', 'run-1', makeActor())
  })

  it('does not delay cancelRun return when postCancelNotice never resolves', async () => {
    // #given — postCancelNotice returns a promise that never resolves
    const runState = makeRunState({phase: 'PENDING'})
    const task = {runId: 'run-1'} as unknown as RunTask
    const queue = makeQueue({removeBy: vi.fn().mockReturnValue(task)})
    const postCancelNotice = vi.fn().mockReturnValue(new Promise(() => {}))
    const logger = makeLogger()
    const deps = makeDeps({runState, queue, postCancelNotice})

    // #when — cancelRun must resolve without waiting on the pending notice
    const result = await cancelRun({runId: 'run-1', actor: makeActor(), logger}, deps)

    // #then
    expect(result).toEqual({outcome: 'cancelled', wasQueued: true})
  })
})

// ---------------------------------------------------------------------------
// F2: executing-path race — abort() returns false (run already left the registry)
// ---------------------------------------------------------------------------

describe('cancelRun — executing race: abort delivers to nothing', () => {
  it('abortRegistry.has→true but abort→false with a COMPLETED run-state → already-terminal, no false cancelled', async () => {
    // #given — the run left the registry between has() and abort() (settled naturally)
    const runState = makeRunState({phase: 'EXECUTING'})
    const abortRegistry = makeAbortRegistry({has: vi.fn().mockReturnValue(true), abort: vi.fn().mockReturnValue(false)})
    const postCancelNotice = vi.fn().mockResolvedValue(undefined)

    // Coordination config whose re-read reflects the run having settled to COMPLETED.
    const coordinationConfig: CoordinationConfig = {
      storeAdapter: {
        upload: vi.fn(async () => ok(undefined)),
        download: vi.fn(async () => ok(undefined)),
        getObject: vi.fn(async () => ok({data: JSON.stringify({...runState, phase: 'COMPLETED'}), etag: 'etag-2'})),
        conditionalPut: vi.fn(async () => err(new Error('should not be called'))),
        list: vi.fn(async () => ok([])),
      },
      storeConfig: {enabled: true, bucket: 'test-bucket', region: 'us-east-1', prefix: 'fro-bot-state'},
      lockTtlSeconds: 900,
      heartbeatIntervalMs: 30_000,
      staleThresholdMs: 60_000,
      pendingStaleThresholdMs: 30 * 60_000,
    }
    const deps = makeDeps({runState, coordinationConfig, abortRegistry, postCancelNotice})

    // #when
    const result = await cancelRun({runId: 'run-1', actor: makeActor(), logger: makeLogger()}, deps)

    // #then — accurate already-terminal outcome, no thread notice, no false 'cancelled'
    expect(result).toEqual({outcome: 'already-terminal', phase: 'COMPLETED'})
    expect(postCancelNotice).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// readRunState failure modes → not-found
// ---------------------------------------------------------------------------

describe('cancelRun — readRunState failure modes', () => {
  it('returns not-found when getObject fails', async () => {
    // #given
    const runState = makeRunState({phase: 'PENDING'})
    const coordinationConfig: CoordinationConfig = {
      storeAdapter: {
        upload: vi.fn(async () => ok(undefined)),
        download: vi.fn(async () => ok(undefined)),
        getObject: vi.fn(async () => err(new Error('S3 unreachable'))),
        conditionalPut: vi.fn(async () => err(new Error('should not be called'))),
        list: vi.fn(async () => ok([])),
      },
      storeConfig: {enabled: true, bucket: 'test-bucket', region: 'us-east-1', prefix: 'fro-bot-state'},
      lockTtlSeconds: 900,
      heartbeatIntervalMs: 30_000,
      staleThresholdMs: 60_000,
      pendingStaleThresholdMs: 30 * 60_000,
    }
    const deps = makeDeps({runState, coordinationConfig})

    // #when
    const result = await cancelRun({runId: 'run-1', actor: makeActor(), logger: makeLogger()}, deps)

    // #then
    expect(result).toEqual({outcome: 'not-found'})
  })

  it('returns not-found when the stored run-state JSON is malformed', async () => {
    // #given
    const runState = makeRunState({phase: 'PENDING'})
    const coordinationConfig: CoordinationConfig = {
      storeAdapter: {
        upload: vi.fn(async () => ok(undefined)),
        download: vi.fn(async () => ok(undefined)),
        getObject: vi.fn(async () => ok({data: 'not valid json {{{', etag: 'etag-1'})),
        conditionalPut: vi.fn(async () => err(new Error('should not be called'))),
        list: vi.fn(async () => ok([])),
      },
      storeConfig: {enabled: true, bucket: 'test-bucket', region: 'us-east-1', prefix: 'fro-bot-state'},
      lockTtlSeconds: 900,
      heartbeatIntervalMs: 30_000,
      staleThresholdMs: 60_000,
      pendingStaleThresholdMs: 30 * 60_000,
    }
    const deps = makeDeps({runState, coordinationConfig})

    // #when
    const result = await cancelRun({runId: 'run-1', actor: makeActor(), logger: makeLogger()}, deps)

    // #then
    expect(result).toEqual({outcome: 'not-found'})
  })
})

// ---------------------------------------------------------------------------
// Discord actor attribution
// ---------------------------------------------------------------------------

describe('cancelRun — Discord actor', () => {
  it('executing: settles approvals as the Discord user, records a Discord cancelledBy, announces the Discord actor', async () => {
    // #given — a registered run with one pending approval
    const runState = makeRunState({phase: 'EXECUTING'})
    const abortRegistry = createAbortRegistry()
    abortRegistry.register('run-1')
    const handleDecision = vi.fn().mockResolvedValue('ok')
    const approvalRegistry = makeApprovalRegistry({
      describePendingForScope: vi.fn().mockReturnValue([{requestID: 'req-1', permission: 'bash'}]),
      handleDecision,
    })
    const postCancelNotice = vi.fn().mockResolvedValue(undefined)
    const deps = makeDeps({runState, abortRegistry, approvalRegistry, postCancelNotice})

    // #when
    const result = await cancelRun({runId: 'run-1', actor: makeDiscordActor(), logger: makeLogger()}, deps)

    // #then — the existing Discord approval actor, with no GitHub identity invented
    expect(result).toEqual({outcome: 'cancelled', wasQueued: false})
    expect(handleDecision).toHaveBeenCalledWith({
      requestID: 'req-1',
      approvalScopeId: 'thread-1',
      decision: 'reject',
      actor: {kind: 'discord-user', userId: '111222333444555666'},
    })
    // #and — the abort metadata (persisted to run-state details by run.ts) is the Discord shape only
    expect(abortRegistry.getMetadata('run-1')).toEqual({
      kind: 'discord-user',
      discordUserId: '111222333444555666',
      cancelledAt: '2026-07-03T12:00:00.000Z',
    })
    expect(postCancelNotice).toHaveBeenCalledExactlyOnceWith('thread-1', 'run-1', makeDiscordActor())
  })

  it('rendezvous: commits CANCELLED with a Discord-only cancelledBy', async () => {
    // #given — pre-registration window: queue miss and registry miss
    const runState = makeRunState({phase: 'ACKNOWLEDGED'})
    const observe = vi.fn().mockResolvedValue(undefined)
    const deps = makeDeps({runState, runObserver: {observe}})

    // #when
    const result = await cancelRun({runId: 'run-1', actor: makeDiscordActor(), logger: makeLogger()}, deps)

    // #then
    expect(result).toEqual({outcome: 'cancelled', wasQueued: false})
    const observed = observe.mock.calls[0]?.[0] as RunState
    expect(observed.details.cancelledBy).toEqual({
      kind: 'discord-user',
      discordUserId: '111222333444555666',
      cancelledAt: '2026-07-03T12:00:00.000Z',
    })
  })
})

// ---------------------------------------------------------------------------
// Idempotent double cancel
// ---------------------------------------------------------------------------

describe('cancelRun — idempotent repeat cancel of an executing run', () => {
  it.each([
    ['Discord then web', makeDiscordActor(), makeActor()],
    ['web then Discord', makeActor(), makeDiscordActor()],
    ['Discord then Discord', makeDiscordActor(), makeDiscordActor()],
  ])('%s: keeps the first actor, reports requested again, posts one notice', async (_label, first, second) => {
    // #given — a real abort registry holding the run
    const runState = makeRunState({phase: 'EXECUTING'})
    const abortRegistry = createAbortRegistry()
    abortRegistry.register('run-1')
    const handleDecision = vi.fn().mockResolvedValue('ok')
    const approvalRegistry = makeApprovalRegistry({
      // Open once; the first settlement settles it, so the repeat has nothing left to reject.
      describePendingForScope: vi
        .fn()
        .mockReturnValueOnce([{requestID: 'req-1', permission: 'bash'}])
        .mockReturnValue([]),
      handleDecision,
    })
    const postCancelNotice = vi.fn().mockResolvedValue(undefined)
    const deps = makeDeps({runState, abortRegistry, approvalRegistry, postCancelNotice})

    // #when — the same run is cancelled twice
    const firstResult = await cancelRun({runId: 'run-1', actor: first, logger: makeLogger()}, deps)
    const secondResult = await cancelRun({runId: 'run-1', actor: second, logger: makeLogger()}, deps)

    // #then — same outcome both times, first actor attributed, notice and settlement once
    expect(firstResult).toEqual({outcome: 'cancelled', wasQueued: false})
    expect(secondResult).toEqual({outcome: 'cancelled', wasQueued: false})
    expect(abortRegistry.getMetadata('run-1')).toMatchObject({kind: first.kind})
    expect(postCancelNotice).toHaveBeenCalledExactlyOnceWith('thread-1', 'run-1', first)
    expect(handleDecision).toHaveBeenCalledTimes(1)
  })

  it('retries a failed approval rejection on a repeat cancel, with the attributed actor and no new attribution or notice', async () => {
    // #given — the first cancel's rejection fails, which reopens the approval (the gate releases a failed claim)
    const runState = makeRunState({phase: 'EXECUTING'})
    const abortRegistry = createAbortRegistry()
    abortRegistry.register('run-1')
    const handleDecision = vi.fn().mockResolvedValueOnce('reply-failed').mockResolvedValue('ok')
    const approvalRegistry = makeApprovalRegistry({
      describePendingForScope: vi
        .fn()
        .mockReturnValueOnce([{requestID: 'req-1', permission: 'bash'}])
        .mockReturnValueOnce([{requestID: 'req-1', permission: 'bash'}])
        .mockReturnValue([]),
      handleDecision,
    })
    const postCancelNotice = vi.fn().mockResolvedValue(undefined)
    const abort = vi.spyOn(abortRegistry, 'abort')
    const deps = makeDeps({runState, abortRegistry, approvalRegistry, postCancelNotice})
    await cancelRun({runId: 'run-1', actor: makeDiscordActor(), logger: makeLogger()}, deps)

    // #when — another user cancels the same, still-registered run
    const repeat = await cancelRun({runId: 'run-1', actor: makeActor(), logger: makeLogger()}, deps)

    // #then — the settle ran again, as the FIRST actor (Discord), and nothing else changed
    expect(repeat).toEqual({outcome: 'cancelled', wasQueued: false})
    expect(handleDecision).toHaveBeenCalledTimes(2)
    expect(handleDecision).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({requestID: 'req-1', actor: {kind: 'discord-user', userId: '111222333444555666'}}),
    )
    expect(abort).toHaveBeenCalledTimes(1)
    expect(abortRegistry.getMetadata('run-1')).toMatchObject({kind: 'discord-user'})
    expect(postCancelNotice).toHaveBeenCalledTimes(1)
  })
})

// ---------------------------------------------------------------------------
// Concurrent cancels share one operation
// ---------------------------------------------------------------------------

/** An approval registry whose single request is claimed by the first settlement, and settles only when released. */
function makeClaimingApprovals() {
  let release: () => void = () => {}
  const released = new Promise<void>(resolve => {
    release = resolve
  })
  let claimed = false
  const events: string[] = []
  const approvalRegistry = makeApprovalRegistry({
    // Mirrors the gate: a claimed request is no longer 'open', so a second caller sees nothing to reject.
    describePendingForScope: vi
      .fn()
      .mockImplementation(() => (claimed ? [] : [{requestID: 'req-1', permission: 'bash'}])),
    handleDecision: vi.fn().mockImplementation(async () => {
      claimed = true
      events.push('settle:start')
      await released
      events.push('settle:end')
      return 'ok'
    }),
  })
  return {approvalRegistry, release, events}
}

describe('cancelRun — concurrent cancels', () => {
  it('one settlement, one abort after it, one notice, and the first actor attributed (Discord first)', async () => {
    // #given — a claimed approval whose rejection is still in flight when the second cancel arrives
    const runState = makeRunState({phase: 'EXECUTING'})
    const realRegistry = createAbortRegistry()
    realRegistry.register('run-1')
    const {approvalRegistry, release, events} = makeClaimingApprovals()
    const abortRegistry = {
      ...realRegistry,
      abort: vi.fn((runId: string, reason?: unknown, metadata?: Parameters<typeof realRegistry.abort>[2]) => {
        events.push('abort')
        return realRegistry.abort(runId, reason, metadata)
      }),
    }
    const postCancelNotice = vi.fn().mockResolvedValue(undefined)
    const deps = makeDeps({runState, abortRegistry, approvalRegistry, postCancelNotice})

    // #when — Discord starts, web arrives while the rejection is outstanding, then the rejection lands
    const discord = cancelRun({runId: 'run-1', actor: makeDiscordActor(), logger: makeLogger()}, deps)
    const web = cancelRun({runId: 'run-1', actor: makeActor(), logger: makeLogger()}, deps)
    await Promise.resolve()
    await Promise.resolve()
    expect(events).not.toContain('abort')
    release()
    const results = await Promise.all([discord, web])

    // #then — abort only after the rejection finished, exactly once, attributed to the first caller
    expect(results).toEqual([
      {outcome: 'cancelled', wasQueued: false},
      {outcome: 'cancelled', wasQueued: false},
    ])
    expect(events).toEqual(['settle:start', 'settle:end', 'abort'])
    expect(approvalRegistry.handleDecision).toHaveBeenCalledTimes(1)
    expect(abortRegistry.abort).toHaveBeenCalledTimes(1)
    expect(realRegistry.getMetadata('run-1')).toMatchObject({kind: 'discord-user'})
    expect(postCancelNotice).toHaveBeenCalledExactlyOnceWith('thread-1', 'run-1', makeDiscordActor())
  })

  it('attributes the first caller when it is the web operator', async () => {
    // #given
    const runState = makeRunState({phase: 'EXECUTING'})
    const abortRegistry = createAbortRegistry()
    abortRegistry.register('run-1')
    const {approvalRegistry, release} = makeClaimingApprovals()
    const postCancelNotice = vi.fn().mockResolvedValue(undefined)
    const deps = makeDeps({runState, abortRegistry, approvalRegistry, postCancelNotice})

    // #when
    const web = cancelRun({runId: 'run-1', actor: makeActor(), logger: makeLogger()}, deps)
    const discord = cancelRun({runId: 'run-1', actor: makeDiscordActor(), logger: makeLogger()}, deps)
    release()
    await Promise.all([web, discord])

    // #then
    expect(abortRegistry.getMetadata('run-1')).toMatchObject({kind: 'web-operator', login: 'octocat'})
    expect(postCancelNotice).toHaveBeenCalledExactlyOnceWith('thread-1', 'run-1', makeActor())
  })

  it('shares the first operation across all paths: the second caller does not even look the run up', async () => {
    // #given — a queued run, so the queued path (not the executing path) is what runs
    const runState = makeRunState({phase: 'PENDING'})
    const task = {runId: 'run-1'} as unknown as RunTask
    const queue = makeQueue({removeBy: vi.fn().mockReturnValueOnce(task).mockReturnValue(undefined)})
    const runIndex = makeRunIndex()
    const postCancelNotice = vi.fn().mockResolvedValue(undefined)
    const deps = makeDeps({runState, queue, runIndex, postCancelNotice})

    // #when
    const first = cancelRun({runId: 'run-1', actor: makeDiscordActor(), logger: makeLogger()}, deps)
    const second = cancelRun({runId: 'run-1', actor: makeActor(), logger: makeLogger()}, deps)
    const results = await Promise.all([first, second])

    // #then
    expect(results).toEqual([
      {outcome: 'cancelled', wasQueued: true},
      {outcome: 'cancelled', wasQueued: true},
    ])
    expect(runIndex.lookup).toHaveBeenCalledTimes(1)
    expect(postCancelNotice).toHaveBeenCalledTimes(1)
  })

  it('does not share across different runs', async () => {
    // #given
    const runState = makeRunState({phase: 'EXECUTING'})
    const abortRegistry = createAbortRegistry()
    abortRegistry.register('run-1')
    abortRegistry.register('run-2')
    const runIndex = makeRunIndex()
    const deps = makeDeps({runState, abortRegistry, runIndex})

    // #when
    await Promise.all([
      cancelRun({runId: 'run-1', actor: makeDiscordActor(), logger: makeLogger()}, deps),
      cancelRun({runId: 'run-2', actor: makeDiscordActor(), logger: makeLogger()}, deps),
    ])

    // #then
    expect(runIndex.lookup).toHaveBeenCalledTimes(2)
  })

  it('clears the reservation when the operation throws, so a later cancel runs normally', async () => {
    // #given — the first cancel's run lookup throws
    const runState = makeRunState({phase: 'EXECUTING'})
    const abortRegistry = createAbortRegistry()
    abortRegistry.register('run-1')
    const lookup = vi
      .fn()
      .mockRejectedValueOnce(new Error('index blew up'))
      .mockResolvedValue({repo: 'acme/widget', surface: 'discord' as const})
    const deps = makeDeps({runState, abortRegistry, runIndex: {lookup}})

    // #when
    await expect(cancelRun({runId: 'run-1', actor: makeDiscordActor(), logger: makeLogger()}, deps)).rejects.toThrow(
      'index blew up',
    )
    const retry = await cancelRun({runId: 'run-1', actor: makeDiscordActor(), logger: makeLogger()}, deps)

    // #then — not stuck behind a dead promise
    expect(retry).toEqual({outcome: 'cancelled', wasQueued: false})
  })

  it('clears the reservation once the operation settles, so a repeat is evaluated afresh', async () => {
    // #given
    const runState = makeRunState({phase: 'EXECUTING'})
    const abortRegistry = createAbortRegistry()
    abortRegistry.register('run-1')
    const runIndex = makeRunIndex()
    const deps = makeDeps({runState, abortRegistry, runIndex})

    // #when — sequential, not concurrent
    await cancelRun({runId: 'run-1', actor: makeDiscordActor(), logger: makeLogger()}, deps)
    await cancelRun({runId: 'run-1', actor: makeActor(), logger: makeLogger()}, deps)

    // #then — the second call ran its own lookup
    expect(runIndex.lookup).toHaveBeenCalledTimes(2)
  })
})

// ---------------------------------------------------------------------------
// Queued work survives cancelling the current run
// ---------------------------------------------------------------------------

describe('cancelRun — executing run with queued work behind it', () => {
  it('leaves the queued task in place for the normal hand-off', async () => {
    // #given — run-1 executes in ch-a while run-2 waits in the real per-channel queue
    const runState = makeRunState({phase: 'EXECUTING'})
    const queue = createChannelQueue<RunTask>()
    const queuedTask = {runId: 'run-2'} as unknown as RunTask
    queue.enqueue('ch-a', queuedTask)
    const abortRegistry = createAbortRegistry()
    abortRegistry.register('run-1')
    const deps = makeDeps({runState, queue, abortRegistry})

    // #when — a Discord user cancels the executing run
    const result = await cancelRun({runId: 'run-1', actor: makeDiscordActor(), logger: makeLogger()}, deps)

    // #then — the executing run is cancelled and the queued sibling is untouched and still next in line
    expect(result).toEqual({outcome: 'cancelled', wasQueued: false})
    expect(abortRegistry.isAborted('run-1')).toBe(true)
    expect(queue.pendingCount('ch-a')).toBe(1)
    expect(queue.takeNext('ch-a')).toBe(queuedTask)
  })
})

describe('cancelRun — a message for the cancelled thread that is still being admitted', () => {
  it('does not wait for it: it is marked, and the thread is told once', async () => {
    // #given run-1 executing in thread-1, one message waiting there, and another still on its way
    const queue = createChannelQueue<RunTask>()
    const replySink = makeInMemoryReplySink()
    queue.enqueue('ch-a', {
      runId: 'run-early',
      threadId: 'thread-1',
      adoptionEtag: 'etag',
      request: {...makeInMemoryRequest({channelId: 'ch-a', replySink}), runId: 'run-early'},
    } as unknown as RunTask)
    const admitted = Promise.withResolvers<undefined>()
    const marks: unknown[] = []
    const underWay = inArrivalOrder(queue, 'ch-a', async droppedBy => {
      await admitted.promise
      marks.push(droppedBy('thread-1')?.(), droppedBy('thread-2'))
    })
    const abortRegistry = createAbortRegistry()
    abortRegistry.register('run-1')
    const deps = makeDeps({runState: makeRunState({phase: 'EXECUTING', thread_id: 'thread-1'}), queue, abortRegistry})

    // #when
    await cancelRun({runId: 'run-1', actor: makeDiscordActor(), logger: makeLogger()}, deps)

    // #then
    expect(queue.pendingCount('ch-a')).toBe(0)
    expect(replySink._sends.map(send => send.content)).toEqual([DROPPED_BY_CANCEL_NOTICE])
    // The one under way finds the mark, and has nothing more to tell; a later one finds none.
    const later = inArrivalOrder(queue, 'ch-a', async droppedBy => marks.push(droppedBy('thread-1')))
    admitted.resolve(undefined)
    await Promise.all([underWay, later])
    expect(marks).toEqual([null, undefined, undefined])
  })
})
