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
import {COMPACTED_NOTICE, NO_SAVED_SESSION_NOTICE, SESSION_TOO_LONG_REPLY} from '../discord/thread-history.js'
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
const sentTo = (channel: {send: ReturnType<typeof vi.fn>}): string[] =>
  channel.send.mock.calls.map(([options]) => (options as {content?: string}).content ?? '')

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

describe('what the thread and the agent are told', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('starts a thread’s missing session from its earlier messages, read only when the core asks', async () => {
    // #given a thread the bot started, whose session the core does not find
    const {deps, runMention} = await setup()
    const {message, channel} = makeThreadMessage()
    const earlier = {
      id: '2',
      system: false,
      author: {id: 'user-9', bot: false, displayName: 'Bo'},
      member: null,
      cleanContent: 'the login is broken',
      attachments: new Map(),
      stickers: new Map(),
      components: [],
    }
    const fetch = vi.fn(async () => new Map([[earlier.id, earlier]]))
    Object.assign(channel, {
      name: 'login bug',
      ownerId: deps.botUserId,
      messages: {fetch},
      fetchStarterMessage: vi.fn(async () => null),
      guild: {members: {fetchMe: async () => ({})}},
      permissionsFor: () => ({has: () => true}),
    })
    Object.assign(message, {id: '50'})
    let started: unknown
    mockRunOpenCodeCoreV2.mockImplementationOnce(async params => {
      expect(fetch).not.toHaveBeenCalled()
      started = await params.newSession?.()
    })

    // #when
    await runMention(message, makeBinding(), deps)

    // #then
    expect(fetch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({before: '50'}))
    expect(started).toEqual({
      title: 'login bug',
      context: expect.stringContaining('@Bo: the login is broken') as unknown,
      messageIds: ['2'],
    })
    expect(sentTo(channel)).toContain(NO_SAVED_SESSION_NOTICE)
  })

  it('has no history to read for the thread it has just opened', async () => {
    // #given
    const {deps, runMention} = await setup()

    // #when
    await runMention(makeMessage(), makeBinding(), deps)

    // #then
    expect(mockRunOpenCodeCoreV2.mock.calls[0]?.[0].newSession).toBeUndefined()
  })

  it('tells the agent about its sessions and where to copy the repository', async () => {
    // #given
    const {deps, runMention} = await setup()

    // #when
    await runMention(makeThreadMessage().message, makeBinding(), deps)

    // #then
    expect(mockRunOpenCodeCoreV2.mock.calls[0]?.[0].promptText).toContain('workspace guidance')
  })

  it('says in the thread that the conversation was compacted', async () => {
    // #given
    const {deps, runMention} = await setup()
    const {message, channel} = makeThreadMessage()
    mockRunOpenCodeCoreV2.mockImplementationOnce(async params => params.onCompacted?.())

    // #when
    await runMention(message, makeBinding(), deps)

    // #then
    expect(sentTo(channel).filter(content => content === COMPACTED_NOTICE)).toHaveLength(1)
  })

  it('says in the thread what the run reports while it is still going', async () => {
    // #given
    const {deps, runMention} = await setup()
    const {message, channel} = makeThreadMessage()
    mockRunOpenCodeCoreV2.mockImplementationOnce(async params => params.onNotice?.('A-NOTICE'))

    // #when
    await runMention(message, makeBinding(), deps)

    // #then
    expect(sentTo(channel)).toContain('A-NOTICE')
  })
  it('fails with a readable message when the conversation no longer fits the model', async () => {
    // #given
    const {deps, store, runMention} = await setup()
    const {message, channel} = makeThreadMessage()
    // The error class run.ts is given by the helpers' mock of the run core.
    const {RunCoreError} = await import('./run-core-shared.js')
    mockRunOpenCodeCoreV2.mockRejectedValueOnce(
      Object.assign(new RunCoreError('session-error', 'provider failure'), {conversationTooLong: true}),
    )

    // #when
    await runMention(message, makeBinding(), deps)

    // #then
    expect(sentTo(channel).filter(content => content.startsWith(SESSION_TOO_LONG_REPLY))).toHaveLength(1)
    expect(store.records().map(record => record.phase)).toEqual(['FAILED'])
  })
})
