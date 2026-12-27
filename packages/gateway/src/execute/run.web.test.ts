import type {RunState} from '@fro-bot/runtime'
import type {WebTurnInput} from '../discord/web-threads.js'
import type {RunMentionDeps} from './run.js'

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
/* eslint-disable perfectionist/sort-imports -- ./test-helpers.js must import before any real module
   it mocks, to register vi.mock() side effects before those modules are evaluated */
import {CHANNEL_ID, makeBinding, makeDeps, mockRunOpenCodeCoreV2, mockRuntime, setupHappyPath} from './test-helpers.js'
import {cancelRun, createInFlightCancels} from './cancel.js'
import {createConcurrencyRegistry} from './concurrency.js'
import * as promptModule from './prompt.js'
import {makeFakeDiscord} from '../discord/test-helpers.js'
import {createWebThreads} from '../discord/web-threads.js'
import {createChannelQueue} from './queue.js'
import {abortRegistry} from './abort-registry.js'
import {makeStoredRuns} from './stored-runs.fixture.js'
/* eslint-enable perfectionist/sort-imports */

// ---------------------------------------------------------------------------
// Turns asked for on the web: real thread request, real line, real run records; the OpenCode loop is held.
// ---------------------------------------------------------------------------

let drain: () => Promise<unknown> = async () => {}

async function setup() {
  const actual = await vi.importActual<typeof import('@fro-bot/runtime')>('@fro-bot/runtime')
  setupHappyPath()
  vi.mocked(promptModule.buildDiscordPrompt).mockImplementation(({messageText}) => messageText)
  mockRuntime.createRun.mockImplementation(actual.createRun)
  mockRuntime.transitionRun.mockImplementation(actual.transitionRun)

  /** What a web subscriber of each run would see, in order. */
  const seen: string[] = []
  const finals = new Map<string, string>()
  const observeRunOutput = (runId: string, text: string, options?: {final?: boolean}) => {
    if (options?.final !== true) return
    finals.set(runId, text)
    seen.push(`output ${runId}`)
  }
  const runObserver = {
    observe: async (state: RunState) => {
      seen.push(`${state.phase} ${state.run_id}`)
    },
  }

  const turns: {prompt: string; finish: () => void}[] = []
  mockRunOpenCodeCoreV2.mockImplementation(
    async params =>
      new Promise<void>((resolve, reject) => {
        params.signal.addEventListener('abort', () => reject(new Error('aborted')), {once: true})
        turns.push({
          prompt: params.promptText,
          finish: () => {
            params.sink.append(`answer ${turns.length}`)
            resolve()
          },
        })
      }),
  )

  const store = makeStoredRuns()
  const deps = makeDeps({
    coordinationConfig: store.config,
    concurrency: createConcurrencyRegistry(2),
    queue: createChannelQueue(),
    observeRunOutput,
    runObserver,
  })
  const discord = makeFakeDiscord(CHANNEL_ID)
  const webThreads = createWebThreads(discord.client, deps)
  const {launchWork} = await import('./run.js')

  let launches = 0
  const launch = async (prompt: string, threadId?: string) => {
    const runId = `web-run-${++launches}`
    const turn = await webThreads.openTurn({
      binding: makeBinding(),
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
  return {deps, store, discord, launch, turns, started, finishAll, seen, finals}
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
