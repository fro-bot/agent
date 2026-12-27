import type {Message} from 'discord.js'

import {beforeEach, describe, expect, it, vi} from 'vitest'
/* eslint-disable perfectionist/sort-imports -- ./test-helpers.js must import before any real module
   it mocks, to register vi.mock() side effects before those modules are evaluated */
import {
  CHANNEL_ID,
  makeBinding,
  makeDeps,
  makeInMemoryRequest,
  makeMessage,
  mockCreateStatusController,
  mockRunOpenCodeCoreV2,
  mockRuntime,
  setupHappyPath,
} from './test-helpers.js'
import {createConcurrencyRegistry} from './concurrency.js'
import {createChannelQueue} from './queue.js'
import {makeStoredRuns} from './stored-runs.fixture.js'
/* eslint-enable perfectionist/sort-imports */

// ---------------------------------------------------------------------------
// A mention in a thread continues that thread's session. The run records are written by the real coordination code
// into an in-memory store, and read back from it.
// ---------------------------------------------------------------------------

const THREAD_ID = 'thread-77'

async function setup() {
  const actual = await vi.importActual<typeof import('@fro-bot/runtime')>('@fro-bot/runtime')
  setupHappyPath()
  mockRuntime.createRun.mockImplementation(actual.createRun)
  mockRuntime.transitionRun.mockImplementation(actual.transitionRun)
  const store = makeStoredRuns()
  const deps = makeDeps({
    coordinationConfig: store.config,
    concurrency: createConcurrencyRegistry(2),
    queue: createChannelQueue(),
  })
  const {runMention} = await import('./run.js')
  return {deps, store, runMention}
}

/** A mention typed in a thread of the bound channel. */
function makeThreadMessage() {
  const channel = {
    id: THREAD_ID,
    parentId: CHANNEL_ID,
    isThread: () => true,
    send: vi.fn(async (options: unknown) => options),
    sendTyping: vi.fn(async () => {}),
  }
  const message = {
    ...makeMessage(),
    channel,
    content: 'now add tests',
  } as unknown as Message & {startThread: ReturnType<typeof vi.fn>; reply: ReturnType<typeof vi.fn>}
  return {message, channel}
}

const sessionIds = () => mockRunOpenCodeCoreV2.mock.calls.map(([params]) => params.sessionId)

describe('a mention in a thread', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('runs that thread’s session in the same thread, and renames nothing', async () => {
    // #given
    const {deps, runMention} = await setup()
    const {message, channel} = makeThreadMessage()

    // #when
    await runMention(message, makeBinding(), deps)

    // #then
    expect(message.startThread).not.toHaveBeenCalled()
    expect(sessionIds()).toEqual([`ses_discord_${THREAD_ID}`])
    expect(mockRunOpenCodeCoreV2.mock.calls[0]?.[0].onSessionTitle).toBeUndefined()
    expect(mockCreateStatusController).toHaveBeenCalledWith(expect.objectContaining({thread: channel}))
  })

  it('stores the thread id, under the parent channel', async () => {
    // #given
    const {deps, store, runMention} = await setup()

    // #when
    await runMention(makeThreadMessage().message, makeBinding(), deps)

    // #then
    expect(store.records()).toEqual([
      expect.objectContaining({
        thread_id: THREAD_ID,
        phase: 'COMPLETED',
        details: expect.objectContaining({channelId: CHANNEL_ID}) as unknown,
      }),
    ])
  })

  it('holds a second mention in the parent channel’s line, on record with the thread, and resumes the same session', async () => {
    // #given — the first turn is still running
    const {deps, store, runMention} = await setup()
    let finishFirst: () => void = () => {}
    mockRunOpenCodeCoreV2.mockImplementationOnce(
      async () =>
        new Promise<void>(resolve => {
          finishFirst = resolve
        }),
    )
    const first = runMention(makeThreadMessage().message, makeBinding(), deps)
    await vi.waitFor(() => expect(mockRunOpenCodeCoreV2).toHaveBeenCalledOnce())

    // #when
    await runMention(makeThreadMessage().message, makeBinding(), deps)

    // #then
    expect(store.records().map(record => [record.phase, record.thread_id])).toContainEqual(['PENDING', THREAD_ID])
    expect(mockRunOpenCodeCoreV2).toHaveBeenCalledOnce()

    // #when
    finishFirst()
    await first
    await vi.waitFor(() => expect(mockRunOpenCodeCoreV2).toHaveBeenCalledTimes(2))

    // #then
    expect(sessionIds()).toEqual([`ses_discord_${THREAD_ID}`, `ses_discord_${THREAD_ID}`])
  })

  it('refuses a bare mention without recording a run', async () => {
    // #given
    const {deps, store, runMention} = await setup()
    const {message} = makeThreadMessage()
    Object.assign(message, {content: `<@${deps.botUserId}>`})

    // #when
    await runMention(message, makeBinding(), deps)

    // #then
    expect(store.records()).toEqual([])
    expect(message.reply).toHaveBeenCalledOnce()
  })
})

describe('the session of a run that has no thread yet, or none', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('takes a channel mention’s session id from the thread it creates, and stores that id', async () => {
    // #given
    const {deps, store, runMention} = await setup()

    // #when
    await runMention(makeMessage(), makeBinding(), deps)

    // #then
    expect(sessionIds()).toEqual(['ses_discord_thread-99'])
    expect(store.records().map(record => record.thread_id)).toEqual(['thread-99'])
    expect(mockRunOpenCodeCoreV2.mock.calls[0]?.[0].onSessionTitle).toBeDefined()
  })

  it('leaves a web run to create its own session', async () => {
    // #given
    const {deps} = await setup()
    const {launchWork} = await import('./run.js')
    // A web launch: no thread factory.
    const request = {...makeInMemoryRequest(), surface: 'web' as const}

    // #when
    const admission = await launchWork(request, deps)
    if (admission.accepted && admission.runPromise !== undefined) await admission.runPromise

    // #then
    expect(sessionIds()).toEqual([undefined])
  })
})
