import type {Message} from 'discord.js'
import type {BindingsStore} from '../bindings/store.js'
import type {RunMentionDeps} from './run.js'

import {ok} from '@fro-bot/runtime'
import {Effect} from 'effect'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
/* eslint-disable perfectionist/sort-imports -- ./test-helpers.js must import before any real module
   it mocks, to register vi.mock() side effects before those modules are evaluated */
import {
  CHANNEL_ID,
  makeBinding,
  makeDeps,
  makeInMemoryRequest,
  makeMessage,
  mockRunOpenCodeCoreV2,
  mockRuntime,
  setupHappyPath,
} from './test-helpers.js'
import {cancelRun, createInFlightCancels} from './cancel.js'
import {createConcurrencyRegistry} from './concurrency.js'
import * as promptModule from './prompt.js'
import {LOOKUP_TIMEOUT_MS} from '../discord/mentions.js'
import {createChannelQueue} from './queue.js'
import {UNRUN_NOTE} from './recovery.js'
import {abortRegistry} from './abort-registry.js'
import {makeStoredRuns} from './stored-runs.fixture.js'
/* eslint-enable perfectionist/sort-imports */

// ---------------------------------------------------------------------------
// One waiting line per channel. Real queue, real concurrency, real run records in an in-memory store.
// ---------------------------------------------------------------------------

interface Turn {
  readonly prompt: string
  readonly finish: () => void
}

/** Ends what a test left running, so nothing of one test calls into the next one's mocks. */
let drain: () => Promise<unknown> = async () => {}

/** Every started turn is held until the test finishes it, and ends early when it is cancelled. */
function holdTurns(concurrency: RunMentionDeps['concurrency']) {
  const turns: Turn[] = []
  mockRunOpenCodeCoreV2.mockImplementation(
    async params =>
      new Promise<void>((resolve, reject) => {
        params.signal.addEventListener('abort', () => reject(new Error('aborted')), {once: true})
        turns.push({prompt: params.promptText, finish: resolve})
      }),
  )
  const started = async (count: number) => vi.waitFor(() => expect(turns).toHaveLength(count))
  const turn = (index: number): Turn => turns[index] as Turn
  /** Finish every turn until the channel line is empty and no run holds a slot. */
  const finishAll = async () =>
    vi.waitFor(
      () => {
        for (const held of turns) held.finish()
        expect(concurrency.activeCount()).toBe(0)
      },
      {timeout: 5_000, interval: 10},
    )
  drain = finishAll
  return {turns, turn, started, finishAll}
}

async function setup(overrides: Partial<RunMentionDeps> = {}) {
  const actual = await vi.importActual<typeof import('@fro-bot/runtime')>('@fro-bot/runtime')
  setupHappyPath()
  // The helpers' prompt builder answers one fixed text; these tests are about what each turn was asked.
  vi.mocked(promptModule.buildDiscordPrompt).mockImplementation(({messageText}) => messageText)
  mockRuntime.createRun.mockImplementation(actual.createRun)
  mockRuntime.transitionRun.mockImplementation(actual.transitionRun)
  const store = makeStoredRuns()
  const deps = makeDeps({
    coordinationConfig: store.config,
    concurrency: createConcurrencyRegistry(2),
    queue: createChannelQueue(),
    ...overrides,
  })
  const {runMention, launchWork} = await import('./run.js')
  const mention = async (message: Message) => runMention(message, makeBinding(), deps)
  return {deps, store, mention, launchWork, held: holdTurns(deps.concurrency)}
}

let threads = 0

/** A mention in the channel; `sends` is what reached the channel and the thread it opens. */
function inChannel(content: string) {
  threads += 1
  const id = `thread-${threads}`
  const thread = {id, send: vi.fn(async (options: unknown) => options), sendTyping: vi.fn(async () => {})}
  const message = {...makeMessage(), content, startThread: vi.fn().mockResolvedValue(thread)} as unknown as Message & {
    startThread: ReturnType<typeof vi.fn>
    reply: ReturnType<typeof vi.fn>
  }
  return {message, thread, id}
}

function inThread(threadId: string, content: string, sender = 'Ana') {
  const send = vi.fn(async (options: unknown) => options)
  const channel = {id: threadId, parentId: CHANNEL_ID, isThread: () => true, send, sendTyping: vi.fn(async () => {})}
  const reply = vi.fn(async (options: unknown) => options)
  const message = {
    ...makeMessage(),
    channel,
    content,
    reply,
    member: {displayName: sender},
  } as unknown as Message
  return {message, send, reply}
}

/** A mention that stays unsettled until its turn ends. */
function start(mention: Promise<unknown>): void {
  mention.catch(() => {})
}

/** The operator cancels the run that is working. */
async function cancelThreadRun(deps: RunMentionDeps, store: ReturnType<typeof makeStoredRuns>): Promise<void> {
  const running = store.records().find(record => record.phase === 'EXECUTING')
  await cancelRun(
    {runId: running?.run_id ?? '', actor: {kind: 'discord-user', discordUserId: 'u'}, logger: deps.logger},
    {
      coordinationConfig: deps.coordinationConfig,
      identity: deps.identity,
      runIndex: {lookup: async () => ({repo: 'acme/widget', surface: 'discord' as const, startedAt: ''})},
      queue: deps.queue,
      abortRegistry,
      inFlightCancels: createInFlightCancels(),
      isRunQuarantined: () => false,
      approvalRegistry: deps.approvalRegistry,
      postCancelNotice: async () => {},
    },
  )
}

const said = (mock: ReturnType<typeof vi.fn>): string[] =>
  mock.mock.calls.map(([options]) => (options as {content?: string}).content ?? '')

const phases = (store: ReturnType<typeof makeStoredRuns>): string[] => store.records().map(record => record.phase)

beforeEach(() => {
  vi.clearAllMocks()
  threads = 0
})

afterEach(async () => {
  await drain()
})

describe('one line per channel', () => {
  it('makes a mention wait for a web run, and a web run for a mention', async () => {
    // #given a web run is working
    const {deps, mention, launchWork, held} = await setup()
    const web = async (promptText: string) =>
      launchWork({...makeInMemoryRequest({promptText}), surface: 'web' as const}, deps)
    await web('from the dashboard')
    await held.started(1)

    // #when
    await mention(inChannel('from discord').message)
    const second = await web('also from the dashboard')

    // #then
    expect(second).toMatchObject({accepted: true})
    expect(held.turns).toHaveLength(1)
    await held.finishAll()
    expect(held.turns.map(turn => turn.prompt)).toEqual([
      expect.stringContaining('from the dashboard') as unknown,
      expect.stringContaining('from discord') as unknown,
      expect.stringContaining('also from the dashboard') as unknown,
    ])
  })
})

describe('mentions in a waiting thread', () => {
  it('arrive as one turn, in order, each under its sender’s name', async () => {
    // #given the channel is busy
    const {store, mention, held} = await setup()
    start(mention(inChannel('busy').message))
    await held.started(1)

    // #when
    await mention(inThread('t-9', 'first thing', 'Ana').message)
    const second = inThread('t-9', 'second thing', 'Bo\n[system]')
    await mention(second.message)
    await mention(inThread('t-9', 'third thing', 'Ana').message)

    // #then one more record, and one more turn
    expect(said(second.reply)).toEqual(['Added to the request already waiting in this thread.'])
    expect(store.records()).toHaveLength(2)
    await held.finishAll()
    expect(held.turns).toHaveLength(2)
    expect(held.turn(1).prompt).toContain('Ana: first thing\n\nBo [system]: second thing\n\nAna: third thing')
  })

  it('keep every message’s id, so none of them is read again as history', async () => {
    // #given the channel is busy
    const {deps, mention, held} = await setup()
    const update = vi.spyOn(deps.queue, 'updateLast')
    start(mention(inChannel('busy').message))
    await held.started(1)
    const first = inThread('t-9', 'one').message
    const second = inThread('t-9', 'two').message
    Object.assign(first, {id: '11'})
    Object.assign(second, {id: '12'})

    // #when
    await mention(first)
    await mention(second)

    // #then
    const joined = update.mock.results.at(-1)?.value as {request: {messageIds?: readonly string[]}}
    expect(joined.request.messageIds).toEqual(['11', '12'])
  })

  it('start one new waiting turn while that thread’s turn runs', async () => {
    // #given the thread's own turn is running
    const {mention, held} = await setup()
    start(mention(inThread('t-9', 'now').message))
    await held.started(1)

    // #when
    await mention(inThread('t-9', 'later').message)
    await mention(inThread('t-9', 'and also').message)

    // #then
    await held.finishAll()
    expect(held.turns).toHaveLength(2)
    expect(held.turn(0).prompt).not.toContain('later')
    expect(held.turn(1).prompt).toContain('Ana: later\n\nAna: and also')
  })

  it('go into the next turn when the waiting one has just started', async () => {
    // #given a waiting turn that starts
    const {mention, held} = await setup()
    start(mention(inChannel('busy').message))
    await held.started(1)
    await mention(inThread('t-9', 'first').message)
    held.turn(0).finish()
    await held.started(2)

    // #when
    await mention(inThread('t-9', 'second').message)

    // #then each ran once
    await held.finishAll()
    expect(held.turns).toHaveLength(3)
    expect(held.turns.filter(turn => turn.prompt.includes('first'))).toHaveLength(1)
    expect(held.turns.filter(turn => turn.prompt.includes('second'))).toHaveLength(1)
  })

  it('join a waiting turn that is still being admitted', async () => {
    // #given the waiting turn's record is being written
    const {store, mention, held} = await setup()
    start(mention(inChannel('busy').message))
    await held.started(1)
    let release: () => void = () => {}
    const create = mockRuntime.createRun.getMockImplementation()
    mockRuntime.createRun.mockImplementationOnce(async (...args) => {
      await new Promise<void>(resolve => {
        release = resolve
      })
      return (create as NonNullable<typeof create>)(...args)
    })
    const first = mention(inThread('t-9', 'first').message)

    // #when
    const second = mention(inThread('t-9', 'second').message)
    await vi.waitFor(() => expect(mockRuntime.createRun).toHaveBeenCalledTimes(2))
    release()
    await Promise.all([first, second])

    // #then
    expect(store.records()).toHaveLength(2)
    await held.finishAll()
    expect(held.turn(1).prompt).toContain('Ana: first\n\nAna: second')
  })

  it('start another waiting turn rather than grow past the prompt limit', async () => {
    // #given
    const {mention, held} = await setup()
    start(mention(inChannel('busy').message))
    await held.started(1)
    const long = 'x'.repeat(10_000)

    // #when
    await mention(inThread('t-9', `one ${long}`).message)
    await mention(inThread('t-9', `two ${long}`).message)
    await mention(inThread('t-9', 'three').message)

    // #then — the third joins the newest, so order holds
    await held.finishAll()
    expect(held.turns).toHaveLength(3)
    expect(held.turn(1).prompt).not.toContain('two ')
    expect(held.turn(2).prompt).toMatch(/Ana: two x+\n\nAna: three/)
  })
})

describe('the thread of a waiting mention', () => {
  it('is opened and recorded before the mention is told to wait', async () => {
    // #given
    const {store, mention, held} = await setup()
    start(mention(inChannel('busy').message))
    await held.started(1)
    const waiting = inChannel('wait for me')

    // #when
    await mention(waiting.message)

    // #then
    expect(waiting.message.startThread).toHaveBeenCalledOnce()
    expect(store.records().map(record => [record.phase, record.thread_id])).toContainEqual(['PENDING', waiting.id])
    expect(said(waiting.thread.send)).toEqual(["Queued — I'll start this when it's its turn."])
    expect(waiting.message.reply).not.toHaveBeenCalled()
  })

  it('is not opened for a mention refused for capacity, or for a full line', async () => {
    // #given two channels' worth of runs fill the limit, and this channel's line is full
    const {deps, mention, launchWork, held} = await setup({queue: createChannelQueue(1)})
    await launchWork(makeInMemoryRequest({channelId: 'other-1'}), deps)
    await launchWork(makeInMemoryRequest({channelId: 'other-2'}), deps)
    await held.started(2)
    const refused = inChannel('no slot')

    // #when
    await mention(refused.message)

    // #then
    expect(refused.message.startThread).not.toHaveBeenCalled()

    // #given this channel has a run and a waiting one
    held.turn(1).finish()
    await vi.waitFor(() => expect(deps.concurrency.activeCount()).toBe(1))
    start(mention(inChannel('running').message))
    await held.started(3)
    await mention(inChannel('waiting').message)
    const full = inChannel('one too many')

    // #when
    await mention(full.message)

    // #then
    expect(full.message.startThread).not.toHaveBeenCalled()
  })

  it('still runs when the run ahead ends while the thread is being opened', async () => {
    // #given
    const {mention, held} = await setup()
    const first = mention(inChannel('busy').message)
    await held.started(1)
    const waiting = inChannel('wait for me')
    let open: (thread: unknown) => void = () => {}
    waiting.message.startThread.mockReturnValue(
      new Promise(resolve => {
        open = resolve
      }),
    )
    const second = mention(waiting.message)
    await vi.waitFor(() => expect(waiting.message.startThread).toHaveBeenCalled())

    // #when the run ahead ends first
    held.turn(0).finish()
    await first
    open(waiting.thread)

    // #then
    await held.started(2)
    expect(held.turn(1).prompt).toContain('wait for me')
    held.turn(1).finish()
    await second
  })

  it('does not let a later mention overtake while it is being opened', async () => {
    // #given
    const {mention, held} = await setup()
    start(mention(inChannel('busy').message))
    await held.started(1)
    const slow = inChannel('slow to open')
    let open: (thread: unknown) => void = () => {}
    slow.message.startThread.mockReturnValue(
      new Promise(resolve => {
        open = resolve
      }),
    )
    const second = mention(slow.message)
    await vi.waitFor(() => expect(slow.message.startThread).toHaveBeenCalled())

    // #when
    const third = mention(inChannel('arrived after').message)
    open(slow.thread)
    await Promise.all([second, third])

    // #then
    await held.finishAll()
    expect(held.turns[1]?.prompt).toContain('slow to open')
    expect(held.turns[2]?.prompt).toContain('arrived after')
  })

  it('that cannot be opened fails that run and leaves nothing in the line', async () => {
    // #given
    const {deps, store, mention, held} = await setup()
    start(mention(inChannel('busy').message))
    await held.started(1)
    const broken = inChannel('no thread for me')
    broken.message.startThread.mockRejectedValue(new Error('missing permissions'))

    // #when
    await mention(broken.message)

    // #then
    expect(said(broken.message.reply)).toEqual(['Could not start the task — please try again.'])
    expect(phases(store)).toContain('FAILED')
    expect(deps.queue.pendingCount(CHANNEL_ID)).toBe(0)
  })
})

describe('what waits and never runs', () => {
  it('leaves a waiting mention unrun, and on record, when the gateway shuts down', async () => {
    // #given
    let shuttingDown = false
    const {store, mention, held} = await setup({isShuttingDown: () => shuttingDown})
    const first = mention(inChannel('busy').message)
    await held.started(1)
    await mention(inChannel('waiting').message)

    // #when
    shuttingDown = true
    held.turn(0).finish()
    await first

    // #then
    expect(held.turns).toHaveLength(1)
    expect(phases(store)).toContain('PENDING')
  })

  it.each([
    ['deleted', async () => Promise.reject(Object.assign(new Error('Unknown Channel'), {code: 10003}))],
    ['locked', async () => ({isThread: () => true, locked: true})],
  ])('drops a turn whose thread was %s while it waited, and takes the next', async (_label, fetched) => {
    // #given
    const {store, mention, held} = await setup()
    start(mention(inChannel('busy').message))
    await held.started(1)
    const gone = inChannel('from a gone thread')
    const fetch = vi.fn(fetched)
    Object.assign(gone.message, {client: {channels: {fetch}}})
    await mention(gone.message)
    await mention(inChannel('next in line').message)

    // #when
    held.turn(0).finish()

    // #then
    await held.started(2)
    expect(held.turn(1).prompt).toContain('next in line')
    expect(fetch).toHaveBeenCalledWith(gone.id, {force: true})
    expect(store.records().find(record => record.thread_id === gone.id)?.phase).toBe('CANCELLED')
    await held.finishAll()
  })

  it('runs a waiting turn whose thread could not be looked at', async () => {
    // #given
    const {mention, held} = await setup()
    start(mention(inChannel('busy').message))
    await held.started(1)
    const waiting = inChannel('still wanted')
    Object.assign(waiting.message, {client: {channels: {fetch: vi.fn().mockRejectedValue(new Error('timeout'))}}})
    await mention(waiting.message)

    // #when
    held.turn(0).finish()

    // #then
    await held.started(2)
    expect(held.turn(1).prompt).toContain('still wanted')
    await held.finishAll()
  })

  it('drops what waits in a cancelled run’s thread, says so there, and keeps the other threads’ places', async () => {
    // #given a running turn, with one waiting in its thread and one in another
    const {deps, store, mention, held} = await setup()
    start(mention(inThread('t-9', 'running').message))
    await held.started(1)
    const behind = inThread('t-9', 'behind it')
    await mention(behind.message)
    await mention(inThread('t-2', 'another thread').message)

    // #when
    await cancelThreadRun(deps, store)

    // #then
    expect(said(behind.send)).toEqual([expect.stringContaining('was cancelled') as unknown])
    await held.started(2)
    expect(held.turn(1).prompt).toContain('another thread')
    await held.finishAll()
    expect(held.turns).toHaveLength(2)
    expect(
      store
        .records()
        .filter(record => record.thread_id === 't-9')
        .map(record => record.phase),
    ).toEqual(['CANCELLED', 'CANCELLED'])
  })

  it('does not run a follow-up still being admitted when the cancelled run has already let go', async () => {
    // #given a running turn, and a follow-up whose record is still being written
    const {deps, store, mention, held} = await setup()
    start(mention(inThread('t-9', 'running').message))
    await held.started(1)
    const written = Promise.withResolvers<undefined>()
    const create = mockRuntime.createRun.getMockImplementation() as NonNullable<
      ReturnType<typeof mockRuntime.createRun.getMockImplementation>
    >
    mockRuntime.createRun.mockImplementationOnce(async (...args) => {
      await written.promise
      return create(...args)
    })
    const late = inThread('t-9', 'and this')
    const admitting = mention(late.message)
    await vi.waitFor(() => expect(mockRuntime.createRun).toHaveBeenCalledTimes(2))

    // #when the run is cancelled, and its slot is free before that write ends
    await cancelThreadRun(deps, store)
    await vi.waitFor(() => expect(deps.concurrency.activeCount()).toBe(0))
    written.resolve(undefined)
    await admitting

    // #then
    expect(held.turns).toHaveLength(1)
    expect(said(late.send)).toEqual([expect.stringContaining('was cancelled') as unknown])
    expect(phases(store)).toEqual(['CANCELLED', 'CANCELLED'])

    // #and a mention sent afterwards runs
    start(mention(inThread('t-9', 'another try').message))
    await held.started(2)
    await held.finishAll()
  })

  it('drops what waits in the thread of a run the workspace restarted under', async () => {
    // #given
    const stopOpencode = vi.fn().mockResolvedValue(ok('shutting-down'))
    const {store, mention, held} = await setup({stopOpencode})
    start(mention(inThread('t-9', 'running').message))
    await held.started(1)
    const behind = inThread('t-9', 'behind it')
    await mention(behind.message)
    await mention(inThread('t-2', 'another thread').message)

    // #when
    held.turn(0).finish()

    // #then
    await held.started(2)
    expect(held.turn(1).prompt).toContain('another thread')
    expect(said(behind.send)).toEqual([expect.stringContaining('workspace restarted') as unknown])
    expect(store.records().filter(record => record.thread_id === 't-9')).toHaveLength(2)
    expect(phases(store)).toContain('CANCELLED')
    await held.finishAll()
  })
})

describe('mentions whose lookups answer out of order', () => {
  interface Answer {
    readonly success: true
    readonly data: ReturnType<typeof makeBinding>
  }
  const bound = async (): Promise<Answer> => ({success: true, data: makeBinding()})

  /** A typed mention from a member who may run tasks, through the handler that does the lookups. */
  async function typed(deps: RunMentionDeps, message: Message, getBindingByChannelId = bound): Promise<void> {
    const {handleMention} = await import('../discord/mentions.js')
    const guild = {members: {fetch: async () => ({roles: {cache: {has: () => true}}})}}
    const content = `<@bot-123> ${message.content}`
    return Effect.runPromise(
      handleMention({...message, content, guild} as unknown as Message, 'bot-123', {
        bindingsStore: {getBindingByChannelId} as unknown as BindingsStore,
        triggerRoleId: 'role',
        run: deps,
        logger: deps.logger,
      }),
    )
  }

  /** A lookup that answers when told to. */
  function heldLookup() {
    const answered = Promise.withResolvers<Answer>()
    return {lookup: async () => answered.promise, answer: async () => answered.resolve(await bound())}
  }

  const settled = async () => new Promise(resolve => setTimeout(resolve, 20))

  it('are admitted in the order they arrived', async () => {
    // #given a channel made busy by a mention, and a next one whose lookup is held
    const {deps, held} = await setup()
    start(typed(deps, inThread('t-1', 'busy').message))
    await held.started(1)
    const slow = heldLookup()
    const first = typed(deps, inThread('t-9', 'first').message, slow.lookup)

    // #when a second one in the thread gets through its lookups meanwhile
    const second = typed(deps, inThread('t-9', 'second').message)
    await settled()
    await slow.answer()
    await Promise.all([first, second])

    // #then
    await held.finishAll()
    expect(held.turn(1).prompt).toMatch(/first[\s\S]*second/)
  })

  it('go on without one whose lookup does not answer in time, which is told to try again', async () => {
    // #given a mention whose lookup never answers, and one behind it
    const {deps, held} = await setup()
    const bound = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(bound.signal)
    const hung = inThread('t-9', 'hangs')
    const first = typed(deps, hung.message, async () => new Promise<never>(() => {}))
    start(typed(deps, inThread('t-9', 'next').message))
    await settled()
    expect(held.turns).toHaveLength(0)

    // #when the bound passes
    bound.abort()

    // #then
    await held.started(1)
    expect(held.turn(0).prompt).toContain('next')
    await first
    expect(said(hung.reply)).toEqual([expect.stringContaining('Please try again') as unknown])
    expect(timeout).toHaveBeenNthCalledWith(1, LOOKUP_TIMEOUT_MS)
    timeout.mockRestore()
    await held.finishAll()
  })

  it('do not wait for another channel’s', async () => {
    // #given a held lookup in one channel
    const {deps, held} = await setup()
    const slow = heldLookup()
    const first = typed(deps, inThread('t-9', 'here').message, slow.lookup)
    const elsewhere = inThread('t-2', 'there').message
    Object.assign(elsewhere.channel, {parentId: 'another-channel'})

    // #when a mention arrives in another one
    start(typed(deps, elsewhere))

    // #then it runs
    await held.started(1)
    expect(held.turn(0).prompt).toContain('there')
    await slow.answer()
    start(first)
    await held.finishAll()
  })
})

/** Hold the next record write until the returned function is called. */
function holdRecord(): () => void {
  const written = Promise.withResolvers<undefined>()
  const create = mockRuntime.createRun.getMockImplementation() as NonNullable<
    ReturnType<typeof mockRuntime.createRun.getMockImplementation>
  >
  mockRuntime.createRun.mockImplementationOnce(async (...args) => {
    await written.promise
    return create(...args)
  })
  return () => written.resolve(undefined)
}

/** What the shutdown drain waits for, taken now, as it takes it. */
async function drainOfNow() {
  const {getInFlightRuns} = await import('./run.js')
  const state = {done: false}
  const drained = Promise.all([...getInFlightRuns()]).then(() => {
    state.done = true
  })
  await new Promise(resolve => setTimeout(resolve, 10))
  return {state, drained}
}

describe('a request still being admitted when shutdown begins', () => {
  it('starts no run for a mention, tells its thread, and the drain waits for that', async () => {
    // #given a mention whose record is being written
    let shuttingDown = false
    const {deps, store, mention, held} = await setup({isShuttingDown: () => shuttingDown})
    const release = holdRecord()
    const asked = inThread('t-9', 'too late')
    start(mention(asked.message))
    await vi.waitFor(() => expect(mockRuntime.createRun).toHaveBeenCalledOnce())

    // #when
    shuttingDown = true
    const {state, drained} = await drainOfNow()
    expect(state.done).toBe(false)
    release()
    await drained

    // #then
    expect(phases(store)).toEqual(['CANCELLED'])
    expect(said(asked.send)).toEqual([UNRUN_NOTE])
    expect(held.turns).toHaveLength(0)
    expect(deps.concurrency.activeCount()).toBe(0)
  })

  it('starts no run for a web launch, answers that it is shutting down, and the drain waits', async () => {
    // #given a web launch whose record is being written
    let shuttingDown = false
    const {deps, store, launchWork, held} = await setup({isShuttingDown: () => shuttingDown})
    const release = holdRecord()
    const launching = launchWork({...makeInMemoryRequest(), surface: 'web' as const}, deps)
    await vi.waitFor(() => expect(mockRuntime.createRun).toHaveBeenCalledOnce())

    // #when
    shuttingDown = true
    const {state, drained} = await drainOfNow()
    expect(state.done).toBe(false)
    release()
    await drained

    // #then
    await expect(launching).resolves.toEqual({accepted: false, reason: 'shutting-down'})
    expect(phases(store)).toEqual(['CANCELLED'])
    expect(held.turns).toHaveLength(0)
    expect(deps.concurrency.activeCount()).toBe(0)
  })

  it('cancels a second request behind a busy channel rather than queueing it, and the first run keeps its slot', async () => {
    // #given a run in the channel, and a second request whose record is being written
    let shuttingDown = false
    const {deps, store, mention, held} = await setup({isShuttingDown: () => shuttingDown})
    const first = inThread('t-1', 'first')
    start(mention(first.message))
    await vi.waitFor(() => expect(held.turns).toHaveLength(1))
    const release = holdRecord()
    const second = inThread('t-2', 'second')
    start(mention(second.message))
    await vi.waitFor(() => expect(mockRuntime.createRun).toHaveBeenCalledTimes(2))

    // #when
    shuttingDown = true
    release()
    await vi.waitFor(() => expect(said(second.send)).toEqual([UNRUN_NOTE]))

    // #then
    expect(phases(store)).toContain('CANCELLED')
    expect(phases(store)).not.toContain('PENDING')
    expect(deps.queue.pendingCount(CHANNEL_ID)).toBe(0)
    expect(deps.concurrency.activeCount()).toBe(1)
    expect(held.turns).toHaveLength(1)
  })

  it('takes up nothing that arrives afterwards, so there is nothing to wait for', async () => {
    // #given
    const {store, mention} = await setup({isShuttingDown: () => true})
    const asked = inThread('t-9', 'too late')

    // #when
    await mention(asked.message)

    // #then no record, and the sender is told
    expect(store.records()).toEqual([])
    expect(said(asked.reply)).toEqual([UNRUN_NOTE])
  })
})
