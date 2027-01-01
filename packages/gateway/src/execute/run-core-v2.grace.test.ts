/**
 * What the thread hears while a run waits: background shells that are all that is left are stopped after
 * `SHELL_GRACE_MS`, and a model provider that refuses or delays the work is reported.
 */

import type {StartOptions} from './run-core-v2.fixture.js'

import {createOwnershipLedger, SHELL_CANCEL_NOTICE_MS, SHELL_GRACE_MS} from '@fro-bot/runtime'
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

/** The server's answer to a DELETE: the owner is told the shell ended with an error, and answers. */
function wake(run: Run, shellId: string): void {
  run.emit(
    frames.shellNotice(shellId, 'error', `msg_${shellId}`),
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
      onDelete: shellId => {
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
    expect(run.shellServer.deleteShell).not.toHaveBeenCalled()
    expect(run.outcome()).toBeUndefined()

    // #when
    await vi.advanceTimersByTimeAsync(10_000)

    // #then
    expect(run.shellServer.deleteShell).toHaveBeenCalledTimes(1)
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
    expect(run.shellServer.deleteShell).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2 * MINUTE)
    expect(run.shellServer.deleteShell).toHaveBeenCalled()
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
    expect(run.shellServer.deleteShell).not.toHaveBeenCalled()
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
    expect(run.shellServer.deleteShell).not.toHaveBeenCalled()
    expect(run.outcome()).toBeUndefined()
  })

  it('ends on the answer it has when no notice comes within thirty seconds', async () => {
    // #given — the server deletes the shell and tells nobody
    const ledger = createOwnershipLedger()
    const {run} = await hungShell({notice: false, ownershipLedger: ledger})
    await vi.advanceTimersByTimeAsync(SHELL_GRACE_MS + 1_000)
    expect(run.shellServer.deleteShell).toHaveBeenCalledTimes(1)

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

  it('says nothing when the server refuses the delete, and tries again ten minutes later', async () => {
    // #given
    const {run, onNotice} = await hungShell({
      shellServer: {deleteFails: true, shells: {[SHELL]: {status: 'running', owner: ROOT}}},
    })

    // #when
    await vi.advanceTimersByTimeAsync(2 * SHELL_GRACE_MS + MINUTE)

    // #then
    expect(run.shellServer.deleteShell).toHaveBeenCalledTimes(2)
    expect(onNotice).not.toHaveBeenCalled()
  })

  it('deletes nothing on a reading still in flight when the event stream is lost', async () => {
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
    expect(run.shellServer.deleteShell).not.toHaveBeenCalled()
  })

  it('deletes nothing once cancelled, and keeps what was already said', async () => {
    // #given
    const controller = new AbortController()
    const {run} = await hungShell({controller})
    await vi.advanceTimersByTimeAsync(SHELL_GRACE_MS / 2)

    // #when
    controller.abort()
    await vi.advanceTimersByTimeAsync(SHELL_GRACE_MS)

    // #then
    expect(run.shellServer.deleteShell).not.toHaveBeenCalled()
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

describe('a model provider that delays or refuses the work', () => {
  it('says once, for the root only, when the next attempt starts', async () => {
    // #given
    const onNotice = vi.fn()
    const run = startWindowedRun({onNotice})
    await vi.advanceTimersByTimeAsync(10)
    run.coordinator.addOwnedSession(CHILD)

    // #when — a child retries first, then the root twice
    run.emit(frames.started(), frames.retry(CHILD))
    await vi.advanceTimersByTimeAsync(10)
    expect(onNotice).not.toHaveBeenCalled()
    run.emit(frames.retry(), frames.retry())
    await vi.advanceTimersByTimeAsync(10)

    // #then
    expect(onNotice.mock.calls).toEqual([["The model provider isn't answering. Trying again <t:1793206360:R>."]])
    run.close()
    await vi.advanceTimersByTimeAsync(MINUTE)
  })

  it.each([
    [
      {type: 'provider.go-limit', status: 429, retryAfterMs: 90_000},
      (now: number) => `The model's usage limit is reached. It resets <t:${Math.ceil((now + 90_000) / 1000)}:R>.`,
    ],
    [
      {type: 'provider.quota', status: 429, retryAfterMs: null},
      () =>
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
    expect(failure(run).providerReply).toBe(reply(Date.now() - 10))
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
