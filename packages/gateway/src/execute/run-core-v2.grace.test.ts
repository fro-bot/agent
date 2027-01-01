/**
 * What the thread hears while a run waits: background shells that are all that is left are stopped after
 * `SHELL_GRACE_MS`, and a model provider that refuses or delays the work is reported.
 */

import type {V2CallError} from '@fro-bot/runtime'
import type {StartOptions} from './run-core-v2.fixture.js'

import {createOwnershipLedger, err, SHELL_CANCEL_NOTICE_MS, SHELL_GRACE_MS} from '@fro-bot/runtime'
import {afterEach, describe, expect, it, vi} from 'vitest'

import {CHILD, failure, frames, OTHER_SHELL, ROOT, SHELL, startWindowedRun, succeeded} from './run-core-v2.fixture.js'

const MINUTE = 60_000
const SECRET = 'SECRET-PROVIDER-TEXT'
const STOPPED_LINE = 'Stopped `sleep 600`: it was the only thing left for 10 minutes.'

type Run = ReturnType<typeof startWindowedRun>

afterEach(() => {
  vi.useRealTimers()
})

function backgrounded(shellId: string, callId: string, command: string, session = ROOT): object[] {
  return [
    frames.toolStarted('shell', callId, session),
    frames.toolCalled(callId, {command, background: true}, session),
    frames.shellCreated(shellId, session),
    frames.shellProgress(callId, shellId, session),
    frames.shellBackgrounded(callId, shellId, session),
  ]
}

const unreadable = async () => err<V2CallError>({kind: 'network', message: 'down'})

/** The server's answer to a job cancel: the owner is told the shell was cancelled, and answers. */
function wake(run: Run, shellId: string): void {
  run.emit(
    frames.shellNotice(shellId, 'cancelled', `msg_${shellId}`),
    frames.started(),
    frames.delivered(`msg_${shellId}`),
    frames.delta(' The command hung, so here is the answer.', ROOT, 0, 'msg_woken'),
    frames.succeeded(),
  )
}

/** A run whose root backgrounded one shell that never exits, and finished its turn. */
async function hungShell(options: StartOptions & {readonly notice?: boolean; readonly command?: string} = {}) {
  const {notice = true, command = 'sleep 600', shellServer, ...rest} = options
  const onNotice = vi.fn()
  const run: Run = startWindowedRun({
    onNotice,
    shellServer: {
      shells: {[SHELL]: {status: 'running', owner: ROOT}},
      onCancel: shellId => {
        if (notice) wake(run, shellId)
      },
      ...shellServer,
    },
    ...rest,
  })
  await vi.advanceTimersByTimeAsync(10)
  run.emit(frames.started(), ...backgrounded(SHELL, 'call_1', command), frames.delta('Started it.'), frames.succeeded())
  await vi.advanceTimersByTimeAsync(10)
  return {run, onNotice}
}

describe('a run that only background shells still hold', () => {
  it('stops the shell after ten minutes, says so, and posts the woken turn’s answer', async () => {
    // #given
    const {run, onNotice} = await hungShell()

    // #when — just short of the grace
    await vi.advanceTimersByTimeAsync(SHELL_GRACE_MS - 5_000)

    // #then
    expect(run.shellServer.cancelJob).not.toHaveBeenCalled()
    expect(run.outcome()).toBeUndefined()

    // #when
    await vi.advanceTimersByTimeAsync(10_000)

    // #then
    expect(run.shellServer.cancelJob).toHaveBeenCalledTimes(1)
    expect(onNotice.mock.calls).toEqual([[STOPPED_LINE]])
    expect(succeeded(run)).toBe(true)
    expect(run.sink.text()).toContain('here is the answer')
  })

  it('calls a command the thread does not show "a background command"', async () => {
    // #given — read-only commands are hidden from the thread
    const {onNotice} = await hungShell({command: 'cat /dev/stdin'})

    // #when
    await vi.advanceTimersByTimeAsync(SHELL_GRACE_MS + 10_000)

    // #then
    expect(onNotice.mock.calls).toEqual([['Stopped a background command: it was the only thing left for 10 minutes.']])
  })

  it.each([
    [
      'a new notice and the turn it wakes',
      async (run: Run) => {
        run.emit(frames.started(), ...backgrounded(OTHER_SHELL, 'call_2', 'make docs'), frames.succeeded())
        await vi.advanceTimersByTimeAsync(10)
        run.emit(frames.shellNotice(OTHER_SHELL, 'completed', 'msg_other'), frames.started())
        run.emit(frames.delivered('msg_other'), frames.succeeded())
      },
    ],
    [
      'a subagent',
      async (run: Run) => {
        run.emit(frames.started(), frames.toolStarted('subagent', 'call_dispatch'), frames.dispatch())
        run.emit(frames.succeeded())
        await vi.advanceTimersByTimeAsync(MINUTE)
        run.emit(frames.notice(), frames.started(), frames.delivered(), frames.succeeded())
      },
    ],
    [
      'a session of the directory running a turn',
      async (run: Run) => {
        run.activeSet.add(CHILD)
        await vi.advanceTimersByTimeAsync(5_000)
        run.activeSet.delete(CHILD)
      },
    ],
    [
      'a new shell',
      async (run: Run) => {
        run.shellServer.shells[OTHER_SHELL] = {status: 'running', owner: ROOT}
        run.emit(frames.started(), ...backgrounded(OTHER_SHELL, 'call_2', 'make docs'), frames.succeeded())
      },
    ],
  ])('starts the ten minutes again after %s', async (_what, disturb) => {
    // #given — six of the ten minutes have passed
    const {run} = await hungShell({children: [CHILD]})
    await vi.advanceTimersByTimeAsync(6 * MINUTE)

    // #when
    await disturb(run)
    await vi.advanceTimersByTimeAsync(9 * MINUTE)

    // #then — fifteen minutes after the root finished, ten have not passed since
    expect(run.shellServer.cancelJob).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2 * MINUTE)
    expect(run.shellServer.cancelJob).toHaveBeenCalled()
  })

  it('does not count a reading the run changed under', async () => {
    // #given — a child speaks while the reading that would decide is in flight
    const {run} = await hungShell()
    const startedAt = Date.now()
    const list = run.shellServer.listShells.getMockImplementation() as NonNullable<
      ReturnType<Run['shellServer']['listShells']['getMockImplementation']>
    >
    let spoke = false
    run.shellServer.listShells.mockImplementation(async () => {
      if (!spoke && Date.now() - startedAt >= SHELL_GRACE_MS + 500) {
        spoke = true
        run.coordinator.addOwnedSession(CHILD)
        run.emit(frames.delta('Still working.', CHILD))
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      return list()
    })

    // #when
    await vi.advanceTimersByTimeAsync(SHELL_GRACE_MS + 30_000)

    // #then
    expect(spoke).toBe(true)
    expect(run.shellServer.cancelJob).not.toHaveBeenCalled()
  })

  it('does not touch a subagent’s long foreground command', async () => {
    // #given — the root is done but for its shell; a child is twenty minutes into a foreground build
    const {run} = await hungShell({children: [CHILD]})
    run.activeSet.add(CHILD)
    run.coordinator.addOwnedSession(CHILD)
    run.shellServer.shells[OTHER_SHELL] = {status: 'running', owner: CHILD}
    run.emit(
      frames.toolStarted('shell', 'call_build', CHILD),
      frames.toolCalled('call_build', {command: 'make all'}, CHILD),
      frames.shellCreated(OTHER_SHELL, CHILD),
    )

    // #when
    await vi.advanceTimersByTimeAsync(2 * SHELL_GRACE_MS)

    // #then
    expect(run.shellServer.cancelJob).not.toHaveBeenCalled()
    expect(run.outcome()).toBeUndefined()
  })

  it('ends on the answer it has when no notice comes within thirty seconds', async () => {
    // #given — the server cancels the shell and tells nobody
    const ledger = createOwnershipLedger()
    const {run} = await hungShell({notice: false, ownershipLedger: ledger})
    await vi.advanceTimersByTimeAsync(SHELL_GRACE_MS + 1_000)
    expect(run.shellServer.cancelJob).toHaveBeenCalledTimes(1)

    // #when — another root turn ends, and its reconcile pass sees the shell gone, inside the wait for the notice
    run.emit(frames.started(), frames.succeeded())
    await vi.advanceTimersByTimeAsync(SHELL_CANCEL_NOTICE_MS - 5_000)

    // #then
    expect(ledger.snapshot().map(entry => entry.state)).not.toContain('settled')
    expect(run.outcome()).toBeUndefined()

    // #when
    await vi.advanceTimersByTimeAsync(10_000)

    // #then
    expect(succeeded(run)).toBe(true)
    expect(run.sink.text()).toContain('Started it.')
  })

  it.each([
    ['a session running a turn', (run: Run) => run.activeSet.add(CHILD)],
    [
      'a shell that is not ours',
      (run: Run) => (run.shellServer.shells[OTHER_SHELL] = {status: 'running', owner: null}),
    ],
    ['a queued message', (run: Run) => (run.shellServer.inbox[ROOT] = 1)],
  ])('starts the ten minutes again on a partial reading that shows %s', async (_what, show) => {
    // #given — seconds before the ten minutes are over, part of the directory cannot be read
    const {run} = await hungShell({children: [CHILD]})
    await vi.advanceTimersByTimeAsync(SHELL_GRACE_MS - 5_000)
    const working = run.shellServer.listSessionInbox.getMockImplementation() as NonNullable<
      ReturnType<Run['shellServer']['listSessionInbox']['getMockImplementation']>
    >
    const list = run.shellServer.listShells.getMockImplementation() as NonNullable<
      ReturnType<Run['shellServer']['listShells']['getMockImplementation']>
    >
    if (_what === 'a queued message') run.shellServer.listShells.mockImplementation(unreadable)
    else run.shellServer.listSessionInbox.mockImplementation(unreadable)

    // #when — the rest of it shows other work, and then everything reads quiet again
    show(run)
    await vi.advanceTimersByTimeAsync(3_000)
    run.activeSet.delete(CHILD)
    delete run.shellServer.shells[OTHER_SHELL]
    delete run.shellServer.inbox[ROOT]
    run.shellServer.listShells.mockImplementation(list)
    run.shellServer.listSessionInbox.mockImplementation(working)
    await vi.advanceTimersByTimeAsync(5_000)

    // #then
    expect(run.shellServer.cancelJob).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(SHELL_GRACE_MS)
    expect(run.shellServer.cancelJob).toHaveBeenCalledTimes(1)
  })

  it('keeps the ten minutes through a reading that shows nothing, and stops nothing on one', async () => {
    // #given
    const {run} = await hungShell()
    await vi.advanceTimersByTimeAsync(SHELL_GRACE_MS - 5_000)
    const list = run.shellServer.listShells.getMockImplementation() as NonNullable<
      ReturnType<Run['shellServer']['listShells']['getMockImplementation']>
    >
    run.shellServer.listShells.mockImplementation(unreadable)

    // #when — the shells cannot be listed until after the ten minutes are over
    await vi.advanceTimersByTimeAsync(20_000)

    // #then
    expect(run.shellServer.cancelJob).not.toHaveBeenCalled()
    run.shellServer.listShells.mockImplementation(list)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(run.shellServer.cancelJob).toHaveBeenCalledTimes(1)
  })

  it('stops only the shells that are still running', async () => {
    // #given — two background shells, one of which ended with nothing to show for it yet
    const onNotice = vi.fn()
    const run = startWindowedRun({
      onNotice,
      shellServer: {
        shells: {[SHELL]: {status: 'running', owner: ROOT}, [OTHER_SHELL]: {status: 'running', owner: ROOT}},
        getFails: {[OTHER_SHELL]: {kind: 'network', message: 'down'}},
      },
    })
    await vi.advanceTimersByTimeAsync(10)
    run.emit(
      frames.started(),
      ...backgrounded(SHELL, 'call_1', 'sleep 600'),
      ...backgrounded(OTHER_SHELL, 'call_2', 'make docs'),
      frames.succeeded(),
    )
    await vi.advanceTimersByTimeAsync(10)
    run.shellServer.shells[OTHER_SHELL] = {status: 'exited', owner: ROOT}

    // #when
    await vi.advanceTimersByTimeAsync(SHELL_GRACE_MS + 5_000)

    // #then
    expect(run.shellServer.cancelJob.mock.calls.map(([input]) => input.jobId)).toEqual([SHELL])
    expect(onNotice.mock.calls).toEqual([[STOPPED_LINE]])
    run.close()
    await vi.advanceTimersByTimeAsync(MINUTE)
  })

  it('waits for the notice of a cancel whose response was lost, and ends on the woken turn', async () => {
    // #given — the shell is cancelled, but the answer to the request never arrives
    const ledger = createOwnershipLedger()
    const {run, onNotice} = await hungShell({
      ownershipLedger: ledger,
      shellServer: {cancelLosesResponse: true, shells: {[SHELL]: {status: 'running', owner: ROOT}}},
    })
    await vi.advanceTimersByTimeAsync(SHELL_GRACE_MS + 1_000)

    // #when — a reconcile pass sees the shell gone before its notice arrives
    run.emit(frames.started(), frames.succeeded())
    await vi.advanceTimersByTimeAsync(10_000)

    // #then
    expect(run.outcome()).toBeUndefined()

    // #when
    wake(run, SHELL)
    await vi.advanceTimersByTimeAsync(10_000)

    // #then
    expect(succeeded(run)).toBe(true)
    expect(run.sink.text()).toContain('here is the answer')
    expect(onNotice).not.toHaveBeenCalled()
  })

  it('does not settle a shell still running thirty seconds after a cancel with no clear answer', async () => {
    // #given
    const ledger = createOwnershipLedger()
    const {run, onNotice} = await hungShell({
      ownershipLedger: ledger,
      shellServer: {
        cancelFails: {kind: 'network', message: 'down'},
        shells: {[SHELL]: {status: 'running', owner: ROOT}},
      },
    })

    // #when
    await vi.advanceTimersByTimeAsync(SHELL_GRACE_MS + SHELL_CANCEL_NOTICE_MS + 10_000)

    // #then
    expect(run.shellServer.cancelJob).toHaveBeenCalledTimes(1)
    expect(ledger.snapshot().map(entry => entry.state)).not.toContain('settled')
    expect(run.outcome()).toBeUndefined()
    expect(onNotice).not.toHaveBeenCalled()
    run.close()
    await vi.advanceTimersByTimeAsync(MINUTE)
  })

  it('holds nothing back for a cancel the server refused', async () => {
    // #given — an older proxy does not forward the route
    const ledger = createOwnershipLedger()
    const {run} = await hungShell({
      ownershipLedger: ledger,
      shellServer: {cancelFails: {kind: 'http', status: 404}, shells: {[SHELL]: {status: 'running', owner: ROOT}}},
    })
    await vi.advanceTimersByTimeAsync(SHELL_GRACE_MS + 1_000)

    // #when — the shell ends by itself, and a reconcile pass sees it
    delete run.shellServer.shells[SHELL]
    run.emit(frames.started(), frames.succeeded())
    await vi.advanceTimersByTimeAsync(10_000)

    // #then
    expect(succeeded(run)).toBe(true)
  })

  it('says nothing when the server refuses the cancel, and tries again ten minutes later', async () => {
    // #given
    const {run, onNotice} = await hungShell({
      shellServer: {cancelFails: {kind: 'http', status: 404}, shells: {[SHELL]: {status: 'running', owner: ROOT}}},
    })

    // #when
    await vi.advanceTimersByTimeAsync(2 * SHELL_GRACE_MS + MINUTE)

    // #then
    expect(run.shellServer.cancelJob).toHaveBeenCalledTimes(2)
    expect(onNotice).not.toHaveBeenCalled()
  })

  it('stops nothing on a reading still in flight when the event stream is lost', async () => {
    // #given — the reading that would decide outlasts the stream
    const {run} = await hungShell()
    const startedAt = Date.now()
    const list = run.shellServer.listShells.getMockImplementation() as NonNullable<
      ReturnType<Run['shellServer']['listShells']['getMockImplementation']>
    >
    run.shellServer.listShells.mockImplementation(async () => {
      if (Date.now() - startedAt >= SHELL_GRACE_MS + 500) {
        run.failStream(new Error('lost'))
        run.emit(frames.reasoning()[0] as object)
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      return list()
    })

    // #when
    await vi.advanceTimersByTimeAsync(SHELL_GRACE_MS + 30_000)

    // #then
    expect(failure(run).kind).toBe('stream-ended')
    expect(run.shellServer.cancelJob).not.toHaveBeenCalled()
  })

  it('stops nothing once cancelled, and keeps what was already said', async () => {
    // #given
    const controller = new AbortController()
    const {run} = await hungShell({controller})
    await vi.advanceTimersByTimeAsync(SHELL_GRACE_MS / 2)

    // #when
    controller.abort()
    await vi.advanceTimersByTimeAsync(SHELL_GRACE_MS)

    // #then
    expect(run.shellServer.cancelJob).not.toHaveBeenCalled()
    expect(run.sink.text()).toContain('Started it.')
    expect(failure(run).waitingFor).toBe('the background command `sleep 600`')
  })

  it('names a subagent when that is what a timed-out drain was waiting for', async () => {
    // #given
    const controller = new AbortController()
    const run = startWindowedRun({controller, children: [CHILD], active: [ROOT, CHILD]})
    await vi.advanceTimersByTimeAsync(10)
    run.emit(frames.started(), frames.toolStarted('subagent', 'call_dispatch'), frames.dispatch(), frames.succeeded())
    await vi.advanceTimersByTimeAsync(10)

    // #when
    controller.abort()
    await vi.advanceTimersByTimeAsync(10)

    // #then
    expect(failure(run).kind).toBe('drain-timeout')
    expect(failure(run).waitingFor).toBe('a subagent')
  })
})

/** The root, or `session`, scheduling its next attempt `inMs` from when the server published it, `agoMs` ago. */
function retry(inMs: number, session = ROOT, agoMs = 0): object {
  const frame = frames.retry(session) as {readonly data: object}
  const created = Date.now() - agoMs
  return {...frame, created, data: {...frame.data, at: created + inMs}}
}

const notTaking = (wait: string): string[] => [
  `The model provider isn't taking requests right now. Trying again ${wait}.`,
]

async function running(options: StartOptions = {}) {
  const onNotice = vi.fn()
  const run = startWindowedRun({...options, onNotice})
  await vi.advanceTimersByTimeAsync(10)
  run.coordinator.addOwnedSession(CHILD)
  run.emit(frames.started())
  const send = async (inMs: number, ...events: readonly object[]): Promise<void> => {
    run.emit(...events)
    await vi.advanceTimersByTimeAsync(inMs)
  }
  return {run, onNotice, send}
}

async function end(run: Run): Promise<void> {
  run.close()
  await vi.advanceTimersByTimeAsync(MINUTE)
}

describe('a model provider that delays or refuses the work', () => {
  it('says nothing about a retry that passes in two seconds', async () => {
    // #given
    const {run, onNotice, send} = await running()

    // #when
    await send(2_000, retry(2_000))
    await send(2_000, frames.delta('Here you are.'), frames.succeeded())

    // #then
    expect(succeeded(run)).toBe(true)
    expect(onNotice).not.toHaveBeenCalled()
  })

  it('says a long wait at once, once per turn', async () => {
    // #given
    const {run, onNotice, send} = await running()

    // #when
    await send(10, retry(40_000))
    expect(onNotice.mock.calls).toEqual([notTaking('in about 40 seconds')])
    await send(10, frames.delta('Back.'))
    await send(10, retry(12 * MINUTE))

    // #then
    expect(onNotice).toHaveBeenCalledTimes(1)
    await end(run)
  })

  it('says a series of short retries once the next attempt is thirty seconds after the first failure', async () => {
    // #given — three failures, the fourth attempt 14 s after the first
    const {run, onNotice, send} = await running()
    await send(2_000, retry(2_000))
    await send(4_000, retry(4_000))
    await send(8_000, retry(8_000))
    expect(onNotice).not.toHaveBeenCalled()

    // #when — a child makes progress, which is not the root's, and the root fails again: 30 s after the first
    await send(10, frames.delta('Child work.', CHILD), retry(16_000))

    // #then
    expect(onNotice.mock.calls).toEqual([notTaking('in about 16 seconds')])
    await end(run)
  })

  it('starts the series again once the root makes progress', async () => {
    // #given
    const {run, onNotice, send} = await running()
    await send(2_000, retry(2_000))
    await send(MINUTE, frames.delta('Got through.'))

    // #when — a minute after the first failure, a new short retry
    await send(10, retry(4_000))

    // #then
    expect(onNotice).not.toHaveBeenCalled()
    await end(run)
  })

  it.each([50, 2_000])('says a wait of exactly thirty seconds that arrives %i ms late', async lateMs => {
    // #given
    const {run, onNotice, send} = await running()

    // #when
    await send(10, retry(30_000, ROOT, lateMs))

    // #then
    expect(onNotice).toHaveBeenCalledTimes(1)
    await end(run)
  })

  it.each([
    [
      12 * MINUTE,
      "The model provider isn't taking requests right now, and its next attempt is in about 12 minutes. This task ends after 5 minutes without progress.",
    ],
    [4 * MINUTE, "The model provider isn't taking requests right now. Trying again in about 4 minutes."],
  ])('promises no retry the run will not live to see: %i ms with a 5 minute limit', async (inMs, line) => {
    // #given
    const {run, onNotice, send} = await running({inactivityTimeoutMs: 5 * MINUTE})

    // #when
    await send(10, retry(inMs))

    // #then
    expect(onNotice.mock.calls).toEqual([[line]])
    expect(run.outcome()).toBeUndefined()
    await end(run)
  })

  it('says nothing about a subagent’s wait', async () => {
    // #given
    const {run, onNotice, send} = await running()

    // #when
    await send(10, retry(12 * MINUTE, CHILD))

    // #then
    expect(onNotice).not.toHaveBeenCalled()
    await end(run)
  })

  it.each([
    [
      {type: 'provider.go-limit', status: 429, retryAfterMs: 90_000},
      "The model's usage limit is reached. It resets in about 2 minutes.",
    ],
    [
      {type: 'provider.quota', status: 429, retryAfterMs: null},
      'The model provider refused the request because of its quota or billing. Check the account or switch models.',
    ],
  ])('ends on a used-up quota (%o) with a reply that holds none of the provider’s text', async (error, reply) => {
    // #given
    const onNotice = vi.fn()
    const run = startWindowedRun({onNotice})
    await vi.advanceTimersByTimeAsync(10)

    // #when
    run.emit(frames.started(), frames.failed(ROOT, {...error, message: SECRET}))
    await vi.advanceTimersByTimeAsync(10)

    // #then
    expect(failure(run).providerReply).toBe(reply)
    expect(failure(run).providerFailureReason).toBe('provider quota exceeded')
    expect(JSON.stringify([onNotice.mock.calls, failure(run).providerReply, failure(run).message])).not.toContain(
      SECRET,
    )
  })

  it('has no such reply for a rate limit', async () => {
    // #given
    const run = startWindowedRun()
    await vi.advanceTimersByTimeAsync(10)

    // #when
    run.emit(frames.started(), frames.failed(ROOT, {type: 'provider.rate-limit', status: 429}))
    await vi.advanceTimersByTimeAsync(10)

    // #then
    expect(failure(run).providerReply).toBeUndefined()
  })
})
