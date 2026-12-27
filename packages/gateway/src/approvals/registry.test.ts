/**
 * Tests for the program-scoped approval registry bridge.
 *
 * Convention: `vi.fn()` for all injected side-effects. No real Discord.js or
 * SDK imports here — pure unit tests. BDD `// #given/#when/#then` per repo convention.
 *
 * ### Core scenarios
 *
 * 1. register / has / pending — basic lifecycle
 * 2. handleDecision — unknown id (not-found)
 * 3. handleDecision — scope mismatch
 * 4. handleDecision — happy path (open→claimed→confirmed)
 * 5. handleDecision — claimed blocks second decision while in-flight (single-winner)
 * 6. handleDecision — reply-failed resets to open, retry works
 * 7. applySettlement — replied path (renderFn called; no second postReply)
 * 8. applySettlement — deadline/cascade path on open entry
 * 9. disposeRun — only settles entries for the matching sessionID
 */

import type {Mock} from 'vitest'
import type {GatewayLogger} from '../discord/client.js'
import type {PermissionRequest} from './coordinator.js'
import type {
  ApprovalActor,
  ApprovalSideEffects,
  DecisionOutcome,
  PendingApprovalDTO,
  RegisterParams,
  RenderFn,
} from './registry.js'

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

import {AUTO_ANSWER_ECHO_WAIT_MS} from './coordinator.js'
import {createApprovalRegistry} from './registry.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeLogger(): GatewayLogger {
  return {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()}
}

function makeRequest(overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    requestID: 'per_1',
    sessionID: 'ses_1',
    permission: 'external_directory',
    patterns: ['/tmp/x/*'],
    title: 'Access outside workspace',
    ...overrides,
  }
}

function makeEffects(overrides: Partial<ApprovalSideEffects> = {}): ApprovalSideEffects {
  return {
    postReply: vi.fn().mockResolvedValue({ok: true}),
    ...overrides,
  }
}

function makeRenderFn(): RenderFn {
  return vi.fn().mockResolvedValue(undefined)
}

function makeActor(overrides: Partial<ApprovalActor> = {}): ApprovalActor {
  return {kind: 'discord-user', userId: 'user_A', ...overrides} as ApprovalActor
}

function makeParams(overrides: Partial<RegisterParams> = {}): RegisterParams {
  const request = overrides.request ?? makeRequest()
  return {
    requestID: request.requestID,
    sessionID: request.sessionID,
    approvalScopeId: 'chan_1',
    directory: '/workspace/proj',
    request,
    effects: makeEffects(),
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Scenario 1: register / has / pending — basic lifecycle
// ---------------------------------------------------------------------------

describe('register / has / pending', () => {
  it('registers an entry and reports it via has() and pending()', () => {
    // #given a fresh registry
    const registry = createApprovalRegistry({logger: makeLogger()})
    const params = makeParams()

    // #when registered
    registry.register(params)

    // #then has() and pending() reflect the new entry
    expect(registry.has('per_1')).toBe(true)
    expect(registry.pending()).toContain('per_1')
  })

  it('has() returns false for unknown id', () => {
    const registry = createApprovalRegistry({logger: makeLogger()})
    expect(registry.has('unknown')).toBe(false)
  })

  it('pending() returns empty array when nothing registered', () => {
    const registry = createApprovalRegistry({logger: makeLogger()})
    expect(registry.pending()).toEqual([])
  })

  it('re-registering an existing id overwrites (re-ask scenario)', () => {
    // #given an entry is already registered
    const logger = makeLogger()
    const registry = createApprovalRegistry({logger})
    registry.register(makeParams())

    // #when re-registered with updated effects
    const newEffects = makeEffects()
    registry.register(makeParams({effects: newEffects}))

    // #then still one entry; warn was called; new effects are active
    expect(registry.pending()).toHaveLength(1)
    expect(logger.warn).toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// Scenario 2: handleDecision — unknown id
// ---------------------------------------------------------------------------

describe('handleDecision — unknown id', () => {
  it("returns 'not-found' and does NOT call postReply", async () => {
    // #given an empty registry
    const registry = createApprovalRegistry({logger: makeLogger()})
    const effects = makeEffects()
    registry.register(makeParams({effects}))

    // #when a decision arrives for an unknown requestID
    const outcome = await registry.handleDecision({
      requestID: 'per_UNKNOWN',
      approvalScopeId: 'chan_1',
      decision: 'once',
      actor: makeActor(),
    })

    // #then not-found; no side effects
    expect(outcome).toBe<DecisionOutcome>('not-found')
    expect(effects.postReply).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// Scenario 3: handleDecision — scope mismatch
// ---------------------------------------------------------------------------

describe('handleDecision — scope mismatch', () => {
  it("returns 'channel-mismatch' and does NOT call postReply", async () => {
    // #given a registry entry bound to chan_1
    const registry = createApprovalRegistry({logger: makeLogger()})
    const effects = makeEffects()
    registry.register(makeParams({approvalScopeId: 'chan_1', effects}))

    // #when a decision arrives from a different scope
    const outcome = await registry.handleDecision({
      requestID: 'per_1',
      approvalScopeId: 'chan_WRONG',
      decision: 'once',
      actor: makeActor(),
    })

    // #then channel-mismatch; no reply sent
    expect(outcome).toBe<DecisionOutcome>('channel-mismatch')
    expect(effects.postReply).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// Scenario 4: handleDecision — happy path (open→claimed→confirmed)
// ---------------------------------------------------------------------------

describe('handleDecision — happy path', () => {
  it("returns 'ok', calls postReply once, state transitions to confirmed", async () => {
    // #given a registered entry
    const registry = createApprovalRegistry({logger: makeLogger()})
    const effects = makeEffects()
    registry.register(makeParams({approvalScopeId: 'chan_1', directory: '/workspace/proj', effects}))

    // #when a decision arrives with a valid scope
    const outcome = await registry.handleDecision({
      requestID: 'per_1',
      approvalScopeId: 'chan_1',
      decision: 'once',
      actor: {kind: 'discord-user', userId: 'user_A'},
    })

    // #then ok; postReply called once with correct args; entry still exists (not yet settled)
    expect(outcome).toBe<DecisionOutcome>('ok')
    expect(effects.postReply).toHaveBeenCalledExactlyOnceWith('per_1', '/workspace/proj', 'once')
    expect(registry.has('per_1')).toBe(true)
  })

  it('confirmed entry does not call postReply on applySettlement(replied)', async () => {
    // #given a confirmed entry (decision submitted → postReply succeeded)
    const registry = createApprovalRegistry({logger: makeLogger()})
    const effects = makeEffects()
    const renderFn = makeRenderFn()
    registry.register(makeParams({effects}))
    registry.attachMessage('per_1', renderFn)
    await registry.handleDecision({
      requestID: 'per_1',
      approvalScopeId: 'chan_1',
      decision: 'once',
      actor: makeActor(),
    })

    // #when settled with reason 'replied'
    await registry.applySettlement({requestID: 'per_1', decision: 'once', reason: 'replied'})

    // #then postReply still called only once (no second attempt)
    expect(effects.postReply).toHaveBeenCalledOnce()
    // renderFn was called (message was attached)
    expect(renderFn).toHaveBeenCalledOnce()
    expect(registry.has('per_1')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Scenario 5: handleDecision — claimed blocks second decision (single-winner)
// ---------------------------------------------------------------------------

describe('handleDecision — already-claimed (single-winner)', () => {
  it("returns 'already-claimed' on second decision; postReply called only ONCE total", async () => {
    // #given first decision already submitted
    const registry = createApprovalRegistry({logger: makeLogger()})
    const effects = makeEffects()
    registry.register(makeParams({effects}))
    await registry.handleDecision({
      requestID: 'per_1',
      approvalScopeId: 'chan_1',
      decision: 'once',
      actor: {kind: 'discord-user', userId: 'user_A'},
    })

    // #when a second decision arrives
    const outcome = await registry.handleDecision({
      requestID: 'per_1',
      approvalScopeId: 'chan_1',
      decision: 'always',
      actor: {kind: 'discord-user', userId: 'user_B'},
    })

    // #then already-claimed; no second postReply
    expect(outcome).toBe<DecisionOutcome>('already-claimed')
    expect(effects.postReply).toHaveBeenCalledOnce()
  })

  it("'claimed' state (postReply in-flight) blocks concurrent second decision", async () => {
    // #given postReply is slow (controllable via deferred promise)
    const registry = createApprovalRegistry({logger: makeLogger()})
    let resolveReply!: (v: {ok: boolean}) => void
    const replyPromise = new Promise<{ok: boolean}>(res => {
      resolveReply = res
    })
    const effects = makeEffects({postReply: vi.fn().mockReturnValue(replyPromise)})
    registry.register(makeParams({effects}))

    // Start first decision (in-flight, not yet resolved)
    const firstClickPromise = registry.handleDecision({
      requestID: 'per_1',
      approvalScopeId: 'chan_1',
      decision: 'once',
      actor: {kind: 'discord-user', userId: 'user_A'},
    })

    // Second decision while first is in-flight
    const secondOutcome = await registry.handleDecision({
      requestID: 'per_1',
      approvalScopeId: 'chan_1',
      decision: 'once',
      actor: {kind: 'discord-user', userId: 'user_B'},
    })

    // #then second decision is blocked immediately (claimed)
    expect(secondOutcome).toBe<DecisionOutcome>('already-claimed')

    // Resolve the in-flight reply
    resolveReply({ok: true})
    const firstOutcome = await firstClickPromise
    expect(firstOutcome).toBe<DecisionOutcome>('ok')
    expect(effects.postReply).toHaveBeenCalledOnce()
  })
})

// ---------------------------------------------------------------------------
// Scenario 6: handleDecision — reply-failed resets to open, retry works
// ---------------------------------------------------------------------------

describe('handleDecision — reply-failed', () => {
  it("returns 'reply-failed' and resets to open so a subsequent decision can retry", async () => {
    // #given postReply fails on first call, succeeds on retry
    const registry = createApprovalRegistry({logger: makeLogger()})
    const postReply = vi.fn().mockResolvedValueOnce({ok: false, error: 'timeout'}).mockResolvedValueOnce({ok: true})
    const effects = makeEffects({postReply})
    registry.register(makeParams({effects}))

    // #when first decision fails
    const first = await registry.handleDecision({
      requestID: 'per_1',
      approvalScopeId: 'chan_1',
      decision: 'once',
      actor: makeActor(),
    })

    // #then reply-failed; state reset to open
    expect(first).toBe<DecisionOutcome>('reply-failed')

    // #when retry decision
    const retry = await registry.handleDecision({
      requestID: 'per_1',
      approvalScopeId: 'chan_1',
      decision: 'once',
      actor: makeActor(),
    })

    // #then retry succeeds; postReply called twice total
    expect(retry).toBe<DecisionOutcome>('ok')
    expect(postReply).toHaveBeenCalledTimes(2)
  })
})

// ---------------------------------------------------------------------------
// Scenario 7: applySettlement — 'replied' path (renderFn called; no second postReply)
// ---------------------------------------------------------------------------

describe("applySettlement — reason 'replied'", () => {
  it('calls renderFn with stashed actor; does NOT call postReply again; unregisters', async () => {
    // #given a confirmed entry (decision submitted → postReply succeeded)
    const registry = createApprovalRegistry({logger: makeLogger()})
    const effects = makeEffects()
    const request = makeRequest()
    const renderFn = makeRenderFn()
    registry.register(makeParams({request, effects}))
    registry.attachMessage('per_1', renderFn)
    const actor: ApprovalActor = {kind: 'discord-user', userId: 'user_A'}
    await registry.handleDecision({
      requestID: 'per_1',
      approvalScopeId: 'chan_1',
      decision: 'once',
      actor,
    })

    // #when the coordinator fires settlement with reason 'replied'
    await registry.applySettlement({requestID: 'per_1', decision: 'once', reason: 'replied'})

    // #then postReply NOT called again; renderFn called with correct args
    expect(effects.postReply).toHaveBeenCalledOnce()
    expect(renderFn).toHaveBeenCalledExactlyOnceWith(request, 'once', actor, 'replied')
    expect(registry.has('per_1')).toBe(false)
  })

  it('skips renderFn if no message was attached (embed post failed)', async () => {
    // #given entry where embed post failed (no attachMessage called)
    const registry = createApprovalRegistry({logger: makeLogger()})
    const effects = makeEffects()
    registry.register(makeParams({effects}))
    registry.markMessagePostFailed('per_1')
    await registry.handleDecision({requestID: 'per_1', approvalScopeId: 'chan_1', decision: 'once', actor: makeActor()})

    // #when settled
    await registry.applySettlement({requestID: 'per_1', decision: 'once', reason: 'replied'})

    // #then no renderFn called; entry still unregistered
    expect(registry.has('per_1')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Scenario 8: applySettlement — deadline/cascade on open entry
// ---------------------------------------------------------------------------

describe("applySettlement — reason 'deadline' (unclaimed)", () => {
  it('calls postReply(reject), renderFn(null actor, deadline), then unregisters', async () => {
    // #given an open entry with a message attached
    const registry = createApprovalRegistry({logger: makeLogger()})
    const effects = makeEffects()
    const request = makeRequest()
    const renderFn = makeRenderFn()
    registry.register(makeParams({request, effects}))
    registry.attachMessage('per_1', renderFn)

    // #when deadline fires
    await registry.applySettlement({requestID: 'per_1', decision: 'reject', reason: 'deadline'})

    // #then postReply called with reject; renderFn with actor=null
    expect(effects.postReply).toHaveBeenCalledExactlyOnceWith('per_1', '/workspace/proj', 'reject')
    expect(renderFn).toHaveBeenCalledExactlyOnceWith(request, 'reject', null, 'deadline')
    expect(registry.has('per_1')).toBe(false)
  })

  it('cascade: postReply failing does not prevent renderFn or unregister', async () => {
    // #given an unclaimed entry and a failing postReply
    const registry = createApprovalRegistry({logger: makeLogger()})
    const postReply = vi.fn().mockResolvedValue({ok: false, error: 'server gone'})
    const renderFn = makeRenderFn()
    const effects = makeEffects({postReply})
    registry.register(makeParams({effects}))
    registry.attachMessage('per_1', renderFn)

    // #when cascade settlement arrives
    await expect(
      registry.applySettlement({requestID: 'per_1', decision: 'reject', reason: 'cascade'}),
    ).resolves.not.toThrow()

    // #then renderFn was still called and entry unregistered
    expect(renderFn).toHaveBeenCalledOnce()
    expect(registry.has('per_1')).toBe(false)
  })

  it('idempotent — second call after unregister is a no-op', async () => {
    // #given entry settled once
    const registry = createApprovalRegistry({logger: makeLogger()})
    const effects = makeEffects()
    const renderFn = makeRenderFn()
    registry.register(makeParams({effects}))
    registry.attachMessage('per_1', renderFn)
    await registry.applySettlement({requestID: 'per_1', decision: 'reject', reason: 'deadline'})

    // #when called again
    await expect(
      registry.applySettlement({requestID: 'per_1', decision: 'reject', reason: 'deadline'}),
    ).resolves.not.toThrow()

    // #then no additional side effects
    expect(effects.postReply).toHaveBeenCalledOnce()
    expect(renderFn).toHaveBeenCalledOnce()
  })

  it('renderFn throwing still unregisters and does not propagate', async () => {
    // #given renderFn throws
    const registry = createApprovalRegistry({logger: makeLogger()})
    const effects = makeEffects()
    const renderFn = vi.fn().mockRejectedValue(new Error('Discord edit failed')) as RenderFn
    registry.register(makeParams({effects}))
    registry.attachMessage('per_1', renderFn)

    // #when settlement fires
    await expect(
      registry.applySettlement({requestID: 'per_1', decision: 'reject', reason: 'deadline'}),
    ).resolves.not.toThrow()

    // #then entry was still removed
    expect(registry.has('per_1')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Scenario 9: disposeRun — only settles entries for the matching sessionID
// ---------------------------------------------------------------------------

describe('disposeRun', () => {
  it('only fail-closes entries with the matching sessionID, leaves others open', async () => {
    // #given two entries in different sessions
    const registry = createApprovalRegistry({logger: makeLogger()})
    const effects1 = makeEffects()
    const effects2 = makeEffects()
    const renderFn1 = makeRenderFn()
    const renderFn2 = makeRenderFn()
    registry.register(
      makeParams({
        requestID: 'per_1',
        sessionID: 'ses_1',
        request: makeRequest({requestID: 'per_1', sessionID: 'ses_1'}),
        effects: effects1,
      }),
    )
    registry.attachMessage('per_1', renderFn1)
    registry.register(
      makeParams({
        requestID: 'per_2',
        sessionID: 'ses_2',
        request: makeRequest({requestID: 'per_2', sessionID: 'ses_2'}),
        effects: effects2,
      }),
    )
    registry.attachMessage('per_2', renderFn2)

    // #when disposeRun for ses_1 only
    await registry.disposeRun('ses_1', 'run ended')

    // #then ses_1 entry settled with rejected/disposed; ses_2 untouched
    expect(registry.has('per_1')).toBe(false)
    expect(renderFn1).toHaveBeenCalledOnce()
    expect(registry.has('per_2')).toBe(true)
    expect(renderFn2).not.toHaveBeenCalled()
  })

  it('no-ops if no entries match the sessionID', async () => {
    // #given an entry for ses_1
    const registry = createApprovalRegistry({logger: makeLogger()})
    registry.register(makeParams())

    // #when disposeRun for a different session
    await expect(registry.disposeRun('ses_UNKNOWN', 'run ended')).resolves.not.toThrow()

    // #then ses_1 entry untouched
    expect(registry.has('per_1')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// disposeAll (shutdown path)
// ---------------------------------------------------------------------------

describe('disposeAll', () => {
  it('rejects all open entries, renders settled, empties pending()', async () => {
    // #given two open entries
    const registry = createApprovalRegistry({logger: makeLogger()})
    const effects1 = makeEffects()
    const effects2 = makeEffects()
    const renderFn1 = makeRenderFn()
    const renderFn2 = makeRenderFn()
    registry.register(
      makeParams({
        requestID: 'per_1',
        sessionID: 'ses_1',
        request: makeRequest({requestID: 'per_1', sessionID: 'ses_1'}),
        effects: effects1,
      }),
    )
    registry.attachMessage('per_1', renderFn1)
    registry.register(
      makeParams({
        requestID: 'per_2',
        sessionID: 'ses_2',
        request: makeRequest({requestID: 'per_2', sessionID: 'ses_2'}),
        effects: effects2,
      }),
    )
    registry.attachMessage('per_2', renderFn2)

    // #when disposeAll is called
    await registry.disposeAll('shutdown')

    // #then both entries settled with reject/disposed; pending empty
    expect(renderFn1).toHaveBeenCalledOnce()
    expect(renderFn2).toHaveBeenCalledOnce()
    expect(registry.pending()).toHaveLength(0)
  })

  it('does not throw even if all effects fail', async () => {
    // #given entries whose effects all throw
    const registry = createApprovalRegistry({logger: makeLogger()})
    const renderFn = vi.fn().mockRejectedValue(new Error('boom')) as RenderFn
    const effects = makeEffects({
      postReply: vi.fn().mockRejectedValue(new Error('boom')),
    })
    registry.register(makeParams({effects}))
    registry.attachMessage('per_1', renderFn)

    // #when disposeAll
    await expect(registry.disposeAll('shutdown')).resolves.not.toThrow()

    // #then pending is empty
    expect(registry.pending()).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// attachMessage / markMessagePostFailed
// ---------------------------------------------------------------------------

describe('attachMessage', () => {
  it('warns if requestID is not found (already settled)', () => {
    // #given settled entry
    const logger = makeLogger()
    const registry = createApprovalRegistry({logger})
    // no register — unknown id

    // #when attachMessage called
    registry.attachMessage('per_GONE', makeRenderFn())

    // #then warns; no throw
    expect(logger.warn).toHaveBeenCalled()
  })
})

describe('markMessagePostFailed', () => {
  it('warns if requestID is not found; does not throw', () => {
    const logger = makeLogger()
    const registry = createApprovalRegistry({logger})
    registry.markMessagePostFailed('per_GONE')
    expect(logger.warn).toHaveBeenCalled()
  })

  it('entry without renderFn skips render on settlement', async () => {
    // #given entry with no message attached (markMessagePostFailed was called)
    const registry = createApprovalRegistry({logger: makeLogger()})
    const effects = makeEffects()
    registry.register(makeParams({effects}))
    registry.markMessagePostFailed('per_1')

    // #when deadline fires
    await registry.applySettlement({requestID: 'per_1', decision: 'reject', reason: 'deadline'})

    // #then postReply called (best-effort), entry removed, no render crash
    expect(effects.postReply).toHaveBeenCalledOnce()
    expect(registry.has('per_1')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// FIX 1: cascadeReject skips claimed siblings
// ---------------------------------------------------------------------------

describe('FIX 1 — cascadeReject skips claimed siblings', () => {
  it('cascade from A reject does NOT send reject POST to B when B is claimed (decision in-flight)', async () => {
    // #given two entries in the same session
    const registry = createApprovalRegistry({logger: makeLogger()})

    // Entry A: open
    const effectsA = makeEffects()
    const renderFnA = makeRenderFn()
    registry.register(
      makeParams({
        requestID: 'per_A',
        sessionID: 'ses_1',
        request: makeRequest({requestID: 'per_A', sessionID: 'ses_1'}),
        effects: effectsA,
      }),
    )
    registry.attachMessage('per_A', renderFnA)

    // Entry B: claimed (decision in-flight — postReply held pending)
    let resolveB!: (v: {ok: boolean}) => void
    const replyPromiseB = new Promise<{ok: boolean}>(res => {
      resolveB = res
    })
    const effectsB = makeEffects({postReply: vi.fn().mockReturnValue(replyPromiseB)})
    const renderFnB = makeRenderFn()
    registry.register(
      makeParams({
        requestID: 'per_B',
        sessionID: 'ses_1',
        request: makeRequest({requestID: 'per_B', sessionID: 'ses_1'}),
        effects: effectsB,
      }),
    )
    registry.attachMessage('per_B', renderFnB)

    // Claim B (decision in-flight, not yet resolved)
    const bClickPromise = registry.handleDecision({
      requestID: 'per_B',
      approvalScopeId: 'chan_1',
      decision: 'once',
      actor: {kind: 'discord-user', userId: 'user_B'},
    })

    // #when A's confirmReply fires with reject (triggers cascade)
    registry.confirmReply({requestID: 'per_A', sessionID: 'ses_1', reply: 'reject'})

    // Allow the cascade async chain to settle
    await new Promise(resolve => setTimeout(resolve, 0))

    // #then A is gone (settled via confirmReply)
    expect(registry.has('per_A')).toBe(false)

    // #then B is still present (claimed, not cascaded)
    expect(registry.has('per_B')).toBe(true)

    // #then effectsB.postReply was called ONCE (the decision), NOT a second time for cascade
    // (it's still pending — the promise hasn't resolved yet)
    expect(effectsB.postReply).toHaveBeenCalledOnce()

    // #when B's postReply resolves successfully
    resolveB({ok: true})
    const bOutcome = await bClickPromise
    expect(bOutcome).toBe<DecisionOutcome>('ok')

    // #when B's confirmReply arrives (echo of the decision)
    registry.confirmReply({requestID: 'per_B', sessionID: 'ses_1', reply: 'once'})
    await new Promise(resolve => setTimeout(resolve, 0))

    // #then B is now settled (rendered approved once)
    expect(registry.has('per_B')).toBe(false)
    expect(renderFnB).toHaveBeenCalledOnce()
    // renderFn called with 'once' (the decision), not 'reject'
    const [, decision] = (renderFnB as ReturnType<typeof vi.fn>).mock.calls[0] as [unknown, string, ...unknown[]]
    expect(decision).toBe('once')
  })
})

// ---------------------------------------------------------------------------
// V2: a reject with a message settles every ask pending in the session (fro-bot/agent#2001)
// ---------------------------------------------------------------------------

describe('a reject that upstream applies to every pending ask in the session', () => {
  it('closes a sibling card from its own echo and sends no second reply', async () => {
    // #given two open asks in one session; the operator rejected A, and upstream echoes both as rejected
    const registry = createApprovalRegistry({logger: makeLogger()})
    const effectsA = makeEffects()
    const effectsB = makeEffects()
    const renderFnA = makeRenderFn()
    const renderFnB = makeRenderFn()
    registry.register(
      makeParams({
        requestID: 'per_A',
        sessionID: 'ses_1',
        request: makeRequest({requestID: 'per_A', sessionID: 'ses_1'}),
        effects: effectsA,
      }),
    )
    registry.attachMessage('per_A', renderFnA)
    registry.register(
      makeParams({
        requestID: 'per_B',
        sessionID: 'ses_1',
        request: makeRequest({requestID: 'per_B', sessionID: 'ses_1'}),
        effects: effectsB,
      }),
    )
    registry.attachMessage('per_B', renderFnB)

    // #when the echoes arrive back to back, as upstream publishes them
    registry.confirmReply({requestID: 'per_A', sessionID: 'ses_1', reply: 'reject'})
    registry.confirmReply({requestID: 'per_B', sessionID: 'ses_1', reply: 'reject'})
    await new Promise(resolve => setTimeout(resolve, 0))

    // #then B's card closed once, as rejected, and nothing was posted for either ask
    expect(registry.has('per_A')).toBe(false)
    expect(registry.has('per_B')).toBe(false)
    expect(renderFnB).toHaveBeenCalledOnce()
    const [, decision] = (renderFnB as ReturnType<typeof vi.fn>).mock.calls[0] as [unknown, string, ...unknown[]]
    expect(decision).toBe('reject')
    expect(effectsA.postReply).not.toHaveBeenCalled()
    expect(effectsB.postReply).not.toHaveBeenCalled()
  })
})

function setupCascade() {
  const registry = createApprovalRegistry({logger: makeLogger()})
  const add = (requestID: string, renderFn?: ReturnType<typeof makeRenderFn>) => {
    const effects = makeEffects()
    registry.register(
      makeParams({requestID, sessionID: 'ses_1', request: makeRequest({requestID, sessionID: 'ses_1'}), effects}),
    )
    if (renderFn !== undefined) registry.attachMessage(requestID, renderFn)
    return effects
  }
  return {registry, add}
}

describe('the reject cascade reaches only the approvals pending when the operator decided', () => {
  it('leaves a request registered while the reject renders alone, and still cascades to the one already pending', async () => {
    // #given A and B pending in one session, and A's settled render held open (a slow Discord edit)
    const {registry, add} = setupCascade()
    let finishRender!: () => void
    const held = new Promise<void>(resolve => {
      finishRender = resolve
    })
    add(
      'per_A',
      vi.fn(async () => held),
    )
    const effectsB = add('per_B', makeRenderFn())

    // #when A's reject echo arrives and the model's next step raises C while the render is still pending
    registry.confirmReply({requestID: 'per_A', sessionID: 'ses_1', reply: 'reject'})
    const effectsC = add('per_C', makeRenderFn())
    finishRender()
    await new Promise(resolve => setTimeout(resolve, 0))

    // #then C is still open and was sent nothing: it was not pending when the operator decided
    expect(registry.has('per_C')).toBe(true)
    expect(effectsC.postReply).not.toHaveBeenCalled()

    // #and B, which was pending at decision time, was cascaded
    expect(registry.has('per_B')).toBe(false)
    expect(effectsB.postReply).toHaveBeenCalledExactlyOnceWith('per_B', expect.any(String), 'reject')
  })

  it('does not settle a snapshot entry that was replaced under the same request id', async () => {
    // #given B pending at decision time, then re-registered (a new ask under the same id) while A renders
    const {registry, add} = setupCascade()
    let finishRender!: () => void
    const held = new Promise<void>(resolve => {
      finishRender = resolve
    })
    add(
      'per_A',
      vi.fn(async () => held),
    )
    const oldB = add('per_B', makeRenderFn())
    registry.confirmReply({requestID: 'per_A', sessionID: 'ses_1', reply: 'reject'})
    const newB = add('per_B', makeRenderFn())

    // #when the render finishes
    finishRender()
    await new Promise(resolve => setTimeout(resolve, 0))

    // #then the replacement is untouched
    expect(registry.has('per_B')).toBe(true)
    expect(newB.postReply).not.toHaveBeenCalled()
    expect(oldB.postReply).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// FIX 2: deadlineExpired flag — fail-close on button postReply failure after deadline
// ---------------------------------------------------------------------------

describe('FIX 2 — deadlineExpired: fail-close when decision postReply fails after deadline fired', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('ok:false path — entry is fail-closed (reject POST + render deadline + deleted), NOT left open', async () => {
    // #given an entry with a deadline
    const registry = createApprovalRegistry({logger: makeLogger()})

    let resolveButton!: (v: {ok: boolean}) => void
    const buttonPromise = new Promise<{ok: boolean}>(res => {
      resolveButton = res
    })
    const postReply = vi.fn().mockReturnValue(buttonPromise)
    const renderFn = makeRenderFn()
    const effects = makeEffects({postReply})
    registry.register(makeParams({effects, deadlineMs: 5_000}))
    registry.attachMessage('per_1', renderFn)

    // #when decision is submitted (entry transitions to claimed)
    const buttonClickPromise = registry.handleDecision({
      requestID: 'per_1',
      approvalScopeId: 'chan_1',
      decision: 'once',
      actor: makeActor(),
    })

    // #when deadline fires while button is in-flight (no-op, sets deadlineExpired)
    vi.advanceTimersByTime(6_000)
    // Let the deadline callback run
    await Promise.resolve()

    // #then entry is still present (deadline was a no-op because claimed)
    expect(registry.has('per_1')).toBe(true)

    // #when button postReply resolves as ok:false
    resolveButton({ok: false})
    await buttonClickPromise

    // Allow failCloseNow async chain to settle
    await Promise.resolve()
    await Promise.resolve()

    // #then entry is fail-closed: reject POST sent (once for button attempt + once for failCloseNow)
    // The button attempt returned ok:false (1 call), then failCloseNow sends another reject (2nd call)
    expect(postReply).toHaveBeenCalledTimes(2)
    expect(postReply).toHaveBeenLastCalledWith('per_1', '/workspace/proj', 'reject')

    // #then renderFn called with 'deadline' reason
    expect(renderFn).toHaveBeenCalledOnce()
    const [, , , reason] = (renderFn as ReturnType<typeof vi.fn>).mock.calls[0] as [unknown, unknown, unknown, string]
    expect(reason).toBe('deadline')

    // #then entry is deleted (not left open)
    expect(registry.has('per_1')).toBe(false)
  })

  it('throw path — entry is fail-closed when decision postReply throws after deadline fired', async () => {
    // #given an entry with a deadline
    const registry = createApprovalRegistry({logger: makeLogger()})

    let rejectButton!: (err: Error) => void
    const buttonPromise = new Promise<{ok: boolean}>((_, rej) => {
      rejectButton = rej
    })
    const postReply = vi.fn().mockReturnValue(buttonPromise)
    const renderFn = makeRenderFn()
    const effects = makeEffects({postReply})
    registry.register(makeParams({effects, deadlineMs: 5_000}))
    registry.attachMessage('per_1', renderFn)

    // #when decision is submitted
    const buttonClickPromise = registry.handleDecision({
      requestID: 'per_1',
      approvalScopeId: 'chan_1',
      decision: 'once',
      actor: makeActor(),
    })

    // #when deadline fires while button is in-flight
    vi.advanceTimersByTime(6_000)
    await Promise.resolve()

    // #when button postReply throws
    rejectButton(new Error('network error'))
    const outcome = await buttonClickPromise

    // Allow failCloseNow async chain to settle
    await Promise.resolve()
    await Promise.resolve()

    // #then outcome is still 'reply-failed' (the button click did fail)
    expect(outcome).toBe<DecisionOutcome>('reply-failed')

    // #then entry is fail-closed: failCloseNow sent a reject POST
    // (postReply called once for button throw, once for failCloseNow)
    expect(postReply).toHaveBeenCalledTimes(2)
    expect(postReply).toHaveBeenLastCalledWith('per_1', '/workspace/proj', 'reject')

    // #then renderFn called with 'deadline' reason
    expect(renderFn).toHaveBeenCalledOnce()

    // #then entry is deleted
    expect(registry.has('per_1')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// FIX 3: stale timer on duplicate register
// ---------------------------------------------------------------------------

describe('FIX 3 — stale timer cleared on duplicate register', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('old deadline timer does NOT fire on the replacement entry after re-register', async () => {
    // #given an entry registered with a 5s deadline
    const registry = createApprovalRegistry({logger: makeLogger()})

    const postReply1 = vi.fn().mockResolvedValue({ok: true})
    registry.register(
      makeParams({
        requestID: 'per_1',
        effects: makeEffects({postReply: postReply1}),
        deadlineMs: 5_000,
      }),
    )

    // #when the same requestID is re-registered (new entry, new effects, new deadline)
    const postReply2 = vi.fn().mockResolvedValue({ok: true})
    registry.register(
      makeParams({
        requestID: 'per_1',
        effects: makeEffects({postReply: postReply2}),
        deadlineMs: 20_000,
      }),
    )

    // #when time advances past the FIRST deadline (5s) but not the second (20s)
    vi.advanceTimersByTime(6_000)
    // Allow any timer callbacks to run
    await Promise.resolve()
    await Promise.resolve()

    // #then the replacement entry was NOT settled by the stale timer
    expect(registry.has('per_1')).toBe(true)
    // postReply2 (the replacement entry's effects) was NOT called by the stale timer
    expect(postReply2).not.toHaveBeenCalled()
    // postReply1 (the old entry's effects) was also not called (timer was cleared)
    expect(postReply1).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// NBC4: superseded render on duplicate register
// ---------------------------------------------------------------------------

describe('NBC4 — duplicate register renders old entry as superseded', () => {
  it('calls old renderFn with reason superseded, clears old timer, new entry is active', async () => {
    // #given a registry with an entry that has a renderFn attached
    const registry = createApprovalRegistry({logger: makeLogger()})
    const effects1 = makeEffects()
    const renderFn1 = makeRenderFn()
    const request1 = makeRequest({requestID: 'per_1', sessionID: 'ses_1'})
    registry.register(makeParams({requestID: 'per_1', sessionID: 'ses_1', request: request1, effects: effects1}))
    registry.attachMessage('per_1', renderFn1)

    // #when the same requestID is re-registered (re-ask)
    const effects2 = makeEffects()
    const request2 = makeRequest({requestID: 'per_1', sessionID: 'ses_1'})
    registry.register(makeParams({requestID: 'per_1', sessionID: 'ses_1', request: request2, effects: effects2}))

    // Allow the best-effort superseded render to settle
    await new Promise(resolve => setTimeout(resolve, 0))

    // #then old renderFn was called once with reason 'superseded'
    expect(renderFn1).toHaveBeenCalledOnce()
    const [, , , reason] = (renderFn1 as ReturnType<typeof vi.fn>).mock.calls[0] as [unknown, unknown, unknown, string]
    expect(reason).toBe('superseded')

    // #and new entry is the active one (still pending)
    expect(registry.has('per_1')).toBe(true)
    expect(registry.pending()).toContain('per_1')
  })

  it('does not call old renderFn if no message was attached before re-register', async () => {
    // #given an entry with NO renderFn attached
    const registry = createApprovalRegistry({logger: makeLogger()})
    const effects1 = makeEffects()
    registry.register(makeParams({requestID: 'per_1', effects: effects1}))
    // No attachMessage call

    // #when re-registered
    const effects2 = makeEffects()
    registry.register(makeParams({requestID: 'per_1', effects: effects2}))
    await new Promise(resolve => setTimeout(resolve, 0))

    // #then no crash; new entry is active
    expect(registry.has('per_1')).toBe(true)
    // effects1.postReply was NOT called (no superseded POST — render only)
    expect(effects1.postReply).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// P2 bonus: confirmReply sessionID mismatch guard
// ---------------------------------------------------------------------------

describe('P2 — confirmReply sessionID mismatch guard', () => {
  it('ignores confirmReply when event.sessionID does not match entry.sessionID', () => {
    // #given an entry registered for ses_1
    const logger = makeLogger()
    const registry = createApprovalRegistry({logger})
    const renderFn = makeRenderFn()
    registry.register(
      makeParams({
        approvalScopeId: 'chan_1',
        sessionID: 'ses_1',
        request: makeRequest({requestID: 'per_1', sessionID: 'ses_1'}),
      }),
    )
    registry.attachMessage('per_1', renderFn)

    // #when confirmReply arrives with a different sessionID
    registry.confirmReply({requestID: 'per_1', sessionID: 'ses_WRONG', reply: 'once'})

    // #then entry is NOT settled (still present)
    expect(registry.has('per_1')).toBe(true)
    // renderFn was NOT called
    expect(renderFn).not.toHaveBeenCalled()
    // warn was logged
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({requestID: 'per_1', entrySessionID: 'ses_1', eventSessionID: 'ses_WRONG'}),
      expect.stringContaining('sessionID mismatch'),
    )
  })

  it('settles normally when event.sessionID matches entry.sessionID', async () => {
    // #given an entry registered for ses_1
    const registry = createApprovalRegistry({logger: makeLogger()})
    const renderFn = makeRenderFn()
    registry.register(makeParams({sessionID: 'ses_1', request: makeRequest({requestID: 'per_1', sessionID: 'ses_1'})}))
    registry.attachMessage('per_1', renderFn)

    // #when confirmReply arrives with matching sessionID
    registry.confirmReply({requestID: 'per_1', sessionID: 'ses_1', reply: 'once'})
    await new Promise(resolve => setTimeout(resolve, 0))

    // #then entry is settled and deleted
    expect(registry.has('per_1')).toBe(false)
    expect(renderFn).toHaveBeenCalledOnce()
  })
})

// ---------------------------------------------------------------------------
// hasPendingForScope
// ---------------------------------------------------------------------------

describe('hasPendingForScope', () => {
  // Happy: open entry for scope → true
  it('returns true when an open entry exists for the scope', () => {
    // #given a registry with one open entry for scope_A
    const registry = createApprovalRegistry({logger: makeLogger()})
    registry.register(makeParams({approvalScopeId: 'scope_A'}))

    // #when queried for scope_A
    const result = registry.hasPendingForScope('scope_A')

    // #then true (open entry matches)
    expect(result).toBe(true)
  })

  // Happy: claimed entry for scope → true
  it('returns true when a claimed entry exists for the scope', async () => {
    // #given a registry with an entry that is in-flight (claimed)
    const registry = createApprovalRegistry({logger: makeLogger()})
    let resolveReply!: (v: {ok: boolean}) => void
    const replyPromise = new Promise<{ok: boolean}>(res => {
      resolveReply = res
    })
    const effects = makeEffects({postReply: vi.fn().mockReturnValue(replyPromise)})
    registry.register(makeParams({approvalScopeId: 'scope_A', effects}))

    // Transition to claimed (postReply in-flight, not yet resolved)
    const clickPromise = registry.handleDecision({
      requestID: 'per_1',
      approvalScopeId: 'scope_A',
      decision: 'once',
      actor: makeActor(),
    })

    // #when queried while entry is claimed
    const result = registry.hasPendingForScope('scope_A')

    // #then true (claimed entry matches)
    expect(result).toBe(true)

    // Cleanup: resolve the in-flight reply so no dangling promise
    resolveReply({ok: true})
    await clickPromise
  })

  // Edge: only a confirmed (settled/deleted) entry existed → false
  it('returns false after the matching entry is settled via applySettlement', async () => {
    // #given a registry with one open entry for scope_A
    const registry = createApprovalRegistry({logger: makeLogger()})
    registry.register(makeParams({approvalScopeId: 'scope_A'}))

    // #when the entry is settled (applySettlement deletes it)
    await registry.applySettlement({requestID: 'per_1', decision: 'reject', reason: 'deadline'})

    // #then false (entry is gone — confirmed state is transient and entry is deleted)
    const result = registry.hasPendingForScope('scope_A')
    expect(result).toBe(false)
  })

  // Edge: no entries for scope → false
  it('returns false for a scope with no entries', () => {
    // #given an empty registry
    const registry = createApprovalRegistry({logger: makeLogger()})

    // #when queried for a scope that was never registered
    const result = registry.hasPendingForScope('scope_NONE')

    // #then false
    expect(result).toBe(false)
  })

  // Edge: false after entry is disposed
  it('returns false after the matching entry is disposed via disposeRun', async () => {
    // #given a registry with one open entry for scope_A
    const registry = createApprovalRegistry({logger: makeLogger()})
    registry.register(
      makeParams({
        approvalScopeId: 'scope_A',
        sessionID: 'ses_1',
        request: makeRequest({requestID: 'per_1', sessionID: 'ses_1'}),
      }),
    )

    // #when the run is disposed
    await registry.disposeRun('ses_1', 'run ended')

    // #then false (entry is gone)
    const result = registry.hasPendingForScope('scope_A')
    expect(result).toBe(false)
  })

  // Isolation: different scope does not satisfy the query
  it('returns false when only an entry for a DIFFERENT scope exists', () => {
    // #given a registry with an open entry for scope_B
    const registry = createApprovalRegistry({logger: makeLogger()})
    registry.register(makeParams({approvalScopeId: 'scope_B'}))

    // #when queried for scope_A
    const result = registry.hasPendingForScope('scope_A')

    // #then false (no cross-scope match)
    expect(result).toBe(false)
  })

  // Isolation: multiple scopes — only the matching scope returns true
  it('returns true only for the scope that has an open entry, false for others', () => {
    // #given two entries in different scopes
    const registry = createApprovalRegistry({logger: makeLogger()})
    registry.register(
      makeParams({
        requestID: 'per_1',
        sessionID: 'ses_1',
        approvalScopeId: 'scope_A',
        request: makeRequest({requestID: 'per_1', sessionID: 'ses_1'}),
      }),
    )
    registry.register(
      makeParams({
        requestID: 'per_2',
        sessionID: 'ses_2',
        approvalScopeId: 'scope_B',
        request: makeRequest({requestID: 'per_2', sessionID: 'ses_2'}),
      }),
    )

    // #when queried for each scope
    const resultA = registry.hasPendingForScope('scope_A')
    const resultB = registry.hasPendingForScope('scope_B')
    const resultC = registry.hasPendingForScope('scope_C')

    // #then only the matching scope returns true
    expect(resultA).toBe(true)
    expect(resultB).toBe(true)
    expect(resultC).toBe(false)
  })

  // Type safety: return value is always a boolean (never throws)
  it('never throws and always returns a boolean', () => {
    // #given an empty registry
    const registry = createApprovalRegistry({logger: makeLogger()})

    // #when called with various inputs #then it returns a boolean and never throws
    expect(typeof registry.hasPendingForScope('')).toBe('boolean')
    expect(typeof registry.hasPendingForScope('any-scope')).toBe('boolean')
  })
})

// ---------------------------------------------------------------------------
// Scenario 10: describePendingForScope — full bounded DTO enumeration
// ---------------------------------------------------------------------------

describe('describePendingForScope', () => {
  it('returns empty array when no entries exist for the scope', () => {
    const registry = createApprovalRegistry({logger: makeLogger()})

    const result = registry.describePendingForScope('scope_X')

    expect(result).toEqual([])
  })

  it('returns empty array when entries exist for a different scope', () => {
    const registry = createApprovalRegistry({logger: makeLogger()})
    registry.register(makeParams({approvalScopeId: 'scope_A'}))

    const result = registry.describePendingForScope('scope_B')

    expect(result).toEqual([])
  })

  it('returns the DTO for a single open entry in the matching scope', () => {
    const registry = createApprovalRegistry({logger: makeLogger()})
    registry.register(
      makeParams({
        requestID: 'per_1',
        approvalScopeId: 'scope_A',
        request: makeRequest({requestID: 'per_1', permission: 'bash'}),
      }),
    )

    const result = registry.describePendingForScope('scope_A')

    expect(result).toHaveLength(1)
    const dto = result[0] as PendingApprovalDTO
    expect(dto.requestID).toBe('per_1')
    expect(dto.permission).toBe('bash')
  })

  it('returns only entries for the matching scope (not other scopes)', () => {
    const registry = createApprovalRegistry({logger: makeLogger()})
    registry.register(
      makeParams({
        requestID: 'per_1',
        approvalScopeId: 'scope_A',
        request: makeRequest({requestID: 'per_1', sessionID: 'ses_1'}),
      }),
    )
    registry.register(
      makeParams({
        requestID: 'per_2',
        sessionID: 'ses_2',
        approvalScopeId: 'scope_B',
        request: makeRequest({requestID: 'per_2', sessionID: 'ses_2'}),
      }),
    )

    const resultA = registry.describePendingForScope('scope_A')
    const resultB = registry.describePendingForScope('scope_B')

    expect(resultA).toHaveLength(1)
    expect((resultA[0] as PendingApprovalDTO).requestID).toBe('per_1')
    expect(resultB).toHaveLength(1)
    expect((resultB[0] as PendingApprovalDTO).requestID).toBe('per_2')
  })

  it('returns multiple concurrent open requests for the same scope', () => {
    const registry = createApprovalRegistry({logger: makeLogger()})
    registry.register(
      makeParams({
        requestID: 'per_1',
        approvalScopeId: 'scope_A',
        request: makeRequest({requestID: 'per_1', sessionID: 'ses_1'}),
      }),
    )
    registry.register(
      makeParams({
        requestID: 'per_2',
        sessionID: 'ses_1',
        approvalScopeId: 'scope_A',
        request: makeRequest({requestID: 'per_2', sessionID: 'ses_1'}),
      }),
    )

    const result = registry.describePendingForScope('scope_A')

    expect(result).toHaveLength(2)
    const ids = result.map(d => d.requestID)
    expect(ids).toContain('per_1')
    expect(ids).toContain('per_2')
  })

  it('includes bounded command field when the request has a command', () => {
    const registry = createApprovalRegistry({logger: makeLogger()})
    registry.register(
      makeParams({
        requestID: 'per_1',
        approvalScopeId: 'scope_A',
        request: makeRequest({requestID: 'per_1', permission: 'bash', command: 'echo hello'}),
      }),
    )

    const result = registry.describePendingForScope('scope_A')

    expect(result).toHaveLength(1)
    const dto = result[0] as PendingApprovalDTO
    expect(dto.command).toBe('echo hello')
    expect(dto.filepath).toBeUndefined()
  })

  it('includes bounded filepath field when the request has a filepath', () => {
    const registry = createApprovalRegistry({logger: makeLogger()})
    registry.register(
      makeParams({
        requestID: 'per_1',
        approvalScopeId: 'scope_A',
        request: makeRequest({requestID: 'per_1', permission: 'external_directory', filepath: '/tmp/foo'}),
      }),
    )

    const result = registry.describePendingForScope('scope_A')

    expect(result).toHaveLength(1)
    const dto = result[0] as PendingApprovalDTO
    expect(dto.filepath).toBe('/tmp/foo')
    expect(dto.command).toBeUndefined()
  })

  it('strips control characters from command/filepath (boundApprovalDetail applied)', () => {
    const registry = createApprovalRegistry({logger: makeLogger()})
    registry.register(
      makeParams({
        requestID: 'per_1',
        approvalScopeId: 'scope_A',
        request: makeRequest({requestID: 'per_1', permission: 'bash', command: 'echo\u0000hello\u001Fworld'}),
      }),
    )

    const result = registry.describePendingForScope('scope_A')

    const dto = result[0] as PendingApprovalDTO
    expect(dto.command).toBe('echohelloworld')
  })

  it('truncates oversized command to APPROVAL_DETAIL_MAX_LENGTH', () => {
    const registry = createApprovalRegistry({logger: makeLogger()})
    const oversized = 'x'.repeat(5000)
    registry.register(
      makeParams({
        requestID: 'per_1',
        approvalScopeId: 'scope_A',
        request: makeRequest({requestID: 'per_1', permission: 'bash', command: oversized}),
      }),
    )

    const result = registry.describePendingForScope('scope_A')

    const dto = result[0] as PendingApprovalDTO
    expect(dto.command?.length).toBeLessThanOrEqual(4096)
  })

  it('does not include confirmed (already-settled) entries', async () => {
    const registry = createApprovalRegistry({logger: makeLogger()})
    const effects = makeEffects()
    registry.register(makeParams({approvalScopeId: 'scope_A', effects}))

    await registry.applySettlement({requestID: 'per_1', decision: 'once', reason: 'replied'})

    const result = registry.describePendingForScope('scope_A')
    expect(result).toEqual([])
  })

  it('does NOT include claimed (mid-decision) entries — only open entries are actionable', async () => {
    // #given a registry with one open and one claimed entry for the same scope
    const registry = createApprovalRegistry({logger: makeLogger()})

    // Entry A: open
    registry.register(
      makeParams({
        requestID: 'per_open',
        approvalScopeId: 'scope_A',
        request: makeRequest({requestID: 'per_open', permission: 'bash'}),
      }),
    )

    // Entry B: claimed (decision in-flight — postReply held pending)
    let resolveB!: (v: {ok: boolean}) => void
    const replyPromiseB = new Promise<{ok: boolean}>(res => {
      resolveB = res
    })
    const effectsB = makeEffects({postReply: vi.fn().mockReturnValue(replyPromiseB)})
    registry.register(
      makeParams({
        requestID: 'per_claimed',
        // Use scope_A so handleDecision can claim it (scope must match)
        approvalScopeId: 'scope_A',
        request: makeRequest({requestID: 'per_claimed', permission: 'edit'}),
        effects: effectsB,
      }),
    )
    // Transition per_claimed to claimed state (decision in-flight)
    const claimPromise = registry.handleDecision({
      requestID: 'per_claimed',
      approvalScopeId: 'scope_A',
      decision: 'once',
      actor: makeActor(),
    })

    // #when describePendingForScope is called
    const result = registry.describePendingForScope('scope_A')

    // #then only the open entry is returned — claimed entry is excluded
    expect(result).toHaveLength(1)
    const dto = result[0] as PendingApprovalDTO
    expect(dto.requestID).toBe('per_open')
    // per_claimed must NOT appear
    const claimedDto = result.find(d => d.requestID === 'per_claimed')
    expect(claimedDto).toBeUndefined()

    // Cleanup: resolve the in-flight reply
    resolveB({ok: true})
    await claimPromise
  })

  it('returns detail (not just IDs) — DTO has requestID, permission, and optional fields', () => {
    const registry = createApprovalRegistry({logger: makeLogger()})
    registry.register(
      makeParams({
        requestID: 'per_1',
        approvalScopeId: 'scope_A',
        request: makeRequest({requestID: 'per_1', permission: 'bash', command: 'ls -la'}),
      }),
    )

    const result = registry.describePendingForScope('scope_A')

    const dto = result[0] as PendingApprovalDTO
    expect(typeof dto.requestID).toBe('string')
    expect(typeof dto.permission).toBe('string')
    expect(dto.command).toBe('ls -la')
  })
})

// ---------------------------------------------------------------------------
// autoApprove — a run grant settling an open ask (fro-bot/agent#1990)
// ---------------------------------------------------------------------------

describe('autoApprove (run grant)', () => {
  it('claims an open entry, sends once, and the echo renders it once with the run-grant actor', async () => {
    // #given an open entry with a render function
    const registry = createApprovalRegistry({logger: makeLogger()})
    const effects = makeEffects()
    registry.register(makeParams({effects}))
    const render = makeRenderFn()
    registry.attachMessage('per_1', render)

    // #when the run's grant settles it
    const outcome = await registry.autoApprove('per_1')

    // #then one once-reply went upstream, and the entry stays claimed until the echo
    expect(outcome).toBe('ok')
    expect(effects.postReply).toHaveBeenCalledExactlyOnceWith('per_1', '/workspace/proj', 'once')
    expect(registry.has('per_1')).toBe(true)

    // #when the authoritative echo arrives
    registry.confirmReply({requestID: 'per_1', sessionID: 'ses_1', reply: 'once'})
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1))

    // #then it closes the way an operator reply closes it, attributed to no person
    expect(render).toHaveBeenCalledWith(
      expect.objectContaining({requestID: 'per_1'}),
      'once',
      {kind: 'run-grant'},
      'replied',
    )
    expect(registry.has('per_1')).toBe(false)
  })

  it('loses to an operator click that already claimed the entry: exactly one upstream reply', async () => {
    // #given an operator reply still in flight
    const registry = createApprovalRegistry({logger: makeLogger()})
    let landOperator: (value: {ok: boolean}) => void = () => {}
    const postReply = vi.fn().mockReturnValue(
      new Promise<{ok: boolean}>(resolve => {
        landOperator = resolve
      }),
    )
    registry.register(makeParams({effects: {postReply}}))
    const operator = registry.handleDecision({
      requestID: 'per_1',
      approvalScopeId: 'chan_1',
      decision: 'reject',
      actor: makeActor(),
    })

    // #when the grant tries to settle it too
    const outcome = await registry.autoApprove('per_1')
    landOperator({ok: true})
    await operator

    // #then it stands aside
    expect(outcome).toBe('already-claimed')
    expect(postReply).toHaveBeenCalledTimes(1)
    expect(postReply).toHaveBeenCalledWith('per_1', '/workspace/proj', 'reject')
  })

  it('wins over an operator click that arrives while its reply is in flight', async () => {
    // #given an auto-approve reply still in flight
    const registry = createApprovalRegistry({logger: makeLogger()})
    let landAuto: (value: {ok: boolean}) => void = () => {}
    const postReply = vi.fn().mockReturnValue(
      new Promise<{ok: boolean}>(resolve => {
        landAuto = resolve
      }),
    )
    registry.register(makeParams({effects: {postReply}}))
    const auto = registry.autoApprove('per_1')

    // #when an operator clicks on the same entry
    const click = await registry.handleDecision({
      requestID: 'per_1',
      approvalScopeId: 'chan_1',
      decision: 'once',
      actor: makeActor(),
    })
    landAuto({ok: true})
    await auto

    // #then the click is refused and upstream got one reply
    expect(click).toBe('already-claimed')
    expect(postReply).toHaveBeenCalledTimes(1)
  })

  it('reports an unknown entry', async () => {
    const registry = createApprovalRegistry({logger: makeLogger()})
    expect(await registry.autoApprove('ghost')).toBe('not-found')
  })

  it('reopens the entry for the operator when the reply fails and no echo comes', async () => {
    // #given a reply that fails
    vi.useFakeTimers()
    const registry = createApprovalRegistry({logger: makeLogger()})
    const postReply = vi.fn().mockResolvedValue({ok: false, error: 'http 500'})
    registry.register(makeParams({effects: {postReply}}))

    // #when the bounded wait for the echo passes
    const auto = registry.autoApprove('per_1')
    await vi.advanceTimersByTimeAsync(AUTO_ANSWER_ECHO_WAIT_MS)
    const outcome = await auto
    vi.useRealTimers()

    // #then the operator can still decide
    expect(outcome).toBe('reply-failed')
    postReply.mockResolvedValue({ok: true})
    expect(
      await registry.handleDecision({
        requestID: 'per_1',
        approvalScopeId: 'chan_1',
        decision: 'once',
        actor: makeActor(),
      }),
    ).toBe('ok')
  })
})

// ---------------------------------------------------------------------------
// autoApprove — a failed reply is ambiguous: wait for the echo before reopening
// ---------------------------------------------------------------------------

function registerWith(postReply: Mock<ApprovalSideEffects['postReply']>) {
  const registry = createApprovalRegistry({logger: makeLogger()})
  registry.register(makeParams({effects: {postReply}}))
  const render = makeRenderFn()
  registry.attachMessage('per_1', render)
  const click = async (decision: 'once' | 'reject' = 'once') =>
    registry.handleDecision({requestID: 'per_1', approvalScopeId: 'chan_1', decision, actor: makeActor()})
  return {registry, render, click}
}

describe('autoApprove: a failed or thrown reply', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it.each(['a failed reply', 'a thrown reply'] as const)(
    'keeps the entry claimed until the delayed echo settles it, with one upstream reply (%s)',
    async how => {
      // #given OpenCode accepted the once but the response was lost
      vi.useFakeTimers()
      const postReply = vi.fn<ApprovalSideEffects['postReply']>()
      if (how === 'a failed reply') postReply.mockResolvedValue({ok: false, error: 'threw'})
      else postReply.mockRejectedValue(new Error('socket hang up'))
      const {registry, render, click} = registerWith(postReply)
      const auto = registry.autoApprove('per_1')
      await vi.advanceTimersByTimeAsync(1000)

      // #when the operator clicks before the echo
      const raced = await click()

      // #then the click is refused: the entry is still claimed, not reopened
      expect(raced).toBe('already-claimed')

      // #when the delayed echo arrives
      registry.confirmReply({requestID: 'per_1', sessionID: 'ses_1', reply: 'once'})

      // #then the entry settles and is not reopened; upstream saw exactly one reply
      await expect(auto).resolves.toBe('ok')
      await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1))
      expect(registry.has('per_1')).toBe(false)
      expect(postReply).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
    },
  )

  it('settles, without waiting or reopening, when the echo lands while the reply is still in flight', async () => {
    // #given an auto-approve reply that will fail, and an echo that beats it
    vi.useFakeTimers()
    const reply = Promise.withResolvers<{ok: boolean; error?: string}>()
    const postReply = vi.fn<ApprovalSideEffects['postReply']>().mockReturnValueOnce(reply.promise)
    const {registry, render} = registerWith(postReply)
    const auto = registry.autoApprove('per_1')
    registry.confirmReply({requestID: 'per_1', sessionID: 'ses_1', reply: 'once'})
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1))

    // #when the response then fails
    reply.resolve({ok: false, error: 'threw'})

    // #then it counts as accepted: no wait, no reopen
    await expect(auto).resolves.toBe('ok')
    expect(registry.has('per_1')).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
    expect(postReply).toHaveBeenCalledTimes(1)
  })

  it('reopens the entry to the operator when no echo arrives within the bound', async () => {
    // #given a reply that failed
    vi.useFakeTimers()
    const postReply = vi.fn<ApprovalSideEffects['postReply']>().mockResolvedValue({ok: false, error: 'http 500'})
    const {registry, click} = registerWith(postReply)
    const auto = registry.autoApprove('per_1')

    // #when the wait is not yet over
    await vi.advanceTimersByTimeAsync(AUTO_ANSWER_ECHO_WAIT_MS - 1)

    // #then it is still claimed
    expect(await click()).toBe('already-claimed')

    // #when it is over
    await vi.advanceTimersByTimeAsync(1)

    // #then the operator gets the entry
    await expect(auto).resolves.toBe('reply-failed')
    postReply.mockResolvedValue({ok: true})
    expect(await click()).toBe('ok')
  })

  it('rejects once, and does not reopen, when the run is disposed while the reply is in flight and then fails', async () => {
    // #given an auto-approve reply still in flight
    vi.useFakeTimers()
    const reply = Promise.withResolvers<{ok: boolean; error?: string}>()
    const postReply = vi
      .fn<ApprovalSideEffects['postReply']>()
      .mockReturnValueOnce(reply.promise)
      .mockResolvedValue({ok: true})
    const {registry} = registerWith(postReply)
    const auto = registry.autoApprove('per_1')

    // #when the run ends, and then the reply fails
    await registry.disposeRun('ses_1', 'run ended')
    reply.resolve({ok: false, error: 'threw'})

    // #then one recovery reject, no wait for an echo, and nothing reopened
    await expect(auto).resolves.toBe('reply-failed')
    expect(postReply.mock.calls.map(call => call[2])).toEqual(['once', 'reject'])
    expect(registry.has('per_1')).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('rejects at once, with no echo wait, when the reply fails while the disposal render is still pending', async () => {
    // #given an auto-approve reply in flight, and a run disposal held up in its render
    vi.useFakeTimers()
    const reply = Promise.withResolvers<{ok: boolean; error?: string}>()
    const postReply = vi
      .fn<ApprovalSideEffects['postReply']>()
      .mockReturnValueOnce(reply.promise)
      .mockResolvedValue({ok: true})
    const {registry, click} = registerWith(postReply)
    const render = Promise.withResolvers<undefined>()
    registry.attachMessage('per_1', async () => render.promise)
    const auto = registry.autoApprove('per_1')
    const disposal = registry.disposeRun('ses_1', 'run ended')
    await vi.advanceTimersByTimeAsync(0)

    // #when the in-flight reply fails during that render (the entry is disposed but still in the gate)
    reply.resolve({ok: false, error: 'threw'})
    await vi.advanceTimersByTimeAsync(0)

    // #then the recovery reject went out now: no echo wait started, one reject, nothing reopened
    expect(vi.getTimerCount()).toBe(0)
    expect(postReply.mock.calls.map(call => call[2])).toEqual(['once', 'reject'])
    expect(await click()).toBe('already-claimed')
    await expect(auto).resolves.toBe('reply-failed')

    // #when the render finishes
    render.resolve(undefined)
    await disposal

    // #then still exactly one reject
    expect(postReply.mock.calls.map(call => call[2])).toEqual(['once', 'reject'])
    expect(registry.has('per_1')).toBe(false)
  })

  it('rejects once, ending the wait early, when the run is disposed during the wait', async () => {
    // #given a failed reply waiting for its echo
    vi.useFakeTimers()
    const postReply = vi
      .fn<ApprovalSideEffects['postReply']>()
      .mockResolvedValueOnce({ok: false, error: 'threw'})
      .mockResolvedValue({ok: true})
    const {registry} = registerWith(postReply)
    const auto = registry.autoApprove('per_1')
    await vi.advanceTimersByTimeAsync(1000)

    // #when the run ends
    await registry.disposeRun('ses_1', 'run ended')

    // #then the wait ends at once: one recovery reject, nothing reopened
    await expect(auto).resolves.toBe('reply-failed')
    expect(postReply.mock.calls.map(call => call[2])).toEqual(['once', 'reject'])
    expect(registry.has('per_1')).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// Reject-only requests — part of what is being approved is hidden from the operator
// ---------------------------------------------------------------------------

describe('reject-only requests (truncated detail)', () => {
  const oversizedCommand = `echo ${'x'.repeat(5000)}; rm -rf important-directory`
  const webActor: ApprovalActor = {kind: 'web-operator', githubUserId: 1, login: 'alice', sessionCorrelationId: 's'}

  function registerTruncated(overrides: Partial<RegisterParams> = {}) {
    const registry = createApprovalRegistry({logger: makeLogger()})
    const effects = makeEffects()
    registry.register(
      makeParams({
        effects,
        request: makeRequest({permission: 'bash', command: oversizedCommand}),
        ...overrides,
      }),
    )
    return {registry, effects}
  }

  it.each(['once', 'always'] as const)('refuses %s on a request whose command was cut by length', async decision => {
    // #given a command over the 4 KB cap
    const {registry, effects} = registerTruncated()

    // #when an operator approves it from either transport
    const fromDiscord = await registry.handleDecision({
      requestID: 'per_1',
      approvalScopeId: 'chan_1',
      decision,
      actor: makeActor(),
    })
    const fromWeb = await registry.handleDecision({
      requestID: 'per_1',
      approvalScopeId: 'chan_1',
      decision,
      actor: webActor,
    })

    // #then both are refused and nothing is sent upstream
    expect(fromDiscord).toBe('reject-only')
    expect(fromWeb).toBe('reject-only')
    expect(effects.postReply).not.toHaveBeenCalled()
  })

  it('still accepts reject, and a refused approve does not claim the entry', async () => {
    // #given a truncated request and a refused approve
    const {registry, effects} = registerTruncated()
    await registry.handleDecision({
      requestID: 'per_1',
      approvalScopeId: 'chan_1',
      decision: 'once',
      actor: makeActor(),
    })

    // #when the operator rejects it
    const outcome = await registry.handleDecision({
      requestID: 'per_1',
      approvalScopeId: 'chan_1',
      decision: 'reject',
      actor: makeActor(),
    })

    // #then the reject goes through
    expect(outcome).toBe('ok')
    expect(effects.postReply).toHaveBeenCalledExactlyOnceWith('per_1', '/workspace/proj', 'reject')
  })

  it('rejects a refused request at its deadline', async () => {
    vi.useFakeTimers()
    try {
      // #given a truncated request with a deadline, and a refused approve
      const {registry, effects} = registerTruncated({deadlineMs: 5_000})
      await registry.handleDecision({
        requestID: 'per_1',
        approvalScopeId: 'chan_1',
        decision: 'once',
        actor: makeActor(),
      })

      // #when the deadline passes
      await vi.advanceTimersByTimeAsync(6_000)

      // #then it is rejected and gone
      expect(effects.postReply).toHaveBeenCalledExactlyOnceWith('per_1', '/workspace/proj', 'reject')
      expect(registry.has('per_1')).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects a refused request at teardown', async () => {
    // #given a truncated request and a refused approve
    const {registry, effects} = registerTruncated()
    await registry.handleDecision({requestID: 'per_1', approvalScopeId: 'chan_1', decision: 'once', actor: makeActor()})

    // #when the gateway shuts down
    await registry.disposeAll('shutdown')

    // #then it is rejected and gone
    expect(effects.postReply).toHaveBeenCalledExactlyOnceWith('per_1', '/workspace/proj', 'reject')
    expect(registry.has('per_1')).toBe(false)
  })

  it('refuses a filepath cut by length the same way', async () => {
    // #given
    const {registry, effects} = registerTruncated({
      request: makeRequest({permission: 'edit', filepath: `/${'d/'.repeat(3000)}f`}),
    })

    // #when/#then
    expect(
      await registry.handleDecision({
        requestID: 'per_1',
        approvalScopeId: 'chan_1',
        decision: 'once',
        actor: makeActor(),
      }),
    ).toBe('reject-only')
    expect(effects.postReply).not.toHaveBeenCalled()
  })

  it('reports a scope mismatch before the refusal, so the refusal is no oracle for another scope', async () => {
    // #given
    const {registry} = registerTruncated()

    // #when an approve arrives from the wrong scope
    const outcome = await registry.handleDecision({
      requestID: 'per_1',
      approvalScopeId: 'other_chan',
      decision: 'once',
      actor: makeActor(),
    })

    // #then
    expect(outcome).toBe('channel-mismatch')
  })

  it('accepts approve for a command under the cap, and for one that only had control characters stripped', async () => {
    // #given a long raw command that is within the cap once control characters are stripped
    const stripped = `${'a'.repeat(4096)}${'\u0000'.repeat(20)}`
    for (const command of ['echo hi', stripped]) {
      const {registry, effects} = registerTruncated({request: makeRequest({permission: 'bash', command})})

      // #when
      const outcome = await registry.handleDecision({
        requestID: 'per_1',
        approvalScopeId: 'chan_1',
        decision: 'once',
        actor: makeActor(),
      })

      // #then
      expect(outcome).toBe('ok')
      expect(effects.postReply).toHaveBeenCalledOnce()
    }
  })

  it('refuses approve on a request a transport registered as reject-only, while the same request elsewhere is approvable', async () => {
    // #given a short command, registered reject-only by a transport whose card cannot show it in full
    const {registry, effects} = registerTruncated({
      request: makeRequest({permission: 'bash', command: 'echo hi'}),
      rejectOnly: true,
    })

    // #when/#then
    expect(
      await registry.handleDecision({
        requestID: 'per_1',
        approvalScopeId: 'chan_1',
        decision: 'once',
        actor: makeActor(),
      }),
    ).toBe('reject-only')
    expect(effects.postReply).not.toHaveBeenCalled()
  })

  it('does not let a run grant auto-approve a truncated request, and leaves it open for the operator', async () => {
    // #given
    const {registry, effects} = registerTruncated()

    // #when a grant tries to settle it
    const outcome = await registry.autoApprove('per_1')

    // #then it is refused, nothing was sent, and the entry is still open
    expect(outcome).toBe('reject-only')
    expect(effects.postReply).not.toHaveBeenCalled()
    expect(registry.describePendingForScope('chan_1')).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// Run-scoped lookup and decision (#2115): an entry carries the run that raised it, so a web operator reaches a
// Discord-run approval (registered under the thread id) by run id, never by the thread id.
// ---------------------------------------------------------------------------

describe('run-scoped lookup and decision', () => {
  const THREAD = 'thread_99'
  const webActor: ApprovalActor = {kind: 'web-operator', githubUserId: 1, login: 'alice', sessionCorrelationId: 's'}

  function registerDiscordRun(registry: ReturnType<typeof createApprovalRegistry>, requestID: string, runId: string) {
    const effects = makeEffects()
    registry.register(
      makeParams({
        requestID,
        request: makeRequest({requestID, permission: 'bash', command: 'ls'}),
        approvalScopeId: THREAD,
        runId,
        effects,
      }),
    )
    return effects
  }

  describe('describePendingForRun', () => {
    it('lists the open approvals raised by the run, whatever scope they were registered under', () => {
      // #given a Discord run (thread scope) and a web run (run scope), each with one approval
      const registry = createApprovalRegistry({logger: makeLogger()})
      registerDiscordRun(registry, 'per_d', 'run_discord')
      registry.register(
        makeParams({
          requestID: 'per_w',
          request: makeRequest({requestID: 'per_w'}),
          approvalScopeId: 'run_web',
          runId: 'run_web',
        }),
      )

      // #when / #then each run sees only its own
      expect(registry.describePendingForRun('run_discord').map(a => a.requestID)).toEqual(['per_d'])
      expect(registry.describePendingForRun('run_web').map(a => a.requestID)).toEqual(['per_w'])
    })

    it('does not list another run, the thread id, or an entry registered without a run id', () => {
      // #given
      const registry = createApprovalRegistry({logger: makeLogger()})
      registerDiscordRun(registry, 'per_d', 'run_discord')
      registry.register(makeParams({requestID: 'per_legacy', request: makeRequest({requestID: 'per_legacy'})}))

      // #when / #then
      expect(registry.describePendingForRun('run_other')).toEqual([])
      expect(registry.describePendingForRun(THREAD)).toEqual([])
      expect(registry.describePendingForRun('')).toEqual([])
    })

    it('lists only open entries, with the bounded detail', async () => {
      // #given one open approval and one that a click already claimed
      const registry = createApprovalRegistry({logger: makeLogger()})
      registerDiscordRun(registry, 'per_open', 'run_discord')
      const effects = registerDiscordRun(registry, 'per_claimed', 'run_discord')
      let release: () => void = () => undefined
      effects.postReply = vi.fn().mockImplementation(
        async () =>
          new Promise(resolve => {
            release = () => resolve({ok: true})
          }),
      )
      const claim = registry.handleDecision({
        requestID: 'per_claimed',
        approvalScopeId: THREAD,
        decision: 'once',
        actor: makeActor(),
      })

      // #when / #then
      expect(registry.describePendingForRun('run_discord')).toEqual([
        {requestID: 'per_open', permission: 'bash', command: 'ls'},
      ])
      release()
      await claim
    })
  })

  describe('web-operator decision bound to the run', () => {
    it('settles an approval registered under the thread id when the run id matches', async () => {
      // #given a Discord-run approval
      const registry = createApprovalRegistry({logger: makeLogger()})
      const effects = registerDiscordRun(registry, 'per_d', 'run_discord')

      // #when the dashboard decides it by run id
      const outcome = await registry.handleDecision({
        requestID: 'per_d',
        approvalScopeId: 'run_discord',
        runId: 'run_discord',
        decision: 'once',
        actor: webActor,
      })

      // #then it settles through the same gate
      expect(outcome).toBe('ok')
      expect(effects.postReply).toHaveBeenCalledExactlyOnceWith('per_d', '/workspace/proj', 'once')
    })

    it("answers not-found, never channel-mismatch, for another run's request id, and claims nothing", async () => {
      // #given an approval of run A
      const registry = createApprovalRegistry({logger: makeLogger()})
      const effects = registerDiscordRun(registry, 'per_d', 'run_a')

      // #when an operator decides it through run B's URL
      const outcome = await registry.handleDecision({
        requestID: 'per_d',
        approvalScopeId: 'run_b',
        runId: 'run_b',
        decision: 'once',
        actor: webActor,
      })

      // #then it looks exactly like an unknown request, and the entry is untouched
      expect(outcome).toBe('not-found')
      expect(effects.postReply).not.toHaveBeenCalled()
      expect(registry.describePendingForRun('run_a')).toHaveLength(1)
    })

    it('answers not-found when the entry carries no run id (fail closed)', async () => {
      // #given an entry registered without a run id
      const registry = createApprovalRegistry({logger: makeLogger()})
      const effects = makeEffects()
      registry.register(makeParams({effects, approvalScopeId: 'run_x'}))

      // #when
      const outcome = await registry.handleDecision({
        requestID: 'per_1',
        approvalScopeId: 'run_x',
        runId: 'run_x',
        decision: 'once',
        actor: webActor,
      })

      // #then
      expect(outcome).toBe('not-found')
      expect(effects.postReply).not.toHaveBeenCalled()
    })

    it('checks the run before the reject-only refusal, so a wrong run learns nothing', async () => {
      // #given a truncated (reject-only) approval of run A
      const registry = createApprovalRegistry({logger: makeLogger()})
      registry.register(
        makeParams({
          request: makeRequest({permission: 'bash', command: 'x'.repeat(5000)}),
          approvalScopeId: THREAD,
          runId: 'run_a',
        }),
      )

      // #when / #then run B gets not-found; run A gets the reject-only refusal
      expect(
        await registry.handleDecision({
          requestID: 'per_1',
          approvalScopeId: 'run_b',
          runId: 'run_b',
          decision: 'once',
          actor: webActor,
        }),
      ).toBe('not-found')
      expect(
        await registry.handleDecision({
          requestID: 'per_1',
          approvalScopeId: 'run_a',
          runId: 'run_a',
          decision: 'once',
          actor: webActor,
        }),
      ).toBe('reject-only')
    })
  })

  describe('Discord button verification stays on the thread scope', () => {
    it('refuses a click from another channel even when the entry carries a run id', async () => {
      // #given
      const registry = createApprovalRegistry({logger: makeLogger()})
      const effects = registerDiscordRun(registry, 'per_d', 'run_discord')

      // #when a Discord user clicks from a different channel, and again with the run id passed as the scope
      const wrongChannel = await registry.handleDecision({
        requestID: 'per_d',
        approvalScopeId: 'thread_other',
        decision: 'once',
        actor: makeActor(),
      })
      const runIdAsScope = await registry.handleDecision({
        requestID: 'per_d',
        approvalScopeId: 'run_discord',
        runId: 'run_discord',
        decision: 'once',
        actor: makeActor(),
      })

      // #then both are scope mismatches: the run binding is for web operators only
      expect(wrongChannel).toBe('channel-mismatch')
      expect(runIdAsScope).toBe('channel-mismatch')
      expect(effects.postReply).not.toHaveBeenCalled()
    })

    it('still accepts the click from the thread', async () => {
      const registry = createApprovalRegistry({logger: makeLogger()})
      registerDiscordRun(registry, 'per_d', 'run_discord')

      expect(
        await registry.handleDecision({
          requestID: 'per_d',
          approvalScopeId: THREAD,
          decision: 'once',
          actor: makeActor(),
        }),
      ).toBe('ok')
    })
  })

  describe('a Discord click racing a dashboard decision', () => {
    it('settles exactly once: one winner, the loser is already-claimed', async () => {
      // #given a Discord-run approval and a reply that stays in flight
      const registry = createApprovalRegistry({logger: makeLogger()})
      const effects = registerDiscordRun(registry, 'per_d', 'run_discord')
      let release: () => void = () => undefined
      effects.postReply = vi.fn().mockImplementation(
        async () =>
          new Promise(resolve => {
            release = () => resolve({ok: true})
          }),
      )

      // #when the dashboard and the Discord button both decide
      const dashboard = registry.handleDecision({
        requestID: 'per_d',
        approvalScopeId: 'run_discord',
        runId: 'run_discord',
        decision: 'once',
        actor: webActor,
      })
      const click = await registry.handleDecision({
        requestID: 'per_d',
        approvalScopeId: THREAD,
        decision: 'reject',
        actor: makeActor(),
      })
      release()

      // #then the dashboard won, the click lost, and only one reply went upstream
      expect(click).toBe('already-claimed')
      expect(await dashboard).toBe('ok')
      expect(effects.postReply).toHaveBeenCalledTimes(1)
    })
  })
})

// ---------------------------------------------------------------------------
// Settle renderers: a list, so a transport that attaches nothing still gets its settle hook
// ---------------------------------------------------------------------------

describe('settle renderers', () => {
  it('runs every attached renderer on a settlement, in attach order', async () => {
    // #given two transports attached to one entry
    const registry = createApprovalRegistry({logger: makeLogger()})
    registry.register(makeParams())
    const order: string[] = []
    registry.attachMessage('per_1', async () => {
      order.push('sse')
    })
    registry.attachMessage('per_1', async () => {
      order.push('discord')
    })

    // #when the run tears down
    await registry.disposeRun('ses_1', 'run ended')

    // #then both ran, once each
    expect(order).toEqual(['sse', 'discord'])
  })

  it('a renderer that throws does not stop the others', async () => {
    // #given
    const logger = makeLogger()
    const registry = createApprovalRegistry({logger})
    registry.register(makeParams())
    const second = makeRenderFn()
    registry.attachMessage('per_1', async () => {
      throw new Error('boom')
    })
    registry.attachMessage('per_1', second)

    // #when
    await registry.disposeRun('ses_1', 'run ended')

    // #then
    expect(second).toHaveBeenCalledOnce()
  })

  it('supersedes through every renderer of the replaced entry', async () => {
    // #given an entry with two renderers
    const registry = createApprovalRegistry({logger: makeLogger()})
    registry.register(makeParams())
    const first = makeRenderFn()
    const second = makeRenderFn()
    registry.attachMessage('per_1', first)
    registry.attachMessage('per_1', second)

    // #when the request id is re-asked
    registry.register(makeParams())
    await new Promise(resolve => setTimeout(resolve, 0))

    // #then
    for (const fn of [first, second]) {
      expect((fn as Mock).mock.calls.map(call => call[3] as string)).toEqual(['superseded'])
    }
  })

  it('still settles the renderers attached before a failed embed post', async () => {
    // #given a renderer attached at register time and an embed post that failed
    const registry = createApprovalRegistry({logger: makeLogger()})
    registry.register(makeParams())
    const sse = makeRenderFn()
    registry.attachMessage('per_1', sse)
    registry.markMessagePostFailed('per_1')

    // #when the run tears down
    await registry.disposeRun('ses_1', 'run ended')

    // #then the settle hook still fired
    expect(sse).toHaveBeenCalledOnce()
    expect((sse as Mock).mock.calls[0]?.[3]).toBe('disposed')
  })
})

// ---------------------------------------------------------------------------
// rejectUndeliverable: the delivery-failure auto-reject is atomic and specific to one registration
// ---------------------------------------------------------------------------

describe('rejectUndeliverable', () => {
  it('rejects and retires an entry that is still open, for the registration that asked', async () => {
    // #given an open entry
    const registry = createApprovalRegistry({logger: makeLogger()})
    const effects = makeEffects()
    const registration = registry.register(makeParams({effects}))

    // #when its card is found undeliverable
    const outcome = await registry.rejectUndeliverable('per_1', registration)

    // #then it was rejected upstream once and is gone
    expect(outcome).toBe('rejected')
    expect(effects.postReply).toHaveBeenCalledExactlyOnceWith('per_1', '/workspace/proj', 'reject')
    expect(registry.has('per_1')).toBe(false)
  })

  it('leaves a claimed entry alone: its decision is in flight and settles normally', async () => {
    // #given an operator decision whose upstream reply is still pending
    const registry = createApprovalRegistry({logger: makeLogger()})
    let land: (value: {ok: boolean}) => void = () => undefined
    const postReply = vi.fn().mockImplementationOnce(
      async () =>
        new Promise<{ok: boolean}>(resolve => {
          land = resolve
        }),
    )
    const registration = registry.register(makeParams({effects: makeEffects({postReply})}))
    const decision = registry.handleDecision({
      requestID: 'per_1',
      approvalScopeId: 'chan_1',
      decision: 'once',
      actor: makeActor(),
    })

    // #when the card is then found undeliverable
    const outcome = await registry.rejectUndeliverable('per_1', registration)

    // #then nothing was disposed or denied, and the decision stands
    expect(outcome).toBe('skipped')
    expect(registry.has('per_1')).toBe(true)
    land({ok: true})
    await expect(decision).resolves.toBe('ok')
    expect(postReply).toHaveBeenCalledExactlyOnceWith('per_1', '/workspace/proj', 'once')
  })

  it('does nothing for an entry that already settled', async () => {
    // #given
    const registry = createApprovalRegistry({logger: makeLogger()})
    const effects = makeEffects()
    const registration = registry.register(makeParams({effects}))
    registry.confirmReply({requestID: 'per_1', sessionID: 'ses_1', reply: 'once'})
    await new Promise(resolve => setTimeout(resolve, 0))

    // #when / #then
    expect(await registry.rejectUndeliverable('per_1', registration)).toBe('skipped')
    expect(effects.postReply).not.toHaveBeenCalled()
  })

  it('does nothing for a different registration of the same request id (a re-ask)', async () => {
    // #given the first registration, then a re-ask of the same id
    const registry = createApprovalRegistry({logger: makeLogger()})
    const first = registry.register(makeParams({effects: makeEffects()}))
    const secondEffects = makeEffects()
    const second = registry.register(makeParams({effects: secondEffects}))
    expect(second).not.toBe(first)

    // #when the first one's card is found undeliverable
    const outcome = await registry.rejectUndeliverable('per_1', first)

    // #then the successor is untouched
    expect(outcome).toBe('skipped')
    expect(registry.has('per_1')).toBe(true)
    expect(secondEffects.postReply).not.toHaveBeenCalled()
    // #and the successor can still be rejected by its own registration
    expect(await registry.rejectUndeliverable('per_1', second)).toBe('rejected')
  })

  it('does nothing for an unknown request id', async () => {
    const registry = createApprovalRegistry({logger: makeLogger()})
    expect(await registry.rejectUndeliverable('per_nope', Symbol('stale'))).toBe('skipped')
  })
})
