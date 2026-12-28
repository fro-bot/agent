/**
 * The session a run works in: its own, or the one a thread already has.
 */

import {createOwnershipLedger, err, ok} from '@fro-bot/runtime'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

import {CHILD, DIRECTORY, frames, ROOT, startRun, succeeded, type Run} from './run-core-v2.fixture.js'

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

async function finish(run: Run): Promise<void> {
  await vi.advanceTimersByTimeAsync(10)
  run.emit(frames.started(), frames.delta('all done'), frames.succeeded())
  await vi.advanceTimersByTimeAsync(10_000)
}

describe('runOpenCodeCoreV2: the session of a thread', () => {
  it('continues the session that exists, and creates none', async () => {
    // #given
    const run = startRun({sessionId: ROOT})

    // #when
    await finish(run)

    // #then
    expect(succeeded(run)).toBe(true)
    expect(run.client.getSession).toHaveBeenCalledWith(expect.objectContaining({sessionId: ROOT}))
    expect(run.client.createSession).not.toHaveBeenCalled()
    expect(run.prompt).toHaveBeenCalledWith(expect.objectContaining({sessionId: ROOT}))
    expect(run.coordinator.addOwnedSession).toHaveBeenCalledExactlyOnceWith(ROOT)
  })

  it('creates the session under that id when the server answers 404', async () => {
    // #given
    const run = startRun({sessionId: ROOT, findSessionResult: async () => err({kind: 'http', status: 404})})

    // #when
    await finish(run)

    // #then
    expect(run.client.createSession).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({id: ROOT, directory: DIRECTORY}),
    )
    expect(run.prompt).toHaveBeenCalledOnce()
  })

  it.each([
    ['a server error', {kind: 'http', status: 500} as const, 'unreachable'],
    ['the proxy refusing the run', {kind: 'http', status: 410} as const, 'unreachable'],
    ['a network failure', {kind: 'network', message: 'reset'} as const, 'unreachable'],
    ['an answer it cannot read', {kind: 'parse'} as const, 'unreachable'],
    ['a rejected bearer', {kind: 'auth', status: 401} as const, 'auth'],
  ])('fails the run, and creates no session, on %s', async (_label, error, kind) => {
    // #given
    const run = startRun({sessionId: ROOT, findSessionResult: async () => err(error)})

    // #when
    await vi.advanceTimersByTimeAsync(10)

    // #then
    expect(run.outcome()).toMatchObject({ok: false, error: {kind}})
    expect(run.client.createSession).not.toHaveBeenCalled()
    expect(run.prompt).not.toHaveBeenCalled()
  })

  it('reads no session, and names none, when the run has no thread', async () => {
    // #given
    const run = startRun({onSessionTitle: undefined})

    // #when
    await finish(run)

    // #then
    expect(run.client.getSession).not.toHaveBeenCalledWith(expect.objectContaining({sessionId: undefined}))
    expect(run.client.createSession).toHaveBeenCalledExactlyOnceWith(
      expect.not.objectContaining({id: expect.anything() as unknown}),
    )
  })

  it('takes over none of the subagents an earlier turn left, and waits for none', async () => {
    // #given — the stored session has a child from an earlier turn
    const ledger = createOwnershipLedger()
    const run = startRun({sessionId: ROOT, children: [CHILD], ownershipLedger: ledger})

    // #when
    await finish(run)

    // #then
    expect(succeeded(run)).toBe(true)
    expect(ledger.snapshot()).toEqual([])
    expect(run.coordinator.addOwnedSession).toHaveBeenCalledExactlyOnceWith(ROOT)
  })
})

const missing = async () => err({kind: 'http', status: 404} as const)
const found = (state: {readonly busy: number | null; readonly outcome: 'failed' | null}) => async () =>
  ok({id: ROOT, parentId: null, directory: DIRECTORY, title: null, ...state})

describe('runOpenCodeCoreV2: a thread that has no session yet', () => {
  it('names the new session after the thread and puts its earlier messages before the request', async () => {
    // #given
    const newSession = vi.fn(async () => ({title: 'login keeps failing', context: 'EARLIER'}))
    const run = startRun({sessionId: ROOT, findSessionResult: missing, newSession})

    // #when
    await finish(run)

    // #then
    expect(run.client.createSession).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({id: ROOT, title: 'login keeps failing'}),
    )
    expect(run.prompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({text: 'EARLIER\n\nFix the bug please'}))
  })

  it('leaves the request as it is when there is no earlier message', async () => {
    // #given
    const newSession = async () => ({title: 'a thread', context: null})
    const run = startRun({sessionId: ROOT, findSessionResult: missing, newSession})

    // #when
    await finish(run)

    // #then
    expect(run.prompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({text: 'Fix the bug please'}))
  })

  it('gives the history to a session that exists and never ran, without creating it again', async () => {
    // #given a first turn created the session and ended before its prompt was executed
    const newSession = vi.fn(async () => ({title: 'a thread', context: 'EARLIER'}))
    const run = startRun({sessionId: ROOT, findSessionResult: found({busy: null, outcome: null}), newSession})

    // #when
    await finish(run)

    // #then
    expect(run.client.createSession).not.toHaveBeenCalled()
    expect(run.prompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({text: 'EARLIER\n\nFix the bug please'}))
  })

  it.each([
    ['has run', {busy: 1, outcome: null}],
    ['has an outcome', {busy: null, outcome: 'failed' as const}],
  ])('asks for no history when the session %s', async (_label, state) => {
    // #given
    const newSession = vi.fn(async () => ({title: 'a thread', context: 'EARLIER'}))
    const run = startRun({sessionId: ROOT, findSessionResult: found(state), newSession})

    // #when
    await finish(run)

    // #then
    expect(newSession).not.toHaveBeenCalled()
    expect(run.prompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({text: 'Fix the bug please'}))
  })
})

const overflow = {
  type: 'provider.invalid-request',
  message: '[400003] Input tokens exceed the model context limit.',
}

async function emit(run: Run, ...events: object[]): Promise<void> {
  await vi.advanceTimersByTimeAsync(10)
  run.emit(...events)
  await vi.advanceTimersByTimeAsync(10_000)
}

const failure = (run: Run) => (run.outcome() as {error: {conversationTooLong?: boolean}}).error

describe('runOpenCodeCoreV2: a conversation that grows long', () => {
  it('reports each compaction of the thread’s session, and none of a subagent’s', async () => {
    // #given
    const onCompacted = vi.fn()
    const run = startRun({sessionId: ROOT, onCompacted})

    // #when
    await emit(
      run,
      frames.started(),
      frames.compaction('started'),
      frames.compaction('ended', CHILD),
      frames.compaction('ended'),
      frames.delta('all done'),
      frames.succeeded(),
    )

    // #then
    expect(succeeded(run)).toBe(true)
    expect(onCompacted).toHaveBeenCalledOnce()
  })

  it('says the conversation is too long when the model cannot take it, and leaves the session', async () => {
    // #given
    const run = startRun({sessionId: ROOT})

    // #when
    await emit(run, frames.started(), frames.failed(ROOT, overflow))

    // #then
    expect(run.outcome()).toMatchObject({
      ok: false,
      error: {kind: 'session-error', conversationTooLong: true, providerFailureReason: 'session error'},
    })
  })

  it.each([
    ['rejected something else', {type: 'provider.invalid-request', message: 'tools.3.name does not match'}],
    ['refused the size of the request body', {...overflow, message: 'payload too large'}],
  ])('does not say so when the provider %s', async (_label, error) => {
    // #given
    const run = startRun({sessionId: ROOT})

    // #when
    await emit(run, frames.started(), frames.failed(ROOT, error))

    // #then
    expect(failure(run).conversationTooLong).toBeUndefined()
  })
})
