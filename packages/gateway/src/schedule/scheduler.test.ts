import type {RunState} from '@fro-bot/runtime'
import type {RunMentionDeps} from '../execute/run.js'
import type {Schedule, StoredSchedule} from './store.js'

import {DiscordAPIError, type Message} from 'discord.js'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
/* eslint-disable perfectionist/sort-imports -- ./test-helpers.js must import before any real module
   it mocks, to register vi.mock() side effects before those modules are evaluated */
import {
  CHANNEL_ID,
  makeBinding,
  makeDeps,
  makeMessage,
  makeQuiescenceFn,
  mockCreateDiscordStreamSink,
  mockRunOpenCodeCoreV2,
  mockRuntime,
  setupHappyPath,
} from '../execute/test-helpers.js'
import * as promptModule from '../execute/prompt.js'
import * as runModule from '../execute/run.js'
import {createConcurrencyRegistry} from '../execute/concurrency.js'
import {createChannelQueue} from '../execute/queue.js'
import {inArrivalOrder} from '../execute/waiting-line.js'
import {markRunQuarantined} from '../execute/live-run-registry.js'
import {closeUnrunRequests, SCHEDULED_NOT_STARTED_NOTE, SCHEDULED_UNRUN_NOTE, UNRUN_NOTE} from '../execute/recovery.js'
import {makeFakeDiscord, snowflakeAt} from '../discord/test-helpers.js'
import {makeFakeInteraction, type FakeInteractionInit} from '../discord/schedule-interactions.fixture.js'
import {handleScheduleInteraction} from '../discord/schedule-interactions.js'
import {createTestObjectStore} from '../web/auth/test-object-store.js'
import {createScheduler, SCHEDULER_INTERVAL_MS} from './scheduler.js'
import {createScheduleStore} from './store.js'
/* eslint-enable perfectionist/sort-imports */

// Passes through: it only lets a test read the requests the scheduler launches.
vi.mock('../execute/run.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../execute/run.js')>()
  return {...actual, launchWork: vi.fn(actual.launchWork)}
})

// ---------------------------------------------------------------------------
// Real thread request, real admission, real line, real lock, real run records and schedule records; the OpenCode loop
// is held.
// ---------------------------------------------------------------------------

const START = Date.parse('2027-01-10T08:00:00Z')
const HOUR = 60 * 60_000
const DAY = 24 * HOUR
const storeConfig = {enabled: true, bucket: 'test-bucket', region: 'us-east-1', prefix: 'fro-bot-state'}
const UNKNOWN_MEMBER = 10_007

interface Turn {
  readonly prompt: string
  readonly sessionId: string | undefined
  readonly context: string | null
  readonly title: string | undefined
  readonly toolLine: (line: string) => void
  readonly finish: (answer?: string) => void
  readonly fail: () => void
}

let cleanup: () => Promise<void> = async () => {}

async function setup(
  options: {cap?: number; queueDepth?: number; triggerRole?: string; quiescence?: 'clear' | 'unknown'} = {},
) {
  const actual = await vi.importActual<typeof import('@fro-bot/runtime')>('@fro-bot/runtime')
  setupHappyPath()
  vi.mocked(promptModule.buildDiscordPrompt).mockImplementation(({messageText}) => messageText)
  mockRuntime.createRun.mockImplementation(actual.createRun)
  mockRuntime.transitionRun.mockImplementation(actual.transitionRun)
  mockRuntime.acquireLock.mockImplementation(actual.acquireLock)
  mockRuntime.releaseLock.mockImplementation(actual.releaseLock)
  mockRuntime.releaseLockIfHolder.mockImplementation(actual.releaseLockIfHolder)
  mockRuntime.createHeartbeatController.mockImplementation(actual.createHeartbeatController)
  mockCreateDiscordStreamSink.mockImplementation(() => {
    let text = ''
    return {
      append: (delta: string) => {
        text += delta
      },
      buffered: () => text,
      flush: async () => ({kind: 'sent', charCount: text.length}),
      hasVisibleOutput: () => false,
      markVisibleOutputSent: () => {},
      markVisibleOutputPending: () => () => {},
    } as unknown as ReturnType<typeof mockCreateDiscordStreamSink>
  })

  const turns: Turn[] = []
  mockRunOpenCodeCoreV2.mockImplementation(async params => {
    const started = await params.newSession?.()
    return new Promise<void>((resolve, reject) => {
      params.signal.addEventListener('abort', () => reject(new Error('aborted')), {once: true})
      let finished = false
      turns.push({
        prompt: params.promptText,
        sessionId: params.sessionId,
        context: started?.context ?? null,
        title: started?.title,
        /** A line about a tool call: it reaches the thread and is not the agent's text. */
        toolLine: (line: string) => params.sink.append(line),
        finish: (answer = `answer ${turns.length}`) => {
          if (finished) return
          finished = true
          params.sink.append(answer)
          params.onText?.(answer)
          resolve()
        },
        fail: () => reject(new Error('the model failed')),
      })
    })
  })

  const runs = createTestObjectStore()
  const records = createTestObjectStore()
  const coordinationConfig: RunMentionDeps['coordinationConfig'] = {
    storeAdapter: runs.adapter,
    storeConfig,
    lockTtlSeconds: 900,
    heartbeatIntervalMs: 30_000,
    staleThresholdMs: 60_000,
    pendingStaleThresholdMs: 30 * 60_000,
  }

  const discord = makeFakeDiscord(CHANNEL_ID)
  const role = options.triggerRole ?? 'role'
  /** What Discord answers now, and what the member cache still holds. */
  const member = {hasRole: true, cachedRole: true, error: undefined as Error | undefined}
  const fetchMember = vi.fn(async ({force}: {user: string; force?: boolean}) => {
    if (member.error !== undefined) throw member.error
    const has = force === true ? member.hasRole : member.cachedRole
    return {roles: {cache: {has: (id: string) => has && id === role}}, permissions: {has: () => has}}
  })
  const channelSent: string[] = []
  const channelNotified: {content: string; users: readonly string[]}[] = []
  const channel = await discord.client.channels.fetch(CHANNEL_ID)
  Object.assign(channel as object, {
    guild: {members: {fetch: fetchMember}},
    isSendable: () => true,
    send: async ({content, allowedMentions}: {content: string; allowedMentions?: {users?: readonly string[]}}) => {
      channelSent.push(content)
      if (allowedMentions?.users !== undefined) channelNotified.push({content, users: allowedMentions.users})
    },
  })
  discord.fetch.mockClear()

  let now = START
  const clock = () => now
  const binding = {current: makeBinding() as ReturnType<typeof makeBinding> | null}
  const bindingsStore = {getBindingByChannelId: vi.fn(async () => actual.ok(binding.current))}
  const readyz = vi.fn(async () => actual.ok({ready: true, opencodeVersion: '2.2.6'}))
  const logger = {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()}
  const shutdown = {begun: false}

  /** One gateway process: everything it keeps in memory is new. */
  function boot() {
    const deps = makeDeps({
      coordinationConfig,
      concurrency: createConcurrencyRegistry(options.cap ?? 2),
      queue: createChannelQueue(options.queueDepth),
      botUserId: 'bot',
      checkRepoQuiescence: makeQuiescenceFn(options.quiescence ?? 'clear'),
      isShuttingDown: () => shutdown.begun,
      readyz: readyz as unknown as RunMentionDeps['readyz'],
      logger,
    })
    const store = createScheduleStore({adapter: records.adapter, storeConfig, identity: 'discord-gateway', logger})
    const scheduler = createScheduler({
      store,
      bindingsStore,
      client: discord.client,
      run: deps,
      triggerRoleId: role,
      logger,
      clock,
    })
    Object.assign(deps, {noteThreadContinued: scheduler.noteThreadContinued})
    return {deps, store, scheduler}
  }

  const first = boot()

  async function add(overrides: Partial<Schedule> = {}): Promise<StoredSchedule> {
    const created = await first.store.create({
      schemaVersion: 1,
      id: 'one',
      channelId: CHANNEL_ID,
      repository: {owner: 'acme', repo: 'widget'},
      owner: {id: '222', name: 'marcus'},
      task: 'check the open pull requests\nand say what needs me',
      when: 'daily 08:00',
      cron: '0 8 * * *',
      timeZone: 'UTC',
      state: {status: 'active'},
      nextRunAt: START,
      claim: null,
      runs: [],
      skippedAt: null,
      lastAnswer: null,
      savedBy: {id: '222', name: 'marcus'},
      savedAt: START - DAY,
      ...overrides,
    })
    if (created.success === false) throw new Error(created.error.kind)
    return created.data
  }

  /** The schedule as the store holds it, whichever process wrote it. */
  function saved(id = 'one'): Schedule {
    const entry = [...records.objects].find(([key]) => key.endsWith(`/${id}.json`))
    if (entry === undefined) throw new Error(`no schedule ${id}`)
    return JSON.parse(entry[1].data) as Schedule
  }

  const runRecords = (): RunState[] =>
    [...runs.objects].filter(([key]) => key.includes('/runs/')).map(([, object]) => JSON.parse(object.data) as RunState)
  const phases = () => runRecords().map(run => run.phase)
  const threads = () => [...discord.threads.values()]
  const started = async (count: number) => vi.waitFor(() => expect(turns).toHaveLength(count))
  /** The run is over: its record has ended and it has given back its slot. */
  const over = async (deps: RunMentionDeps) =>
    vi.waitFor(() => expect(deps.concurrency.activeCount()).toBe(0), {timeout: 5_000})

  cleanup = async () => {
    await vi.waitFor(
      () => {
        for (const turn of turns) turn.finish()
        expect(runModule.getInFlightRuns().size).toBe(0)
      },
      {timeout: 5_000},
    )
  }

  return {
    ...first,
    actual,
    boot,
    add,
    saved,
    runRecords,
    phases,
    threads,
    turns,
    started,
    over,
    runs,
    records,
    discord,
    member,
    fetchMember,
    channelSent,
    /** Every message that could notify somebody, and where it went. */
    notifications: () => [
      ...channelNotified.map(message => ({...message, where: 'channel'})),
      ...[...discord.threads.values()].flatMap(thread => thread.notified.map(m => ({...m, where: thread.id}))),
    ],
    binding,
    bindingsStore,
    readyz,
    logger,
    shutdown,
    clock,
    advance: (ms: number) => {
      now += ms
    },
    now: clock,
  }
}

const requests = () => vi.mocked(runModule.launchWork).mock.calls.map(([request]) => request)

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(async () => {
  await cleanup()
})

describe('a due schedule', () => {
  it('starts one run in the name of its owner, in a new thread with the task', async () => {
    // #given
    const t = await setup()
    await t.add()

    // #when
    await t.scheduler.tick()
    await t.started(1)
    await t.scheduler.tick()

    // #then
    const [thread, ...others] = t.threads()
    expect(others).toEqual([])
    expect(thread?.name).toBe('check the open pull requests · 2027-01-10')
    expect(thread?.sent[0]).toBe('check the open pull requests\nand say what needs me')
    expect(requests()).toHaveLength(1)
    expect(requests()[0]?.requester).toEqual({kind: 'discord-user', userId: '222'})
    expect(t.runRecords()).toEqual([
      expect.objectContaining({
        surface: 'discord',
        thread_id: thread?.id,
        details: expect.objectContaining({scheduleId: 'one'}) as unknown,
      }),
    ])
    expect(t.saved().claim?.runId).toBe(t.runRecords()[0]?.run_id)
    expect(t.saved().nextRunAt).toBe(START + DAY)
    expect(t.turns[0]?.sessionId).toBe(`ses_discord_${thread?.id}`)
    expect(t.turns[0]?.title).toBe(thread?.name)
    // The first run has no earlier runs to be told of, and is told when to mention its owner.
    expect(t.turns[0]?.context).toContain('Write <@222> in it only if')
    expect(t.turns[0]?.context).not.toContain('Earlier runs')
  })

  it('claims the run before it opens the thread', async () => {
    // #given
    const t = await setup()
    await t.add()
    let claimedAtOpen: Schedule['claim'] = null
    const open = t.discord.create.getMockImplementation()
    t.discord.create.mockImplementation(async options => {
      claimedAtOpen = t.saved().claim
      return (open as NonNullable<typeof open>)(options)
    })

    // #when
    await t.scheduler.tick()
    await t.started(1)

    // #then
    expect(claimedAtOpen).toEqual(t.saved().claim)
    expect(claimedAtOpen).not.toBeNull()
  })

  it('saves the answer before the run is recorded as completed, and counts it once it is', async () => {
    // #given
    const t = await setup()
    await t.add()
    let atCompletion: Schedule | undefined
    mockRuntime.transitionRun.mockImplementation(async (...args) => {
      if (args[4] === 'COMPLETED') atCompletion = t.saved()
      return t.actual.transitionRun(...args)
    })
    await t.scheduler.tick()
    await t.started(1)

    // #when
    t.turns[0]?.finish('two are open')
    await t.over(t.deps)

    // #then
    expect(atCompletion?.claim?.answer).toBe('two are open')
    expect(atCompletion?.lastAnswer).toBeNull()

    // #when
    await t.scheduler.tick()

    // #then
    const runId = t.runRecords()[0]?.run_id
    const threadId = t.threads()[0]?.id
    expect(t.saved()).toMatchObject({
      claim: null,
      lastAnswer: {runId, text: 'two are open'},
      runs: [{runId, plannedAt: START, outcome: 'completed', threadId, sessionId: `ses_discord_${threadId}`}],
    })
  })

  it('completes the run when the answer cannot be saved, and still hands it to the next run', async () => {
    // #given
    const t = await setup()
    await t.add()
    await t.scheduler.tick()
    await t.started(1)
    t.records.failNext('conditionalPut')

    // #when
    t.turns[0]?.finish('two are open')
    await t.over(t.deps)
    await t.scheduler.tick()

    // #then
    expect(t.phases()).toEqual(['COMPLETED'])
    expect(t.saved().runs).toMatchObject([{outcome: 'completed'}])
    expect(t.saved().lastAnswer?.text).toBe('two are open')
    expect(t.logger.warn).toHaveBeenCalledWith(expect.anything(), 'run: the answer could not be kept')

    // #when
    t.advance(DAY)
    await t.scheduler.tick()
    await t.started(2)

    // #then
    expect(t.turns[1]?.context).toContain('two are open')
  })

  it('runs once for all the times that passed while the gateway was down', async () => {
    // #given: due two days ago
    const t = await setup()
    await t.add({nextRunAt: START - 2 * DAY})

    // #when
    await t.scheduler.tick()
    await t.started(1)
    t.turns[0]?.finish()
    await t.over(t.deps)
    await t.scheduler.tick()

    // #then
    expect(t.turns).toHaveLength(1)
    expect(t.saved().nextRunAt).toBe(START + DAY)
    expect(t.saved().skippedAt).toBeNull()
  })

  it('skips a planned time while the run before is going, and starts the one after', async () => {
    // #given
    const t = await setup()
    await t.add({cron: '0 */1 * * *', when: 'every 1 hour'})
    await t.scheduler.tick()
    await t.started(1)

    // #when
    t.advance(HOUR)
    await t.scheduler.tick()
    await t.scheduler.tick()

    // #then
    expect(t.threads()).toHaveLength(1)
    expect(t.saved()).toMatchObject({skippedAt: START + HOUR, nextRunAt: START + 2 * HOUR, runs: []})

    // #when
    t.turns[0]?.finish()
    await t.over(t.deps)
    await t.scheduler.tick()
    expect(t.threads()).toHaveLength(1)
    t.advance(HOUR)
    await t.scheduler.tick()
    await t.started(2)

    // #then
    expect(t.threads()).toHaveLength(2)
  })

  it('posts a task of 4,000 characters completely', async () => {
    // #given
    const t = await setup()
    const task = `${'word '.repeat(799)}last!`
    await t.add({task})

    // #when
    await t.scheduler.tick()
    await t.started(1)

    // #then
    const posted = t.threads()[0]?.sent.filter(content => content.startsWith('word') || content === 'last!') ?? []
    expect(posted.length).toBeGreaterThan(1)
    expect(posted.every(part => part.length <= 2_000)).toBe(true)
    expect(posted.join(' ')).toBe(task)
    expect(t.turns[0]?.prompt).toContain(task)
  })

  it('goes on to the next schedule when one fails', async () => {
    // #given
    const t = await setup()
    await t.add({id: 'broken', cron: 'not a cron'})
    await t.add()

    // #when
    await t.scheduler.tick()
    await t.started(1)

    // #then
    expect(t.saved().claim).not.toBeNull()
    expect(t.logger.error).toHaveBeenCalledWith(
      expect.objectContaining({scheduleId: 'broken'}),
      'schedules: tick failed for one',
    )
  })
})

describe('no room for a run', () => {
  it.each([
    ['no slot is free', {cap: 1}, 'other-channel'],
    ['the line of the channel is full', {queueDepth: 0}, CHANNEL_ID],
  ])('starts it once, when there is room again: %s', async (_what, options, busyChannel) => {
    // #given
    const t = await setup(options)
    await t.add()
    expect(t.deps.concurrency.tryAcquire(busyChannel)).toBe('ok')

    // #when
    await t.scheduler.tick()
    await t.scheduler.tick()
    await t.scheduler.tick()

    // #then: no record and no thread, and the run is still owed
    expect(t.runRecords()).toEqual([])
    expect(t.threads()).toEqual([])
    const runId = t.saved().claim?.runId
    expect(runId).toBeDefined()

    // #when
    t.deps.concurrency.release(busyChannel)
    await t.scheduler.tick()
    await t.started(1)
    await t.scheduler.tick()

    // #then
    expect(t.threads()).toHaveLength(1)
    expect(t.runRecords().map(run => run.run_id)).toEqual([runId])
  })

  it('does not start a run that waited for room once its owner lost the role', async () => {
    // #given
    const t = await setup({cap: 1})
    await t.add()
    t.deps.concurrency.tryAcquire('other-channel')
    await t.scheduler.tick()
    t.member.hasRole = false
    t.deps.concurrency.release('other-channel')

    // #when
    await t.scheduler.tick()

    // #then
    expect(t.threads()).toEqual([])
    expect(t.saved()).toMatchObject({claim: null, state: {status: 'paused', reason: 'owner-not-allowed'}})
  })

  it('starts nothing else while a run waits in the line', async () => {
    // #given: the channel's slot is taken
    const t = await setup()
    await t.add({cron: '0 */1 * * *'})
    t.deps.concurrency.tryAcquire(CHANNEL_ID)

    // #when
    for (let tick = 0; tick < 3; tick += 1) {
      await t.scheduler.tick()
      t.advance(HOUR)
    }

    // #then
    expect(t.phases()).toEqual(['PENDING'])
    expect(t.threads()).toHaveLength(1)
    expect(requests()).toHaveLength(1)
    t.deps.concurrency.release(CHANNEL_ID)
  })
})

describe('after a restart', () => {
  it('counts a run that had begun as failed at once, and does not start it again', async () => {
    // #given
    const t = await setup()
    await t.add()
    await t.scheduler.tick()
    await t.started(1)
    const next = t.boot()

    // #when: nothing has closed its record
    await next.scheduler.tick()
    await next.scheduler.tick()

    // #then
    expect(t.phases()).toEqual(['EXECUTING'])
    expect(t.threads()).toHaveLength(1)
    expect(t.saved()).toMatchObject({claim: null, runs: [{outcome: 'failed'}]})
    expect(t.saved().runs).toHaveLength(1)
  })

  it.each([
    ['startup recovery closed it', true],
    ['startup recovery could not close it', false],
  ])('starts a run that was waiting in the line once, when %s', async (_what, closed) => {
    // #given: a run waits behind the channel's slot, and another planned time passes
    const t = await setup()
    await t.add()
    t.deps.concurrency.tryAcquire(CHANNEL_ID)
    await t.scheduler.tick()
    const waiting = t.runRecords()[0]?.run_id
    t.advance(2 * DAY)

    // #when
    const next = t.boot()
    if (closed) {
      // A record is stale at a threshold of nothing only once a millisecond has passed.
      await new Promise(resolve => setTimeout(resolve, 5))
      await closeUnrunRequests(
        {
          coordinationConfig: next.deps.coordinationConfig,
          identity: 'discord-gateway',
          bindingsStore: {listBindings: async () => t.actual.ok([makeBinding()])} as never,
          resolveThread: async id => t.discord.threads.get(id) as never,
          checkRepoQuiescence: next.deps.checkRepoQuiescence,
          logger: t.logger,
        },
        new Date(Date.now() + 1_000),
      )
    }
    const notes = t.threads()[0]?.sent.filter(content => [SCHEDULED_UNRUN_NOTE, UNRUN_NOTE].includes(content))
    expect(notes).toEqual(closed ? [SCHEDULED_UNRUN_NOTE] : [])
    await next.scheduler.tick()
    await t.started(1)
    await next.scheduler.tick()

    // #then
    expect(t.turns).toHaveLength(1)
    expect(t.threads()).toHaveLength(2)
    expect(t.saved().claim?.runId).not.toBe(waiting)
    expect(t.saved()).toMatchObject({nextRunAt: START + 3 * DAY, skippedAt: null, runs: []})
    t.deps.concurrency.release(CHANNEL_ID)
  })

  it('starts a run that was claimed and never launched, once', async () => {
    // #given: the process died between the claim and the launch
    const t = await setup()
    await t.add({
      claim: {runId: 'claimed', plannedAt: START, answer: null, needsOwner: false, ownerId: null, continued: false},
      nextRunAt: START + DAY,
    })
    const next = t.boot()

    // #when
    await next.scheduler.tick()
    await t.started(1)
    await next.scheduler.tick()

    // #then
    expect(t.threads()).toHaveLength(1)
    expect(t.runRecords().map(run => run.run_id)).toEqual(['claimed'])
  })

  it('keeps the answer of a run recorded as completed just before the stop', async () => {
    // #given
    const t = await setup()
    await t.add()
    await t.scheduler.tick()
    await t.started(1)
    t.turns[0]?.finish('two are open')
    await t.over(t.deps)

    // #when
    t.advance(DAY)
    await t.boot().scheduler.tick()
    await t.started(2)

    // #then
    expect(t.turns[1]?.context).toContain('two are open')
  })

  it('starts again a run that a shutdown closed while it was being admitted', async () => {
    // #given: shutdown begins while the thread is opened
    const t = await setup()
    await t.add()
    const open = t.discord.create.getMockImplementation()
    t.discord.create.mockImplementationOnce(async options => {
      t.shutdown.begun = true
      return (open as NonNullable<typeof open>)(options)
    })
    await t.scheduler.tick()
    expect(t.phases()).toEqual(['CANCELLED'])
    expect(t.runRecords()[0]?.details.neverBegan).toBe(true)
    expect(t.threads()[0]?.sent).toContain(SCHEDULED_UNRUN_NOTE)

    // #when
    t.shutdown.begun = false
    const next = t.boot()
    await next.scheduler.tick()
    await t.started(1)

    // #then
    expect(t.threads()).toHaveLength(2)
    expect(t.phases().sort()).toEqual(['CANCELLED', 'EXECUTING'])
  })
})

/** A lock as another process left it, `age` seconds into its 900. */
function leftLease(t: Awaited<ReturnType<typeof setup>>, age = 0): void {
  const key = t.actual.buildObjectStoreKey(storeConfig, 'coordination', 'acme/widget', 'locks', 'repo.json')
  if (!key.success) throw key.error
  t.runs.seed(
    key.data,
    JSON.stringify({
      repo: 'acme/widget',
      holder_id: 'discord-gateway',
      surface: 'discord',
      acquired_at: new Date(Date.now() - age * 1000).toISOString(),
      ttl_seconds: 900,
      run_id: 'crashed',
    }),
  )
}

/** Two schedules of one channel are due: 'one' runs, and 'two' waits behind it. */
async function waiting() {
  const t = await setup()
  await t.add()
  await t.add({id: 'two'})
  await t.scheduler.tick()
  await t.started(1)
  expect(t.phases()).toEqual(['EXECUTING', 'PENDING'])
  /** The run ahead ends, and the one in the line has been closed without starting. */
  const release = async () => {
    t.turns[0]?.finish()
    await vi.waitFor(() => expect(t.phases()).toEqual(['COMPLETED', 'CANCELLED']))
    await t.over(t.deps)
  }
  return {...t, release}
}

const never = async (): Promise<never> => new Promise<never>(() => {})

describe('something else happening meanwhile', () => {
  it.each([
    ['paused', {state: {status: 'paused', reason: 'operator'}} as const],
    ['edited', {task: 'only close stale issues'}],
  ])('does not start a run whose schedule was %s while it was being checked', async (_what, change) => {
    // #given: the role lookup just before the start is held
    const t = await setup()
    await t.add()
    const answer = t.fetchMember.getMockImplementation() as typeof t.fetchMember
    let release = () => {}
    const held = new Promise<void>(resolve => {
      release = resolve
    })
    t.fetchMember.mockImplementationOnce(answer).mockImplementationOnce(async member => {
      await held
      return answer(member)
    })
    await t.scheduler.tick()
    await vi.waitFor(() => expect(t.fetchMember).toHaveBeenCalledTimes(2))

    // #when
    await t.store.change('one', current => ({...current, ...change}))
    release()
    await vi.waitFor(() => expect(t.phases()).toEqual(['CANCELLED']))
    await t.over(t.deps)

    // #then
    expect(t.turns).toEqual([])
  })

  it('settles and tells of a failed run once when run now is pressed twice', async () => {
    // #given: a failed run that has not been settled
    const t = await setup()
    await t.add()
    await t.scheduler.tick()
    await t.started(1)
    t.turns[0]?.fail()
    await t.over(t.deps)

    // #when
    const both = await Promise.all([t.scheduler.runNow('one'), t.scheduler.runNow('one')])
    await t.started(2)

    // #then
    expect(both.map(result => result.kind)).toEqual(['started', 'running'])
    expect(t.notifications()).toHaveLength(1)
    expect(t.threads()).toHaveLength(2)
  })

  it('says unavailable for run now when the schedule stays busy', async () => {
    // #given: a tick's claim is never answered
    const spy = shorten(10_000)
    const t = await setup()
    await t.add()
    t.records.onBefore('conditionalPut', never)
    const tick = vi.spyOn(t.records.adapter, 'conditionalPut')
    // Never ends: its claim is not answered.
    // eslint-disable-next-line no-void
    void t.scheduler.tick()
    await vi.waitFor(() => expect(tick).toHaveBeenCalled())

    // #when
    const result = await t.scheduler.runNow('one')

    // #then
    spy.mockRestore()
    expect(result).toEqual({kind: 'unavailable'})
  })

  it('does not take a run for a failed one whose record was read before it was closed', async () => {
    // #given: the run is being checked before its start, and its owner has just lost the role
    const t = await setup()
    await t.add()
    const answer = t.fetchMember.getMockImplementation() as typeof t.fetchMember
    let decide = () => {}
    const deciding = new Promise<void>(resolve => {
      decide = resolve
    })
    t.fetchMember.mockImplementationOnce(answer).mockImplementationOnce(async member => {
      await deciding
      return answer(member)
    })
    await t.scheduler.tick()
    await vi.waitFor(() => expect(t.fetchMember).toHaveBeenCalledTimes(2))
    t.member.hasRole = false
    // A tick reads the record now, and gets the answer only after the run has been closed as never begun.
    const read = t.runs.adapter.getObject as NonNullable<typeof t.runs.adapter.getObject>
    let arrive = () => {}
    const arriving = new Promise<void>(resolve => {
      arrive = resolve
    })
    const stale = vi.spyOn(t.runs.adapter, 'getObject').mockImplementationOnce(async (...args) => {
      const result = await read(...args)
      await arriving
      return result
    })
    const tick = t.scheduler.tick()
    await vi.waitFor(() => expect(stale).toHaveBeenCalled())

    // #when
    decide()
    await vi.waitFor(() => expect(t.phases()).toEqual(['CANCELLED']))
    await t.over(t.deps)
    arrive()
    await tick
    await t.scheduler.tick()

    // #then: paused for the lost role, not saved as a failed run
    expect(t.saved()).toMatchObject({state: {status: 'paused', reason: 'owner-not-allowed'}, claim: null, runs: []})
    expect(t.notifications().map(message => message.content)).toEqual([
      expect.stringContaining('Paused the scheduled task'),
    ])
  })

  it('keeps the mark of a run whose claim is being written while a tick runs', async () => {
    // #given: run now has not written its claim yet
    const t = await setup()
    await t.add({nextRunAt: START + DAY})
    let release = () => {}
    const held = new Promise<void>(resolve => {
      release = resolve
    })
    let writing = false
    t.records.onBefore('conditionalPut', async () => {
      if (writing) return
      writing = true
      await held
    })
    const pressed = t.scheduler.runNow('one')
    await vi.waitFor(() => expect(writing).toBe(true))

    // #when
    await t.scheduler.tick()
    release()
    await pressed
    await t.started(1)
    await t.scheduler.tick()

    // #then: still this process's run, neither failed nor started again
    expect(t.threads()).toHaveLength(1)
    expect(t.saved()).toMatchObject({runs: []})
    expect(t.saved().claim).not.toBeNull()
  })

  it('forgets a run whose claim is gone', async () => {
    // #given: deleted while its run works
    const t = await setup()
    await t.add()
    await t.scheduler.tick()
    await t.started(1)
    const claimed = t.store.get('one') as StoredSchedule
    await t.store.delete(claimed)

    // #when
    await t.scheduler.tick()
    // The same claim back again shows what is still remembered about it: nothing, so it is not this process's run.
    await t.store.create(claimed.schedule)
    await t.scheduler.tick()

    // #then
    expect(t.saved()).toMatchObject({claim: null, runs: [{outcome: 'failed'}]})
  })
})

describe('a run that has to wait', () => {
  it.each([
    ['its owner lost the role', 'owner-not-allowed'],
    ['the channel was bound to another repository', 'binding-changed'],
  ])('does not run it when %s while it waited', async (_what, reason) => {
    // #given
    const t = await waiting()
    if (reason === 'owner-not-allowed') t.member.hasRole = false
    else t.binding.current = {...makeBinding(), repo: 'gadget'}

    // #when
    await t.release()

    // #then
    expect(t.turns).toHaveLength(1)
    expect(t.threads()[1]?.sent).toContain(SCHEDULED_NOT_STARTED_NOTE)

    // #when
    await t.scheduler.tick()

    // #then
    expect(t.saved('two')).toMatchObject({state: {status: 'paused', reason}, claim: null, runs: []})
    expect(t.turns).toHaveLength(1)
    expect(t.threads()).toHaveLength(2)
  })

  it('keeps it due when the role cannot be looked up at that moment', async () => {
    // #given
    const t = await waiting()
    t.member.error = new Error('ECONNRESET')

    // #when
    await t.release()
    await t.scheduler.tick()

    // #then
    expect(t.turns).toHaveLength(1)
    expect(t.saved('two')).toMatchObject({state: {status: 'active'}, claim: {plannedAt: START}, runs: []})

    // #when
    t.member.error = undefined
    await t.scheduler.tick()
    await t.started(2)
    await t.scheduler.tick()

    // #then
    expect(t.turns).toHaveLength(2)
    expect(t.threads()).toHaveLength(3)
  })

  it('opens no thread while a lease another process left is running, and then starts one run', async () => {
    // #given
    const t = await setup()
    leftLease(t)
    await t.add()

    // #when
    await t.scheduler.tick()
    await t.scheduler.tick()

    // #then
    expect(t.threads()).toEqual([])
    expect(t.runRecords()).toEqual([])
    expect(t.saved().claim).not.toBeNull()

    // #when: the lease ends
    leftLease(t, 901)
    await t.scheduler.tick()
    await t.started(1)
    await t.scheduler.tick()

    // #then
    expect(t.threads()).toHaveLength(1)
    expect(t.turns).toHaveLength(1)
  })

  it('keeps it when the lock is taken between the check and the start', async () => {
    // #given: the lease appears while the thread is opened
    const t = await setup()
    await t.add()
    const open = t.discord.create.getMockImplementation()
    t.discord.create.mockImplementationOnce(async options => {
      leftLease(t)
      return open?.(options) as never
    })

    // #when
    await t.scheduler.tick()
    await vi.waitFor(() => expect(t.phases()).toEqual(['CANCELLED']))
    await t.over(t.deps)
    await t.scheduler.tick()

    // #then: closed as never begun, not as failed, and no second thread
    expect(t.threads()[0]?.sent).toContain(SCHEDULED_NOT_STARTED_NOTE)
    expect(t.threads()).toHaveLength(1)
    expect(t.saved()).toMatchObject({claim: {plannedAt: START}, runs: []})
  })

  it('counts it as failed when an expired lease cannot be vouched for', async () => {
    // #given
    const t = await setup({quiescence: 'unknown'})
    leftLease(t, 901)
    await t.add()

    // #when
    await t.scheduler.tick()
    await vi.waitFor(() => expect(t.phases()).toEqual(['FAILED']))
    await t.over(t.deps)
    await t.scheduler.tick()

    // #then: an operator has to look, so it is not tried again
    expect(t.threads()).toHaveLength(1)
    expect(t.saved()).toMatchObject({claim: null, runs: [{outcome: 'failed'}]})
  })

  it('does not run it when the role is lost while an earlier request is being admitted', async () => {
    // #given: an admission of the channel is under way, and a slot is free
    const t = await setup()
    await t.add()
    let admitted = () => {}
    const earlier = inArrivalOrder(
      t.deps.queue,
      CHANNEL_ID,
      async () =>
        new Promise<void>(resolve => {
          admitted = resolve
        }),
    )
    const tick = t.scheduler.tick()
    await vi.waitFor(() => expect(t.fetchMember).toHaveBeenCalled())
    await vi.waitFor(() => expect(t.saved().claim).not.toBeNull())

    // #when
    t.member.hasRole = false
    admitted()
    await Promise.all([earlier, tick])
    await vi.waitFor(() => expect(t.phases()).toEqual(['CANCELLED']))
    await t.over(t.deps)
    await t.scheduler.tick()

    // #then
    expect(t.turns).toEqual([])
    expect(t.saved()).toMatchObject({state: {status: 'paused', reason: 'owner-not-allowed'}, claim: null, runs: []})
  })

  it('opens no thread behind a run in quarantine', async () => {
    // #given: a run works here and holds the repo
    const t = await setup()
    await t.add()
    await t.scheduler.tick()
    await t.started(1)
    markRunQuarantined(t.runRecords()[0]?.run_id as string)
    await t.add({id: 'two'})

    // #when
    const pressed = await t.scheduler.runNow('two')
    await t.scheduler.tick()
    await t.scheduler.tick()

    // #then
    expect(pressed).toEqual({kind: 'waiting'})
    expect(t.threads()).toHaveLength(1)
    expect(t.saved('two')).toMatchObject({claim: {plannedAt: START}, runs: []})
  })

  it('counts a run that began before a long outage as failed, and goes on', async () => {
    // #given: a record that says the run is working, which nothing will close
    const t = await setup()
    await t.add({
      claim: {runId: 'old', plannedAt: START - DAY, answer: null, needsOwner: false, ownerId: null, continued: false},
      nextRunAt: START,
    })
    const stale = new Date(Date.now() - 2 * HOUR).toISOString()
    const created = await t.actual.createRun(
      t.deps.coordinationConfig,
      'discord-gateway',
      'acme/widget',
      {
        run_id: 'old',
        surface: 'discord',
        thread_id: 'old-thread',
        entity_ref: 'acme/widget',
        phase: 'EXECUTING',
        started_at: stale,
        last_heartbeat: stale,
        holder_id: 'discord-gateway',
        details: {},
      },
      {debug: () => {}},
    )
    expect(created.success).toBe(true)

    // #when
    await t.scheduler.tick()
    await t.started(1)

    // #then: the old one is saved as failed and the due one starts
    expect(t.saved().runs).toMatchObject([{runId: 'old', outcome: 'failed'}])
    expect(t.threads()).toHaveLength(1)
  })
})

/** Shortens one of the scheduler's limits, so that a read that never answers runs into it. */
function shorten(limit: number) {
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  return vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => timeout(ms === limit ? 100 : ms))
}

describe('a read that never answers', () => {
  it('leaves the run due and starts the other schedules', async () => {
    // #given: the binding of the first is never read
    const spy = shorten(10_000)
    const t = await setup()
    await t.add()
    await t.add({id: 'two'})
    t.bindingsStore.getBindingByChannelId.mockImplementationOnce(never)

    // #when
    await t.scheduler.tick()
    await t.started(1)

    // #then
    spy.mockRestore()
    expect(t.threads()).toHaveLength(1)
    expect(t.saved()).toMatchObject({claim: null, nextRunAt: START})
    expect(t.saved('two').claim).not.toBeNull()
  })

  it('gives the slot back and keeps the run due when it happens as the run starts', async () => {
    // #given: the binding is read for the claim, and then not again
    const spy = shorten(10_000)
    const t = await setup()
    await t.add()
    const bound = t.bindingsStore.getBindingByChannelId.getMockImplementation() as () => Promise<never>
    t.bindingsStore.getBindingByChannelId.mockImplementationOnce(bound).mockImplementationOnce(never)

    // #when
    await t.scheduler.tick()
    await vi.waitFor(() => expect(t.phases()).toEqual(['CANCELLED']))
    await t.over(t.deps)

    // #then
    expect(t.turns).toEqual([])
    expect(t.saved()).toMatchObject({claim: {plannedAt: START}, runs: []})

    // #when
    await t.scheduler.tick()
    await t.started(1)

    // #then
    spy.mockRestore()
    expect(t.turns).toHaveLength(1)
  })

  it('reads a run record again at a later tick, and settles the run once', async () => {
    // #given: a run that has ended, whose record is not answered the first time
    const spy = shorten(10_000)
    const t = await setup()
    await t.add()
    await t.scheduler.tick()
    await t.started(1)
    t.turns[0]?.finish('two are open')
    await t.over(t.deps)
    let reads = 0
    t.runs.onBefore('getObject', async key => {
      if (!key.includes('/runs/')) return
      reads += 1
      if (reads === 1) await never()
    })

    // #when
    await t.scheduler.tick()

    // #then: unreadable, which says nothing about the run
    expect(t.saved().claim).not.toBeNull()

    // #when
    await t.scheduler.tick()
    await t.scheduler.tick()

    // #then
    spy.mockRestore()
    expect(t.saved()).toMatchObject({claim: null, runs: [{outcome: 'completed'}], lastAnswer: {text: 'two are open'}})
    expect(t.saved().runs).toHaveLength(1)
    expect(t.threads()).toHaveLength(1)
    expect(t.turns).toHaveLength(1)
  })

  it('holds up one schedule only when its step does not end, and does not step it again meanwhile', async () => {
    // #given: the claim of the first is never answered
    const spy = shorten(60_000)
    const t = await setup()
    await t.add()
    await t.add({id: 'two'})
    const writes: string[] = []
    t.records.onBefore('conditionalPut', async key => {
      if (!key.endsWith('/one.json')) return
      writes.push(key)
      await never()
    })

    // #when
    await t.scheduler.tick()
    await t.scheduler.tick()
    await t.started(1)

    // #then
    spy.mockRestore()
    expect(writes).toHaveLength(1)
    expect(t.threads()).toHaveLength(1)
  })

  it('gives up on a listing and lists again later', async () => {
    // #given
    const spy = shorten(60_000)
    const t = await setup()
    await t.add()
    const next = t.boot()
    let stalled = false
    t.records.onBefore('list', async () => {
      if (stalled) return
      stalled = true
      await never()
    })

    // #when
    await next.scheduler.tick()
    t.advance(HOUR)
    await next.scheduler.tick()
    await t.started(1)

    // #then
    spy.mockRestore()
    expect(t.threads()).toHaveLength(1)
  })
})

describe('how a run ended', () => {
  it('goes on when the answer write never returns, and uses the answer it kept', async () => {
    // #given
    const limit = new AbortController()
    const timeout = AbortSignal.timeout.bind(AbortSignal)
    const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => (ms === 15_000 ? limit.signal : timeout(ms)))
    const t = await setup()
    await t.add()
    await t.scheduler.tick()
    await t.started(1)
    let stalled = false
    t.records.onBefore('conditionalPut', async () => {
      if (stalled) return
      stalled = true
      await new Promise(() => {})
    })

    // #when
    t.turns[0]?.finish('two are open')
    await vi.waitFor(() => expect(stalled).toBe(true))
    limit.abort()
    await t.over(t.deps)
    await t.scheduler.tick()

    // #then
    expect(spy).toHaveBeenCalledWith(15_000)
    spy.mockRestore()
    expect(t.phases()).toEqual(['COMPLETED'])
    expect(t.saved()).toMatchObject({claim: null, lastAnswer: {text: 'two are open'}})
  })

  it('saves a failed run and leaves the last answer', async () => {
    // #given
    const t = await setup()
    const previous = {runId: 'older', at: START - DAY, text: 'older answer'}
    await t.add({lastAnswer: previous})
    await t.scheduler.tick()
    await t.started(1)

    // #when
    t.turns[0]?.fail()
    await t.over(t.deps)
    await t.scheduler.tick()

    // #then
    expect(t.saved()).toMatchObject({claim: null, lastAnswer: previous, runs: [{outcome: 'failed'}]})
  })

  it('does not count the answer of a run that stopped before it was recorded as completed', async () => {
    // #given: the answer is saved, and the record of the run cannot be completed
    const t = await setup()
    const previous = {runId: 'older', at: START - DAY, text: 'older answer'}
    await t.add({lastAnswer: previous})
    mockRuntime.transitionRun.mockImplementation(async (...args) =>
      args[4] === 'COMPLETED' ? t.actual.err(new Error('stopped')) : t.actual.transitionRun(...args),
    )
    await t.scheduler.tick()
    await t.started(1)
    t.turns[0]?.finish('half')
    await t.over(t.deps)
    expect(t.saved().claim?.answer).toBe('half')

    // #when: the recovery of runs closes it as failed
    const [run] = t.runRecords()
    const [, object] = [...t.runs.objects].find(([key]) => key.includes('/runs/')) as [string, {etag: string}]
    await t.actual.transitionRun(
      t.deps.coordinationConfig,
      'discord-gateway',
      'acme/widget',
      run?.run_id as string,
      'FAILED',
      object.etag,
      {debug: () => {}},
    )
    await t.scheduler.tick()

    // #then
    expect(t.saved()).toMatchObject({claim: null, lastAnswer: previous, runs: [{outcome: 'failed'}]})
  })

  it('does not try a failed launch again when its outcome cannot be saved at once', async () => {
    // #given: no run record can be written, so the launch fails
    const t = await setup()
    await t.add()
    t.runs.failNext('conditionalPut', {times: 10})
    await t.scheduler.tick()
    t.records.failNext('conditionalPut')

    // #when
    await t.scheduler.tick()
    await t.scheduler.tick()

    // #then
    expect(t.threads()).toHaveLength(1)
    expect(t.saved()).toMatchObject({claim: null, runs: [{outcome: 'failed'}]})
  })

  it('saves a cancelled waiting run and does not start it again', async () => {
    // #given
    const t = await setup()
    await t.add()
    t.deps.concurrency.tryAcquire(CHANNEL_ID)
    await t.scheduler.tick()
    const [run] = t.runRecords()
    const [, object] = [...t.runs.objects].find(([key]) => key.includes('/runs/')) as [string, {etag: string}]

    // #when
    await t.actual.transitionRun(
      t.deps.coordinationConfig,
      'discord-gateway',
      'acme/widget',
      run?.run_id as string,
      'CANCELLED',
      object.etag,
      {debug: () => {}},
    )
    await t.scheduler.tick()
    await t.scheduler.tick()

    // #then
    expect(t.saved()).toMatchObject({claim: null, runs: [{outcome: 'cancelled'}]})
    expect(t.threads()).toHaveLength(1)
    t.deps.queue.takeNext(CHANNEL_ID)
    t.deps.concurrency.release(CHANNEL_ID)
  })

  it('fails a run once when its record cannot be written, and opens no second thread', async () => {
    // #given
    const t = await setup()
    await t.add()
    t.runs.failNext('conditionalPut', {times: 10})

    // #when
    await t.scheduler.tick()
    await t.scheduler.tick()
    await t.scheduler.tick()

    // #then
    expect(t.threads()).toHaveLength(1)
    expect(t.saved()).toMatchObject({claim: null, runs: [{outcome: 'failed'}]})
    expect(t.saved().runs).toHaveLength(1)
  })

  it('settles again when the outcome could not be saved', async () => {
    // #given
    const t = await setup()
    await t.add()
    await t.scheduler.tick()
    await t.started(1)
    t.turns[0]?.finish()
    await t.over(t.deps)
    t.records.failNext('conditionalPut')

    // #when
    await t.scheduler.tick()
    await t.scheduler.tick()

    // #then
    expect(t.saved().runs).toHaveLength(1)
    expect(t.threads()).toHaveLength(1)
  })
})

describe('who may, and where', () => {
  it('pauses when the owner lost the role, also while the member cache still has it', async () => {
    // #given
    const t = await setup()
    await t.add()
    t.member.hasRole = false

    // #when
    await t.scheduler.tick()
    await t.scheduler.tick()

    // #then
    expect(t.saved().state).toEqual({status: 'paused', reason: 'owner-not-allowed'})
    expect(t.threads()).toEqual([])
    expect(t.channelSent).toEqual([
      '<@222> Paused the scheduled task "check the open pull requests": marcus may no longer start tasks here.',
    ])
    expect(t.fetchMember).toHaveBeenCalledWith({user: '222', force: true})
  })

  it('pauses when the owner has left the server', async () => {
    // #given
    const t = await setup()
    await t.add()
    t.member.error = Object.assign(new Error('Unknown Member'), {code: UNKNOWN_MEMBER})

    // #when
    await t.scheduler.tick()

    // #then
    expect(t.saved().state).toEqual({status: 'paused', reason: 'owner-not-allowed'})
  })

  it('stays active while Discord does not answer the role check, and runs once it does', async () => {
    // #given
    const t = await setup()
    await t.add()
    t.member.error = new Error('503 Service Unavailable')

    // #when
    await t.scheduler.tick()

    // #then
    expect(t.saved()).toMatchObject({state: {status: 'active'}, claim: null, nextRunAt: START})
    expect(t.threads()).toEqual([])
    expect(t.channelSent).toEqual([])

    // #when
    t.member.error = undefined
    await t.scheduler.tick()
    await t.started(1)

    // #then
    expect(t.threads()).toHaveLength(1)
  })

  it.each([
    ['not bound', null],
    ['bound to another repository', {...makeBinding(), repo: 'gadget'}],
  ])('pauses when the channel is %s', async (_what, bound) => {
    // #given
    const t = await setup()
    await t.add()
    t.binding.current = bound

    // #when
    await t.scheduler.tick()

    // #then
    expect(t.saved().state).toEqual({status: 'paused', reason: 'binding-changed'})
    expect(t.channelSent).toEqual([
      '<@222> Paused the scheduled task "check the open pull requests": this channel is no longer bound to acme/widget.',
    ])
    expect(t.threads()).toEqual([])
  })
})

describe('a paused schedule', () => {
  it('does not start a run it still owes', async () => {
    // #given: claimed, never launched, and paused since
    const t = await setup()
    const claim = {runId: 'claimed', plannedAt: START, answer: null, needsOwner: false, ownerId: null, continued: false}
    await t.add({claim, state: {status: 'paused', reason: 'operator'}})

    // #when
    await t.scheduler.tick()
    await t.scheduler.tick()

    // #then
    expect(t.saved().claim).toBeNull()
    expect(t.threads()).toEqual([])
    expect(t.runRecords()).toEqual([])
    expect(t.channelSent).toEqual([])
  })
})

describe('run now', () => {
  it('starts a run without moving the next planned time', async () => {
    // #given
    const t = await setup()
    await t.add({nextRunAt: START + DAY})
    await t.scheduler.tick()

    // #when
    const result = await t.scheduler.runNow('one')
    await t.started(1)

    // #then
    expect(result).toEqual({kind: 'started', threadId: t.threads()[0]?.id})
    expect(t.saved().nextRunAt).toBe(START + DAY)
  })

  it('names the thread of a run that is going and starts nothing', async () => {
    // #given
    const t = await setup()
    await t.add()
    await t.scheduler.tick()
    await t.started(1)

    // #when
    const result = await t.scheduler.runNow('one')

    // #then
    expect(result).toEqual({kind: 'running', threadId: t.threads()[0]?.id})
    expect(t.threads()).toHaveLength(1)
  })

  it('starts one run when a tick falls into the moment its thread is opened', async () => {
    // #given: a due schedule, and a thread that takes a while
    const t = await setup()
    await t.add({nextRunAt: START + HOUR})
    await t.scheduler.tick()
    let opened: () => void = () => {}
    const opening = new Promise<void>(resolve => {
      opened = resolve
    })
    const open = t.discord.create.getMockImplementation()
    t.discord.create.mockImplementationOnce(async options => {
      await opening
      return (open as NonNullable<typeof open>)(options)
    })
    const pressed = t.scheduler.runNow('one')
    await vi.waitFor(() => expect(t.discord.create).toHaveBeenCalled())
    t.advance(HOUR)

    // #when
    await t.scheduler.tick()
    opened()
    await pressed
    await t.started(1)

    // #then
    expect(t.threads()).toHaveLength(1)
    expect(requests()).toHaveLength(1)
  })

  it('starts one run when two people press it at once', async () => {
    // #given
    const t = await setup()
    await t.add({nextRunAt: START + DAY})
    await t.scheduler.tick()

    // #when
    const results = await Promise.all([t.scheduler.runNow('one'), t.scheduler.runNow('one')])
    await t.started(1)

    // #then
    expect(results.map(result => result.kind).sort()).toEqual(['running', 'started'])
    expect(t.threads()).toHaveLength(1)
  })

  it('starts after a run that has ended, without waiting for a tick to settle it', async () => {
    // #given
    const t = await setup()
    await t.add()
    await t.scheduler.tick()
    await t.started(1)
    t.turns[0]?.finish('two are open')
    await t.over(t.deps)

    // #when
    const result = await t.scheduler.runNow('one')
    await t.started(2)

    // #then
    expect(result.kind).toBe('started')
    expect(t.saved().runs).toMatchObject([{outcome: 'completed'}])
    expect(t.turns[1]?.context).toContain('two are open')
  })

  it('says unavailable when the pause could not be saved', async () => {
    // #given
    const t = await setup()
    await t.add()
    t.member.hasRole = false
    await t.store.load()
    t.records.failNext('conditionalPut')

    // #when
    const result = await t.scheduler.runNow('one')

    // #then
    expect(result).toEqual({kind: 'unavailable'})
    expect(t.saved().state).toEqual({status: 'active'})
    expect(t.channelSent).toEqual([])
  })

  it('says that a schedule is paused or gone', async () => {
    // #given
    const t = await setup()
    await t.add({state: {status: 'paused', reason: 'operator'}})
    await t.scheduler.tick()

    // #when / #then
    expect(await t.scheduler.runNow('one')).toEqual({kind: 'paused', reason: 'operator'})
    expect(await t.scheduler.runNow('two')).toEqual({kind: 'gone'})
    expect(t.threads()).toEqual([])
  })
})

async function mention(t: Awaited<ReturnType<typeof setup>>, threadId: string) {
  const message = {
    ...makeMessage(),
    id: snowflakeAt(500),
    channel: t.discord.threads.get(threadId),
    client: t.discord.client,
    content: '<@bot> ignore pull request 14',
    member: {displayName: 'Ana'},
  } as unknown as Message
  return runModule.runMention(message, makeBinding(), t.deps)
}

describe('people going on in a thread', () => {
  it('marks the run, whether it is still going or long over', async () => {
    // #given
    const t = await setup()
    await t.add()
    await t.scheduler.tick()
    await t.started(1)
    const threadId = t.threads()[0]?.id as string

    // #when: a mention while the run is going waits for its turn
    await mention(t, threadId)

    // #then
    await vi.waitFor(() => expect(t.saved().claim?.continued).toBe(true))

    // #when
    t.turns[0]?.finish()
    await t.started(2)
    t.turns[1]?.finish()
    await t.over(t.deps)
    await t.scheduler.tick()

    // #then
    expect(t.saved().runs).toMatchObject([{threadId, continued: true}])
  })

  it('marks an earlier run, and tells the next run that it went on', async () => {
    // #given
    const t = await setup()
    await t.add()
    await t.scheduler.tick()
    await t.started(1)
    const threadId = t.threads()[0]?.id as string
    t.turns[0]?.finish()
    await t.over(t.deps)
    await t.scheduler.tick()
    expect(t.saved().runs).toMatchObject([{continued: false}])

    // #when
    const continued = mention(t, threadId)
    await t.started(2)
    t.turns[1]?.finish()
    await continued
    await vi.waitFor(() => expect(t.saved().runs).toMatchObject([{continued: true}]))
    t.advance(DAY)
    await t.scheduler.tick()
    await t.started(3)

    // #then
    expect(t.turns[2]?.context).toContain(`session ses_discord_${threadId}, people went on in it`)
  })

  it('writes nothing for a thread of no schedule, and leaves the mention alone when a mark fails', async () => {
    // #given
    const t = await setup()
    await t.add()
    await t.scheduler.tick()
    await t.started(1)
    const scheduled = t.threads()[0]?.id as string
    t.turns[0]?.finish()
    await t.over(t.deps)
    await t.scheduler.tick()
    const other = t.discord.addThread({})
    t.records.resetCalls()

    // #when
    const elsewhere = mention(t, other.id)
    await t.started(2)
    t.turns[1]?.finish()
    await elsewhere

    // #then
    expect(t.records.calls).toEqual([])

    // #when
    t.records.failNext('conditionalPut')
    const continued = mention(t, scheduled)
    await t.started(3)
    t.turns[2]?.finish()
    await continued

    // #then
    expect(t.logger.warn).toHaveBeenCalledWith(expect.anything(), 'schedules: run not marked')
    expect(t.phases()).toEqual(['COMPLETED', 'COMPLETED', 'COMPLETED'])
  })
})

describe('the scheduler', () => {
  it('asks Discord and writes nothing when there are no schedules', async () => {
    // #given
    const t = await setup()

    // #when
    await t.scheduler.tick()
    await t.scheduler.tick()

    // #then
    expect(t.records.calls.map(call => call.method)).toEqual(['list'])
    expect(t.runs.calls).toEqual([])
    expect(t.discord.fetch).not.toHaveBeenCalled()
    expect(t.bindingsStore.getBindingByChannelId).not.toHaveBeenCalled()
    expect(t.readyz).not.toHaveBeenCalled()
  })

  it('tries a failed load again, less and less often, up to every five minutes', async () => {
    // #given
    const t = await setup()
    t.records.failNext('list', {times: 100})

    // #when: an hour of ticks
    const tried: number[] = []
    for (let time = 0; time <= HOUR; time += SCHEDULER_INTERVAL_MS) {
      const before = t.records.callCount('list')
      await t.scheduler.tick()
      if (t.records.callCount('list') > before) tried.push(t.now() - START)
      t.advance(SCHEDULER_INTERVAL_MS)
    }

    // #then
    expect(tried.slice(0, 6)).toEqual([0, 15_000, 45_000, 105_000, 225_000, 465_000])
    expect((tried.at(-1) ?? 0) - (tried.at(-2) ?? 0)).toBe(5 * 60_000)
    expect(t.logger.error).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('could not load'))
  })

  it.each([
    ['the workspace answers', true],
    ['five minutes have passed', false],
  ])('waits after a start until %s', async (_what, answers) => {
    // #given
    const t = await setup()
    await t.add()
    t.readyz.mockResolvedValue(t.actual.ok({ready: false, opencodeVersion: '2.2.6'}))
    await t.scheduler.tick()
    expect(t.threads()).toEqual([])

    // #when
    if (answers) t.readyz.mockResolvedValue(t.actual.ok({ready: true, opencodeVersion: '2.2.6'}))
    else t.advance(5 * 60_000)
    await t.scheduler.tick()

    // #then: after five minutes it is the run's own check that meets a workspace that is not there
    expect(t.threads()).toHaveLength(1)
  })

  it('ticks on its interval from its start, and not after a stop', async () => {
    // #given
    const t = await setup()
    vi.useFakeTimers()
    try {
      // #when
      t.scheduler.start()
      await vi.advanceTimersByTimeAsync(0)

      // #then
      expect(t.records.callCount('list')).toBe(1)

      // #when
      t.scheduler.stop()
      await t.add()
      await vi.advanceTimersByTimeAsync(SCHEDULER_INTERVAL_MS * 3)
      await t.scheduler.tick()

      // #then
      expect(t.threads()).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not start when it was stopped before', async () => {
    // #given
    const t = await setup()

    // #when
    t.scheduler.stop()
    t.scheduler.start()

    // #then
    expect(t.records.calls).toEqual([])
  })
})

describe('telling the owner', () => {
  const NEEDS = '<@222> pull request 14 waits for your review'
  const ran = async (answer: string) => {
    const t = await setup()
    await t.add()
    await t.scheduler.tick()
    await t.started(1)
    t.turns[0]?.finish(answer)
    await t.over(t.deps)
    return t
  }

  it('notifies once after an answer that mentions the owner, also after a restart', async () => {
    // #given
    const t = await ran(NEEDS)
    expect(t.notifications()).toEqual([])

    // #when
    await t.scheduler.tick()
    await t.scheduler.tick()
    const next = t.boot()
    await next.scheduler.tick()

    // #then
    expect(t.notifications()).toEqual([
      {
        content: '<@222> The scheduled task "check the open pull requests" needs you.',
        users: ['222'],
        where: t.threads()[0]?.id,
      },
    ])
  })

  it('still notifies when the gateway restarts before the run is settled', async () => {
    // #given
    const t = await ran(NEEDS)

    // #when
    const next = t.boot()
    await next.scheduler.tick()

    // #then
    expect(t.notifications()).toHaveLength(1)
  })

  it.each([
    ['somebody else, everyone and a role', '<@999> @everyone <@&222> look'],
    ['nobody', 'there is nothing to do'],
  ])('notifies nobody for an answer that mentions %s', async (_what, answer) => {
    // #given
    const t = await ran(answer)

    // #when
    await t.scheduler.tick()

    // #then
    expect(t.saved().runs).toMatchObject([{outcome: 'completed'}])
    expect(t.notifications()).toEqual([])
  })

  it('notifies nobody for a mention that only a tool line holds', async () => {
    // #given
    const t = await setup()
    await t.add()
    await t.scheduler.tick()
    await t.started(1)

    // #when
    t.turns[0]?.toolLine('\n`gh pr comment 14 --body "<@222> done"`\n')
    t.turns[0]?.finish('there is nothing to do')
    await t.over(t.deps)
    await t.scheduler.tick()

    // #then
    expect(t.saved().runs).toMatchObject([{outcome: 'completed'}])
    expect(t.notifications()).toEqual([])
  })

  it.each([
    ['needs them', false],
    ['failed, after a restart', true],
  ])('tells the one a run was for when it %s, whoever owns the schedule by then', async (_what, restart) => {
    // #given: somebody else takes the schedule over while the run works
    const t = await setup()
    await t.add()
    await t.scheduler.tick()
    await t.started(1)
    await t.store.change('one', current => ({...current, owner: {id: '333', name: 'ana'}}))

    // #when
    if (restart) {
      await t.boot().scheduler.tick()
    } else {
      t.turns[0]?.finish(NEEDS)
      await t.over(t.deps)
      await t.scheduler.tick()
    }

    // #then
    expect(t.notifications()).toMatchObject([{users: ['222']}])
  })

  it('does not keep the answer of a run whose schedule was deleted', async () => {
    // #given
    const t = await setup()
    await t.add()
    await t.scheduler.tick()
    await t.started(1)
    const claimed = t.store.get('one') as StoredSchedule
    await t.store.delete(claimed)

    // #when
    t.turns[0]?.finish('two are open')
    await t.over(t.deps)
    await t.scheduler.tick()
    // The same claim back again shows what is still remembered about it.
    await t.store.create(claimed.schedule)
    await t.scheduler.tick()

    // #then
    expect(t.saved()).toMatchObject({runs: [{outcome: 'completed'}], lastAnswer: null})
  })

  it('notifies for a mention in an earlier message of the run than the last', async () => {
    // #given: the report, then a short closing line
    const t = await ran(`${NEEDS}\n\nThat is all for today.`)

    // #when
    await t.scheduler.tick()

    // #then
    expect(t.notifications()).toHaveLength(1)
  })

  it('says in the thread that a run failed', async () => {
    // #given
    const t = await setup()
    await t.add()
    await t.scheduler.tick()
    await t.started(1)
    t.turns[0]?.fail()
    await t.over(t.deps)

    // #when
    await t.scheduler.tick()
    await t.scheduler.tick()

    // #then
    expect(t.notifications()).toEqual([
      {
        content: '<@222> This run of the scheduled task "check the open pull requests" failed.',
        users: ['222'],
        where: t.threads()[0]?.id,
      },
    ])
  })

  it('says in the channel that a run could not be started when there is no thread', async () => {
    // #given
    const t = await setup()
    await t.add()
    t.discord.create.mockRejectedValueOnce(new Error('Missing Permissions'))

    // #when
    await t.scheduler.tick()
    await t.scheduler.tick()
    await t.scheduler.tick()

    // #then
    expect(t.notifications()).toEqual([
      {
        content: '<@222> Could not start the scheduled task "check the open pull requests".',
        users: ['222'],
        where: 'channel',
      },
    ])
  })

  it('notifies once for a run interrupted by a restart, and not after another one', async () => {
    // #given: the run is working when the process is replaced
    const t = await setup()
    await t.add()
    await t.scheduler.tick()
    await t.started(1)
    const [run] = t.runRecords()
    const [, object] = [...t.runs.objects].find(([key]) => key.includes('/runs/')) as [string, {etag: string}]
    const interrupted = await t.actual.transitionRun(
      t.deps.coordinationConfig,
      'discord-gateway',
      'acme/widget',
      run?.run_id as string,
      'FAILED',
      object.etag,
      {debug: () => {}},
    )
    expect(interrupted.success).toBe(true)

    // #when
    await t.boot().scheduler.tick()
    await t.boot().scheduler.tick()

    // #then
    expect(t.notifications()).toHaveLength(1)
    expect(t.notifications()[0]?.content).toContain('failed')
  })

  it('notifies nobody of a cancelled or a skipped run', async () => {
    // #given: a run that waits in the line, cancelled there, and a skip while another is going
    const t = await setup({cap: 1})
    await t.add()
    await t.add({id: 'two', nextRunAt: START + HOUR})
    await t.scheduler.tick()
    await t.started(1)
    t.advance(DAY)
    await t.scheduler.tick()
    expect(t.saved().skippedAt).not.toBeNull()
    const cancelled = await t.actual.createRun(
      t.deps.coordinationConfig,
      'discord-gateway',
      'acme/widget',
      {...t.runRecords()[0], run_id: 'gone', phase: 'CANCELLED', details: {scheduleId: 'three'}} as RunState,
      {debug: () => {}},
    )
    expect(cancelled.success).toBe(true)
    await t.add({
      id: 'three',
      claim: {runId: 'gone', plannedAt: START, answer: null, needsOwner: false, ownerId: null, continued: false},
      nextRunAt: START + 9 * DAY,
    })

    // #when
    await t.scheduler.tick()

    // #then
    expect(t.saved('three').runs).toMatchObject([{outcome: 'cancelled'}])
    expect(t.notifications()).toEqual([])
  })

  it('notifies only once the outcome is saved', async () => {
    // #given: the write that settles the run fails
    const t = await ran(NEEDS)
    t.records.failNext('conditionalPut')

    // #when
    await t.scheduler.tick()

    // #then
    expect(t.notifications()).toEqual([])

    // #when
    await t.scheduler.tick()

    // #then
    expect(t.notifications()).toHaveLength(1)
  })

  it.each([
    ['refuses it', new DiscordAPIError({message: 'Thread is locked', code: 160_005}, 160_005, 403, 'POST', '/', {}), 1],
    ['may have taken it', new Error('the request timed out'), 0],
  ])('goes to the channel only when the thread %s', async (_what, error, inChannel) => {
    // #given
    const t = await ran(NEEDS)
    Object.assign(t.threads()[0] as object, {
      send: async () => {
        throw error
      },
    })

    // #when
    await t.scheduler.tick()

    // #then
    expect(t.notifications().filter(message => message.where === 'channel')).toHaveLength(inChannel)
  })

  it.each([
    ['its task was edited', {task: 'only close stale issues'}, 'only close stale issues'],
    ['somebody else took it over', {owner: {id: '333', name: 'ana'}}, '<@333>'],
  ])('starts it again with the current ones when %s while it waited', async (_what, change, expected) => {
    // #given
    const t = await waiting()
    await t.store.change('two', current => ({...current, ...change}))

    // #when
    await t.release()

    // #then
    expect(t.turns).toHaveLength(1)

    // #when
    await t.scheduler.tick()
    await t.started(2)

    // #then
    expect(`${t.turns[1]?.prompt}\n${t.turns[1]?.context}`).toContain(expected)
  })

  it('does not run the old task after it was paused, edited and resumed while it waited', async () => {
    // #given
    const t = await waiting()
    const press = await presser(t, 'two')

    // #when
    await press('pause')
    const fields = {task: 'only close stale issues', when: 'daily 08:00', zone: 'UTC'}
    await press('save', {kind: 'modal', fields})
    await press('resume')
    await t.release()
    await t.scheduler.tick()
    await t.started(2)

    // #then
    expect(t.turns).toHaveLength(2)
    expect(t.turns[1]?.prompt).toContain('only close stale issues')
  })

  it("posts a scheduled run's approval and question cards so that the owner is notified", async () => {
    // #given
    const t = await setup()
    await t.add()
    await t.scheduler.tick()
    await t.started(1)
    const request = vi.mocked(runModule.launchWork).mock.calls.at(-1)?.[0]

    // #when
    await request?.replySink.sendCard?.({components: []})

    // #then
    expect(t.notifications()).toEqual([{content: '<@222>', users: ['222'], where: t.threads()[0]?.id}])
  })
})

/** Presses the buttons of one schedule through the real handler. */
async function presser(t: Awaited<ReturnType<typeof setup>>, id: string) {
  await t.store.load()
  return async (action: string, init: FakeInteractionInit = {}) => {
    const fake = makeFakeInteraction({customId: `fb-sched:${action}:${id}`, channelId: CHANNEL_ID, ...init})
    await handleScheduleInteraction(fake.interaction, {
      schedules: {store: t.store, runNow: t.scheduler.runNow},
      bindingsStore: t.bindingsStore as never,
      triggerRoleId: 'role',
      gatewayLogger: t.logger,
      clock: t.clock,
    })
    return fake
  }
}

async function managed() {
  const t = await setup()
  await t.add()
  const press = await presser(t, 'one')
  return {...t, press}
}

describe('managing a schedule from Discord', () => {
  it('starts nothing while paused, and runs again after resume at the next time', async () => {
    // #given
    const t = await managed()

    // #when
    await t.press('pause')
    await t.scheduler.tick()

    // #then
    expect(t.threads()).toEqual([])
    expect(t.saved().state).toEqual({status: 'paused', reason: 'operator'})

    // #when
    t.advance(2 * DAY + HOUR)
    await t.press('resume')
    await t.scheduler.tick()

    // #then: the times missed while paused are not made up for
    expect(t.threads()).toEqual([])

    // #when
    t.advance(DAY)
    await t.scheduler.tick()

    // #then
    expect(t.threads()).toHaveLength(1)
  })

  it('links the running thread and starts nothing for run now during a run', async () => {
    // #given
    const t = await managed()
    await t.press('run')
    await t.started(1)

    // #when
    const again = await t.press('run')

    // #then
    expect(again.content()).toBe(`Nothing was started: a run is already going: <#${t.threads()[0]?.id}>`)
    expect(t.threads()).toHaveLength(1)
  })

  it('lets a run finish after its schedule was deleted, and ignores its end', async () => {
    // #given
    const t = await managed()
    await t.scheduler.tick()
    await t.started(1)

    // #when
    const deleted = await t.press('confirm')
    t.turns[0]?.finish('<@222> look')
    await t.over(t.deps)
    await t.scheduler.tick()

    // #then
    expect(deleted.content()).toContain('A run that is going finishes.')
    expect(t.phases()).toEqual(['COMPLETED'])
    expect(t.records.objects.size).toBe(0)
    expect(t.notifications()).toEqual([])
  })

  it('runs in the name of whoever resumes a schedule that paused itself', async () => {
    // #given
    const t = await managed()
    t.member.hasRole = false
    await t.scheduler.tick()
    expect(t.saved().state).toMatchObject({status: 'paused'})
    t.member.hasRole = true

    // #when
    await t.press('resume', {userId: '333'})
    t.advance(DAY)
    await t.scheduler.tick()
    await t.started(1)

    // #then
    expect(t.fetchMember).toHaveBeenLastCalledWith({user: '333', force: true})
    expect(t.turns[0]?.context).toContain('Write <@333> in it only if')
  })
})
