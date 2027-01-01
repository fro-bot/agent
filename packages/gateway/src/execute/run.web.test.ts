import type {RunState} from '@fro-bot/runtime'
import type {Message} from 'discord.js'
import type {WebTurnInput} from '../discord/web-threads.js'
import type {RunStatusProjection} from '../redaction/surface-gate.js'
import type {ObservationFrame, RunObservationManager} from '../web/sse/manager.js'
import type {RunMentionDeps} from './run.js'

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
/* eslint-disable perfectionist/sort-imports -- ./test-helpers.js must import before any real module
   it mocks, to register vi.mock() side effects before those modules are evaluated */
import {
  CHANNEL_ID,
  makeBinding,
  makeDeps,
  makeMessage,
  mockRunOpenCodeCoreV2,
  mockRuntime,
  setupHappyPath,
} from './test-helpers.js'
import {cancelRun, createInFlightCancels} from './cancel.js'
import {createConcurrencyRegistry} from './concurrency.js'
import * as promptModule from './prompt.js'
import {makeFakeDiscord, snowflakeAt} from '../discord/test-helpers.js'
import {NO_SAVED_SESSION_NOTICE, NOT_STARTED_REPLY} from '../discord/thread-history.js'
import {createWebThreads} from '../discord/web-threads.js'
import {createRunObservationManager} from '../web/sse/manager.js'
import {createChannelQueue} from './queue.js'
import {UNRUN_NOTE} from './recovery.js'
import {abortRegistry} from './abort-registry.js'
import {makeStoredRuns} from './stored-runs.fixture.js'
import {mirrorNotice} from './web-mirror.js'
/* eslint-enable perfectionist/sort-imports */

// ---------------------------------------------------------------------------
// Turns asked for on the web: real thread request, real line, real run records; the OpenCode loop is held.
// ---------------------------------------------------------------------------

let drain: () => Promise<unknown> = async () => {}

async function setup(
  options: {
    cap?: number
    isShuttingDown?: () => boolean
    /** Also told everything, in order. */
    manager?: RunObservationManager
    update?: RunMentionDeps['update']
  } = {},
) {
  const actual = await vi.importActual<typeof import('@fro-bot/runtime')>('@fro-bot/runtime')
  setupHappyPath()
  vi.mocked(promptModule.buildDiscordPrompt).mockImplementation(({messageText}) => messageText)
  mockRuntime.createRun.mockImplementation(actual.createRun)
  mockRuntime.transitionRun.mockImplementation(actual.transitionRun)

  /** What a web subscriber of each run would see, in order. */
  const seen: string[] = []
  const finals = new Map<string, string>()
  /** Every output frame, in order. */
  const frames: {runId: string; text: string; final: boolean}[] = []
  const observeRunOutput = (runId: string, text: string, output?: {final?: boolean}) => {
    frames.push({runId, text, final: output?.final === true})
    options.manager?.observeOutput(runId, text, output)
    if (output?.final !== true) return
    finals.set(runId, text)
    seen.push(`output ${runId}`)
  }
  const runObserver = {
    observe: async (state: RunState) => {
      seen.push(`${state.phase} ${state.run_id}`)
      await options.manager?.observe(state)
    },
  }

  const turns: {prompt: string; finish: () => void}[] = []
  /** What each turn that started a session from its thread was given to start with. */
  const histories: (string | null)[] = []
  mockRunOpenCodeCoreV2.mockImplementation(async params => {
    if (params.newSession !== undefined) histories.push((await params.newSession()).context)
    return new Promise<void>((resolve, reject) => {
      params.signal.addEventListener('abort', () => reject(new Error('aborted')), {once: true})
      let finished = false
      turns.push({
        prompt: params.promptText,
        finish: () => {
          if (finished) return
          finished = true
          params.sink.append(`answer ${turns.length}`)
          resolve()
        },
      })
    })
  })

  const store = makeStoredRuns()
  const deps = makeDeps({
    coordinationConfig: store.config,
    concurrency: createConcurrencyRegistry(options.cap ?? 2),
    ...(options.isShuttingDown === undefined ? {} : {isShuttingDown: options.isShuttingDown}),
    ...(options.update === undefined ? {} : {update: options.update}),
    queue: createChannelQueue(),
    // The fake Discord's bot.
    botUserId: 'bot',
    observeRunOutput,
    runObserver,
    runIndex: {register: vi.fn(), lookup: async () => undefined} as unknown as RunMentionDeps['runIndex'],
  })
  const discord = makeFakeDiscord(CHANNEL_ID)
  const webThreads = createWebThreads(discord.client, deps)
  const {launchWork, runMention} = await import('./run.js')

  /** A mention in one of the fake Discord's threads. Settles when its turn is admitted and, if started, over. */
  const mention = async (content: string, thread: ReturnType<typeof discord.addThread>, binding = makeBinding()) => {
    const message = {
      ...makeMessage(),
      id: snowflakeAt(100),
      channel: thread,
      client: discord.client,
      content,
      member: {displayName: 'Ana'},
    } as unknown as Message
    return runMention(message, binding, deps)
  }

  let launches = 0
  const launch = async (prompt: string, threadId?: string, on = {threads: webThreads, binding: makeBinding()}) => {
    const runId = `web-run-${++launches}`
    const turn = await on.threads.openTurn({
      binding: on.binding,
      threadId,
      prompt,
      runId,
      operator: {kind: 'web-operator', githubUserId: 1, login: 'octocat', sessionCorrelationId: 's'},
    } satisfies WebTurnInput)
    if (turn.kind !== 'ready') throw new Error(turn.kind)
    const admission = await launchWork(turn.request, deps)
    return {admission, runId, threadId: turn.threadId() ?? ''}
  }

  const started = async (count: number) => vi.waitFor(() => expect(turns).toHaveLength(count))
  const finishAll = async () =>
    vi.waitFor(
      () => {
        for (const turn of turns) turn.finish()
        expect(deps.concurrency.activeCount()).toBe(0)
      },
      {timeout: 5_000, interval: 10},
    )
  drain = finishAll
  /** Another bound channel on the same gateway. */
  const otherChannel = () => {
    const other = makeFakeDiscord('channel-2')
    return {threads: createWebThreads(other.client, deps), binding: {...makeBinding(), channelId: 'channel-2'}}
  }
  return {
    deps,
    store,
    discord,
    otherChannel,
    launch,
    mention,
    turns,
    histories,
    started,
    finishAll,
    seen,
    finals,
    frames,
  }
}

async function cancel(deps: RunMentionDeps, runId: string): Promise<void> {
  await cancelRun(
    {runId, actor: {kind: 'discord-user', discordUserId: 'u'}, logger: deps.logger},
    {
      coordinationConfig: deps.coordinationConfig,
      identity: deps.identity,
      runIndex: {lookup: async () => ({repo: 'acme/widget', surface: 'web' as const, startedAt: ''})},
      queue: deps.queue,
      abortRegistry,
      inFlightCancels: createInFlightCancels(),
      isRunQuarantined: () => false,
      approvalRegistry: deps.approvalRegistry,
      postCancelNotice: async () => {},
      runObserver: deps.runObserver,
    },
  )
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(async () => {
  await drain()
})

describe('a turn asked for on the web', () => {
  it('records its thread, and ends the stream with the answer before the run is terminal', async () => {
    // #given
    const {store, launch, turns, started, finishAll, seen, finals} = await setup()

    // #when
    const {runId, threadId} = await launch('do it')
    await started(1)
    await finishAll()
    await vi.waitFor(() => expect(seen).toContain(`COMPLETED ${runId}`))

    // #then
    expect(turns[0]?.prompt).toContain('do it')
    expect(store.records()).toMatchObject([{run_id: runId, thread_id: threadId, surface: 'web'}])
    expect(finals.get(runId)).toContain('answer 1')
    expect(seen.indexOf(`output ${runId}`)).toBeLessThan(seen.indexOf(`COMPLETED ${runId}`))
  })

  it('tells the thread and the stream that it waits', async () => {
    // #given the channel is busy
    const {discord, launch, started, finishAll, finals} = await setup()
    await launch('first')
    await started(1)

    // #when
    const second = await launch('second')
    await finishAll()
    await vi.waitFor(() => expect(finals.get(second.runId)).toBeDefined())

    // #then
    expect(finals.get(second.runId)).toMatch(/^Queued/)
    expect(discord.threads.get(second.threadId)?.sent).toEqual([
      expect.stringContaining('second') as unknown,
      expect.stringMatching(/^Queued/) as unknown,
    ])
  })

  it('joins the turn waiting in its thread, and shows that turn', async () => {
    // #given a second turn waits in a thread
    const {discord, launch, turns, started, finishAll, finals} = await setup()
    await launch('busy')
    await started(1)
    const waiting = await launch('first thing')

    // #when
    const joined = await launch('and this', waiting.threadId)

    // #then one turn, under the id already waiting
    expect(joined.admission).toEqual({accepted: true, runId: waiting.runId})
    expect(discord.threads.size).toBe(2)
    await finishAll()
    expect(turns).toHaveLength(2)
    expect(turns[1]?.prompt).toContain('octocat: first thing\n\noctocat: and this')
    await vi.waitFor(() => expect(finals.get(waiting.runId)).toContain('answer'))
  })

  it('tells the stream that it was dropped before the run is closed', async () => {
    // #given a turn waits behind the one working in its thread
    const {deps, launch, started, seen, finals} = await setup()
    const running = await launch('busy')
    await started(1)
    const waiting = await launch('next', running.threadId)

    // #when
    await cancel(deps, running.runId)

    // #then
    await vi.waitFor(() => expect(seen).toContain(`CANCELLED ${waiting.runId}`))
    expect(finals.get(waiting.runId)).toMatch(/not run/i)
    expect(seen.indexOf(`output ${waiting.runId}`)).toBeLessThan(seen.indexOf(`CANCELLED ${waiting.runId}`))
  })
})

describe('a turn asked for in Discord', () => {
  it('streams its text from the start, and ends the stream before the run is terminal', async () => {
    // #given
    const {discord, store, mention, started, turns, finishAll, seen, finals, frames} = await setup()

    // #when
    const mentioned = mention('do it', discord.addThread())
    await started(1)
    turns[0]?.finish()
    await mentioned
    await finishAll()
    const runId = store.records()[0]?.run_id ?? ''
    await vi.waitFor(() => expect(seen).toContain(`COMPLETED ${runId}`))

    // #then
    const deltas = frames.filter(frame => !frame.final).map(frame => frame.text)
    expect(frames.filter(frame => frame.final)).toEqual([{runId, text: deltas.join(''), final: true}])
    expect(finals.get(runId)).toContain('answer 1')
    expect(seen.indexOf(`output ${runId}`)).toBeLessThan(seen.indexOf(`COMPLETED ${runId}`))
  })

  it('shows what its thread is told while it waits', async () => {
    // #given the channel is busy
    const {discord, store, launch, mention, started, finishAll, finals} = await setup()
    await launch('busy')
    await started(1)

    // #when
    await mention('do it', discord.addThread())
    await finishAll()
    const runId = store.records()[1]?.run_id ?? ''

    // #then
    await vi.waitFor(() => expect(finals.get(runId)).toMatch(/^Queued[\s\S]*answer 2/))
  })

  it('is shown once when a web launch joins it while it waits', async () => {
    // #given a mention waits in its thread
    const {discord, store, launch, mention, started, finishAll, frames, seen} = await setup()
    const thread = discord.addThread()
    await launch('busy')
    await started(1)
    await mention('first thing', thread)
    const runId = store.records()[1]?.run_id ?? ''

    // #when
    const joined = await launch('and this', thread.id)
    await finishAll()
    await vi.waitFor(() => expect(seen).toContain(`COMPLETED ${runId}`))

    // #then the waiting turn's stream has everything, each part once
    expect(joined.admission).toEqual({accepted: true, runId})
    const own = frames.filter(frame => frame.runId === runId)
    const deltas = own.filter(frame => !frame.final).map(frame => frame.text)
    expect(own.filter(frame => frame.final)).toEqual([{runId, text: deltas.join(''), final: true}])
    expect(deltas.join('').match(/Queued|Added to the request|answer 2/g)).toEqual([
      'Queued',
      'Added to the request',
      'answer 2',
    ])
    expect(new Set(frames.map(frame => frame.runId))).toEqual(new Set(store.records().map(record => record.run_id)))
  })
})

const runIdsOf = (frames: readonly {readonly runId: string}[]) => [...new Set(frames.map(frame => frame.runId))]

/** Everything published for `runId`, in order: its output frames and its states. */
const publishedFor = (seen: readonly string[], runId: string) =>
  seen.filter(line => line.endsWith(runId)).map(line => line.slice(0, -runId.length - 1))

function makeManager() {
  return createRunObservationManager({
    projectBase: async (state): Promise<RunStatusProjection> => ({
      kind: 'projected',
      repoKey: {databaseId: 1, nodeId: 'R_1'},
      status: {
        runId: state.run_id,
        entityRef: state.entity_ref,
        surface: state.surface,
        phase: state.phase,
        status: state.phase === 'CANCELLED' ? 'cancelled' : 'queued',
        startedAt: state.started_at,
        stale: false,
      },
    }),
    waiting: {hasPendingApproval: () => false, hasPendingQuestion: () => false},
    isRepoDenied: () => false,
    logger: {debug: () => {}, info: () => {}, warn: () => {}, error: () => {}},
    setInterval: (cb, ms) => setInterval(cb, ms),
    clearInterval: id => clearInterval(id),
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: id => clearTimeout(id),
    now: () => Date.now(),
  })
}

function watch(manager: RunObservationManager, runId: string) {
  const frames: ObservationFrame[] = []
  manager.subscribe(runId, {
    onEvent: frame => {
      frames.push(frame)
    },
    onClose: () => {},
  })
  /** The final output frames and the statuses, in the order they arrived. */
  return () =>
    frames.flatMap(frame => {
      if (frame.type === 'status') return [frame.data.status]
      return frame.type === 'output' && frame.data.final ? ['final'] : []
    })
}

describe('what is published of a turn, by run id', () => {
  it('shows a second mention that joins on the waiting turn, and nothing under its own id', async () => {
    // #given a mention waits in its thread
    const {discord, store, launch, mention, started, finishAll, frames} = await setup()
    const thread = discord.addThread()
    await launch('busy')
    await started(1)
    await mention('first thing', thread)

    // #when
    await mention('and this', thread)
    await finishAll()

    // #then
    const ids = store.records().map(record => record.run_id)
    expect(ids).toHaveLength(2)
    expect(new Set(runIdsOf(frames))).toEqual(new Set(ids))
    const final = frames.find(frame => frame.runId === ids[1] && frame.final)
    expect(final?.text.match(/Added to the request/g)).toHaveLength(1)
  })

  it('publishes nothing of a mention refused for capacity', async () => {
    // #given the only slot is taken by another channel
    const {discord, store, deps, mention, frames} = await setup({cap: 1})
    deps.concurrency.tryAcquire('another-channel')
    const thread = discord.addThread()

    // #when
    await mention('do it', thread)
    deps.concurrency.release('another-channel')

    // #then
    expect(store.records()).toEqual([])
    expect(frames).toEqual([])
  })

  it('ends a cancelled waiting turn with one final frame before its status, live and on replay', async () => {
    // #given a turn waits behind another, with a subscriber
    const manager = makeManager()
    const {deps, discord, store, launch, mention, started, frames, seen} = await setup({manager})
    await launch('busy')
    await started(1)
    await mention('do it', discord.addThread())
    const waiting = store.records()[1]?.run_id
    const live = watch(manager, waiting ?? '')
    await vi.waitFor(() => expect(live()).toEqual(['queued']))

    // #when
    await cancel(deps, waiting ?? '')
    await vi.waitFor(() => expect(live()).toContain('cancelled'))

    // #then
    expect(live()).toEqual(['queued', 'final', 'cancelled'])
    const replay = watch(manager, waiting ?? '')
    await vi.waitFor(() => expect(replay()).toEqual(['final', 'cancelled']))
    expect(publishedFor(seen, waiting ?? '').slice(-2)).toEqual(['output', 'CANCELLED'])
    expect(frames.find(frame => frame.final)?.text).toMatch(/^Queued[\s\S]*Run cancelled by <@u>/)
    expect(runIdsOf(frames)).toEqual([waiting])
    manager.shutdown()
  })

  it('ends a run cancelled while it prepares once: one final frame, one status, and both on replay', async () => {
    // #given a run on a slot, past admission and not yet streaming
    const checkout = Promise.withResolvers<never>()
    const update = vi.fn(async () => checkout.promise)
    const manager = makeManager()
    const {deps, discord, store, mention, frames, seen} = await setup({update, manager})
    const mentioned = mention('do it', discord.addThread())
    await vi.waitFor(() => expect(update).toHaveBeenCalled())
    const runId = store.records()[0]?.run_id ?? ''

    // #when its preparation fails after the cancel, and its own end finds the run cancelled
    await cancel(deps, runId)
    checkout.reject(new Error('stopped'))
    await mentioned
    await vi.waitFor(() => expect(deps.concurrency.activeCount()).toBe(0))
    await vi.waitFor(() => expect(seen.filter(line => line === `CANCELLED ${runId}`)).toHaveLength(2))

    // #then
    const replay = watch(manager, runId)
    await vi.waitFor(() => expect(replay()).toContain('cancelled'))
    expect(replay()).toEqual(['final', 'cancelled'])
    manager.shutdown()
    expect(frames.filter(frame => frame.final)).toHaveLength(1)
    expect(publishedFor(seen, runId).indexOf('output')).toBeLessThan(publishedFor(seen, runId).indexOf('CANCELLED'))
    expect(runIdsOf(frames)).toEqual([runId])
  })

  it('lets go of a cancelled waiting turn whose record cannot be written', async () => {
    // #given a turn waits, and the store takes no more writes
    const {deps, discord, store, launch, mention, started, frames} = await setup()
    await launch('busy')
    await started(1)
    await mention('do it', discord.addThread())
    const waiting = store.records()[1]?.run_id ?? ''
    mockRuntime.transitionRun.mockResolvedValue({success: false, error: new Error('store down')})

    // #when
    await cancel(deps, waiting)
    const published = frames.length
    mirrorNotice(waiting, 'later')

    // #then
    expect(frames).toHaveLength(published)
    const actual = await vi.importActual<typeof import('@fro-bot/runtime')>('@fro-bot/runtime')
    mockRuntime.transitionRun.mockImplementation(actual.transitionRun)
  })

  it.each([
    {failure: 'its thread cannot be opened', notice: /Could not start the task/},
    {failure: 'the line is full once it has its record', notice: /The queue is full/},
  ])('tells the stream of a run that failed because $failure, before the status', async ({notice}) => {
    // #given
    const {deps, store, launch, started, frames, seen} = await setup()
    const queueFull = notice.source.includes('queue')
    if (queueFull) {
      await launch('busy')
      await started(1)
      vi.spyOn(deps.queue, 'enqueue').mockReturnValue('full')
    }
    const message = {
      ...makeMessage(),
      content: 'do it',
      startThread: vi.fn(async () => {
        if (queueFull) return {id: 'thread-x', send: vi.fn(), sendTyping: vi.fn()}
        throw new Error('Missing Permissions')
      }),
    } as unknown as Message

    // #when
    const {runMention} = await import('./run.js')
    await runMention(message, makeBinding(), deps)

    // #then
    const failed = store.records().find(record => record.phase === 'FAILED')?.run_id ?? ''
    await vi.waitFor(() => expect(seen).toContain(`FAILED ${failed}`))
    expect(publishedFor(seen, failed).slice(-2)).toEqual(['output', 'FAILED'])
    expect(frames.filter(frame => frame.runId === failed && frame.final)).toEqual([
      {runId: failed, text: expect.stringMatching(notice) as unknown, final: true},
    ])
    expect(runIdsOf(frames)).toEqual([failed])
  })
})

/** A send the test lets through when it likes. */
function holdSend(thread: {send: (options: {content?: string}) => Promise<unknown>}) {
  const real = thread.send
  const gate = Promise.withResolvers<void>()
  const send = vi.fn(async (options: {content?: string}) => {
    await gate.promise
    return real(options)
  })
  Object.assign(thread, {send})
  return {release: () => gate.resolve(), asked: async () => vi.waitFor(() => expect(send).toHaveBeenCalled())}
}

/** One slot: a turn waits in `thread`, and a second prompt for it is held in its send. */
async function holdingAJoin(queued: (launch: Awaited<ReturnType<typeof setup>>['launch']) => Promise<unknown>[]) {
  const shutdown = {begun: false}
  const gateway = await setup({cap: 1, isShuttingDown: () => shutdown.begun})
  const {discord, launch, turns, started} = gateway
  const thread = discord.addThread()
  await launch('busy')
  await started(1)
  await launch('first thing', thread.id)
  for (const request of queued(launch)) await request
  const held = holdSend(thread)
  const joining = launch('and this', thread.id)
  await held.asked()
  /** The waiting turn starts, so the held prompt has nothing left to join. */
  const startTheTarget = async () => {
    turns[0]?.finish()
    await started(2)
  }
  const posted = () => thread.sent.filter(content => content.endsWith('and this')).length
  return {...gateway, shutdown, thread, held, joining, startTheTarget, posted}
}

const NO_ROOM = {accepted: false, reason: 'cap'}
const UNAVAILABLE = {accepted: false, reason: 'thread-unavailable'}

describe('a launch that is refused', () => {
  it('leaves nothing in its thread when there is no room', async () => {
    // #given every slot is taken
    const {deps, discord, store, launch} = await setup()
    const thread = discord.addThread()
    deps.concurrency.tryAcquire('channel-a')
    deps.concurrency.tryAcquire('channel-b')

    // #when
    const refused = await launch('do it', thread.id)

    // #then
    expect(refused.admission).toEqual(NO_ROOM)
    expect(thread.sent).toEqual([])
    expect(store.records()).toEqual([])
    deps.concurrency.release('channel-a')
    deps.concurrency.release('channel-b')
  })

  it('leaves nothing in its thread when the line is full', async () => {
    // #given a turn works and the line takes no more
    const {deps, discord, launch, started} = await setup()
    await launch('busy')
    await started(1)
    vi.spyOn(deps.queue, 'isFull').mockReturnValue(true)
    vi.spyOn(deps.queue, 'enqueue').mockReturnValue('full')
    const thread = discord.addThread()

    // #when
    const refused = await launch('do it', thread.id)

    // #then
    expect(refused.admission).toEqual({accepted: false, reason: 'queue-full'})
    expect(thread.sent).toEqual([])
  })

  it('records nothing when its prompt cannot be posted', async () => {
    // #given
    const {deps, discord, store, launch} = await setup()
    const thread = discord.addThread()
    Object.assign(thread, {send: async () => Promise.reject(new Error('Missing Permissions'))})

    // #when
    const refused = await launch('do it', thread.id)

    // #then
    expect(refused.admission).toEqual(UNAVAILABLE)
    expect(store.records()).toEqual([])
    expect(deps.concurrency.activeCount()).toBe(0)
  })

  it('does not join the waiting turn when its prompt cannot be posted', async () => {
    // #given a turn waits in a thread
    const {discord, store, launch, turns, started, finishAll} = await setup()
    await launch('busy')
    await started(1)
    const waiting = await launch('first thing')
    const thread = discord.threads.get(waiting.threadId)
    Object.assign(thread ?? {}, {send: async () => Promise.reject(new Error('Missing Permissions'))})

    // #when
    const refused = await launch('and this', waiting.threadId)

    // #then
    expect(refused.admission).toEqual(UNAVAILABLE)
    expect(store.records()).toHaveLength(2)
    await finishAll()
    expect(turns[1]?.prompt).not.toContain('and this')
  })

  it('records nothing, indexes nothing and frees the slot when the thread cannot be created', async () => {
    // #given
    const {deps, discord, store, launch, turns, started} = await setup()
    discord.create.mockRejectedValueOnce(new Error('Missing Permissions'))

    // #when
    const refused = await launch('do it')

    // #then
    expect(refused.admission).toEqual(UNAVAILABLE)
    expect(store.records()).toEqual([])
    expect(deps.runIndex?.register).not.toHaveBeenCalled()
    expect(turns).toEqual([])

    // #when
    await launch('again')

    // #then
    await started(1)
  })

  it('says so in a thread that opens too late', async () => {
    // #given a thread Discord is slow to create
    const {discord, store, launch} = await setup()
    const late = Promise.withResolvers<ReturnType<typeof discord.addThread>>()
    discord.create.mockReturnValueOnce(late.promise)
    vi.useFakeTimers()

    // #when
    const launching = launch('do it')
    await vi.advanceTimersByTimeAsync(10_100)
    const refused = await launching
    const thread = discord.addThread()
    late.resolve(thread)
    await vi.advanceTimersByTimeAsync(100)
    vi.useRealTimers()

    // #then
    expect(refused.admission).toEqual(UNAVAILABLE)
    expect(thread.sent.at(-1)).toBe(NOT_STARTED_REPLY)
    expect(store.records()).toEqual([])
  })
})

describe('the prompt in a thread that has no session yet', () => {
  it('is not read back as history, joined ones included', async () => {
    // #given a turn waits in a thread people used
    const {discord, launch, turns, histories, started, finishAll} = await setup()
    const thread = discord.addThread({history: [{content: 'the login fails', from: 'Ana'}]})
    await launch('busy')
    await started(1)
    await launch('first thing', thread.id)
    await launch('and this', thread.id)

    // #when
    await finishAll()

    // #then
    expect(turns[1]?.prompt).toContain('octocat: first thing\n\noctocat: and this')
    expect(histories).toEqual([expect.stringContaining('@Ana: the login fails') as unknown])
    expect(histories[0]).not.toContain('first thing')
    expect(histories[0]).not.toContain('and this')
  })

  it('is posted once when the turn it meant to join starts meanwhile', async () => {
    // #given a turn waits in a thread, and the next prompt is slow to post
    const {discord, launch, turns, started, finishAll} = await setup()
    const thread = discord.addThread()
    await launch('busy')
    await started(1)
    await launch('first thing', thread.id)
    const held = holdSend(thread)

    // #when the waiting turn starts before the post has landed
    const joining = launch('and this', thread.id)
    await held.asked()
    turns[0]?.finish()
    await started(2)
    held.release()
    const joined = await joining

    // #then it is a turn of its own
    expect(joined.admission).toMatchObject({accepted: true, runId: joined.runId})
    await finishAll()
    expect(turns).toHaveLength(3)
    expect(thread.sent.filter(content => content.endsWith('and this'))).toHaveLength(1)
  })

  it('waits for a slot when the turn it meant to join ran and another channel took it', async () => {
    // #given
    const {deps, launch, turns, started, finishAll, otherChannel, held, joining, startTheTarget, posted} =
      await holdingAJoin(() => [])
    await startTheTarget()
    turns[1]?.finish()
    await vi.waitFor(() => expect(deps.concurrency.activeCount()).toBe(0))
    await launch('elsewhere', undefined, otherChannel())
    await started(3)

    // #when
    held.release()
    const joined = await joining

    // #then accepted, its prompt posted once
    expect(joined.admission).toEqual({accepted: true, runId: joined.runId})
    expect(posted()).toBe(1)

    // #and it runs when the slot frees up
    turns[2]?.finish()
    await started(4)
    expect(turns[3]?.prompt).toContain('and this')
    await finishAll()
  })

  it('is accepted behind a full line when the turn it meant to join starts', async () => {
    // #given the line holds its five, the thread's turn first
    const {turns, finishAll, held, joining, startTheTarget, posted} = await holdingAJoin(launch =>
      ['2', '3', '4', '5'].map(async prompt => launch(prompt)),
    )
    await startTheTarget()

    // #when
    held.release()
    const joined = await joining

    // #then the place the target left is its own
    expect(joined.admission).toEqual({accepted: true, runId: joined.runId})
    expect(posted()).toBe(1)
    await finishAll()
    expect(turns).toHaveLength(7)
  })

  it('is still dropped by a cancel made while its prompt was being sent', async () => {
    // #given the slot is gone too
    const {deps, store, launch, turns, started, finishAll, otherChannel, held, joining, startTheTarget, posted} =
      await holdingAJoin(() => [])
    await startTheTarget()
    await cancel(deps, store.records()[1]?.run_id ?? '')
    await vi.waitFor(() => expect(deps.concurrency.activeCount()).toBe(0))
    await launch('elsewhere', undefined, otherChannel())
    await started(3)

    // #when
    held.release()
    const joined = await joining

    // #then its record is closed and it never runs
    expect(joined.admission).toEqual({accepted: true, runId: joined.runId})
    expect(store.records().find(record => record.run_id === joined.runId)?.phase).toBe('CANCELLED')
    expect(posted()).toBe(1)
    await finishAll()
    expect(turns).toHaveLength(3)
  })

  it('shows the web what the thread is told about its history', async () => {
    // #given a thread the bot opened, whose session is gone
    const {discord, launch, started, finishAll, finals} = await setup()
    const thread = discord.addThread()

    // #when
    const {runId} = await launch('do it', thread.id)
    await started(1)
    await finishAll()

    // #then
    expect(thread.sent).toContain(NO_SAVED_SESSION_NOTICE)
    await vi.waitFor(() => expect(finals.get(runId)).toContain(NO_SAVED_SESSION_NOTICE))
  })
})

describe('a launch queued as the run ahead of it ends, with the slot taken', () => {
  it('is accepted, waits, and starts when the other channel’s run ends', async () => {
    // #given one slot, and a second launch stopped at its record write behind the first
    const {deps, discord, launch, turns, started, finishAll, finals, otherChannel} = await setup({cap: 1})
    const actual = await vi.importActual<typeof import('@fro-bot/runtime')>('@fro-bot/runtime')
    await launch('first')
    await started(1)
    const written = Promise.withResolvers<void>()
    mockRuntime.createRun.mockImplementationOnce(async (...args: Parameters<typeof actual.createRun>) => {
      await written.promise
      return actual.createRun(...args)
    })
    const calls = mockRuntime.createRun.mock.calls.length
    const second = launch('second')
    await vi.waitFor(() => expect(mockRuntime.createRun).toHaveBeenCalledTimes(calls + 1))
    turns[0]?.finish()
    await vi.waitFor(() => expect(deps.concurrency.activeCount()).toBe(0))
    await launch('elsewhere', undefined, otherChannel())
    await started(2)

    // #when
    written.resolve()
    const queued = await second

    // #then its thread and prompt stand for a run that was accepted
    expect(queued.admission).toEqual({accepted: true, runId: queued.runId})
    expect(discord.threads.get(queued.threadId)?.sent).toEqual([
      expect.stringContaining('second') as unknown,
      expect.stringMatching(/^Queued/) as unknown,
    ])

    // #and the other channel's run ending starts it
    turns[1]?.finish()
    await started(3)
    await finishAll()
    await vi.waitFor(() => expect(finals.get(queued.runId)).toContain('answer'))
  })
})

describe('a long prompt that fails halfway', () => {
  it('leaves none of it behind, and a retry posts all of it', async () => {
    // #given the second message of a two-part prompt cannot be sent, once
    const {discord, store, launch, started} = await setup()
    const thread = discord.addThread()
    const real = thread.send
    let sends = 0
    Object.assign(thread, {
      send: async (options: {content?: string}) =>
        ++sends === 2 ? Promise.reject(new Error('Discord 500')) : real(options),
    })
    const posted = async () => [...(await thread.messages.fetch({limit: 100})).values()].map(m => m.cleanContent)
    const prompt = 'x'.repeat(3_000)

    // #when
    const refused = await launch(prompt, thread.id)

    // #then
    expect(refused.admission).toEqual({accepted: false, reason: 'thread-unavailable'})
    expect(await posted()).toEqual([])
    expect(store.records()).toEqual([])

    // #when
    await launch(prompt, thread.id)
    await started(1)

    // #then both parts are there, once
    const parts = (await posted()).filter(content => content.startsWith('**octocat**'))
    expect(parts).toHaveLength(2)
  })
})

/** The admissions that begin in `act`, which the shutdown drain waits for. */
async function admissionsBegunBy(act: () => unknown) {
  const {getInFlightRuns} = await import('./run.js')
  const before = new Set(getInFlightRuns())
  await act()
  const begun = [...getInFlightRuns()].filter(entry => !before.has(entry))
  const state = {done: false}
  const drained = Promise.all(begun).then(() => {
    state.done = true
  })
  await new Promise(resolve => setTimeout(resolve, 10))
  return {begun: begun.length, state, drained}
}

describe('shutdown begins after a web prompt is posted', () => {
  it('closes the record, says so in the thread and starts nothing, and the drain waits from the thread on', async () => {
    // #given a launch whose thread and prompt are posted, its record still being written
    let shuttingDown = false
    const {deps, store, discord, launch, turns} = await setup({isShuttingDown: () => shuttingDown})
    const actual = await vi.importActual<typeof import('@fro-bot/runtime')>('@fro-bot/runtime')
    const written = Promise.withResolvers<void>()
    mockRuntime.createRun.mockImplementationOnce(async (...args: Parameters<typeof actual.createRun>) => {
      await written.promise
      return actual.createRun(...args)
    })
    let launching: ReturnType<typeof launch> | undefined
    const drain = await admissionsBegunBy(async () => {
      launching = launch('fix it')
      await vi.waitFor(() => expect(mockRuntime.createRun).toHaveBeenCalled())
    })

    // #when
    shuttingDown = true
    expect(drain).toMatchObject({begun: 1, state: {done: false}})
    written.resolve()
    await drain.drained
    const launched = await launching

    // #then
    expect(launched?.admission).toEqual({accepted: false, reason: 'shutting-down'})
    expect(discord.threads.get(launched?.threadId ?? '')?.sent).toEqual([
      expect.stringContaining('fix it') as unknown,
      UNRUN_NOTE,
    ])
    expect(store.records().map(record => record.phase)).toEqual(['CANCELLED'])
    expect(turns).toHaveLength(0)
    expect(deps.concurrency.activeCount()).toBe(0)
  })

  it('joins nothing with a prompt posted to join a waiting turn, and says so in the thread', async () => {
    // #given the prompt is still being sent
    const {store, shutdown, thread, held, joining, posted} = await holdingAJoin(() => [])
    const records = store.records().length

    // #when
    shutdown.begun = true
    held.release()
    const joined = await joining

    // #then
    expect(joined.admission).toEqual({accepted: false, reason: 'shutting-down'})
    expect(posted()).toBe(1)
    expect(thread.sent.at(-1)).toBe(UNRUN_NOTE)
    expect(store.records()).toHaveLength(records)
  })
})
