/**
 * What a restart leaves of the line: records of requests that never started, closed and told to their threads. The
 * records are written and read by the real run-state code.
 */

import type {Surface} from '@fro-bot/runtime'
import type {BindingsStore} from '../bindings/store.js'
import type {SinkThread} from '../discord/streaming.js'

import {createRun, transitionRun} from '@fro-bot/runtime'
import {describe, expect, it, vi} from 'vitest'

import {closeUnrunRequests, type RecoverStaleRunsDeps} from './recovery.js'
import {toRuntimeLogger} from './runtime-logger.js'
import {makeStoredRuns} from './stored-runs.fixture.js'

const IDENTITY = 'discord-gateway'
const REPO = 'acme/widget'
const logger = {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()}

async function setup() {
  const store = makeStoredRuns()
  const sends = new Map<string, string[]>()
  const deps: RecoverStaleRunsDeps = {
    coordinationConfig: store.config,
    identity: IDENTITY,
    bindingsStore: {
      listBindings: vi.fn().mockResolvedValue({success: true, data: [{owner: 'acme', repo: 'widget'}]}),
    } as unknown as BindingsStore,
    checkRepoQuiescence: vi.fn(),
    resolveThread: async threadId =>
      ({
        send: async ({content}: {content: string}) => {
          sends.set(threadId, [...(sends.get(threadId) ?? []), content])
        },
      }) as unknown as SinkThread,
    logger,
  }
  const admit = async (runId: string, threadId: string, startedAt: Date, surface: Surface = 'discord') => {
    const created = await createRun(
      store.config,
      IDENTITY,
      REPO,
      {
        run_id: runId,
        surface,
        thread_id: threadId,
        entity_ref: REPO,
        phase: 'PENDING',
        started_at: startedAt.toISOString(),
        last_heartbeat: startedAt.toISOString(),
        holder_id: IDENTITY,
        details: {},
      },
      toRuntimeLogger(logger),
    )
    if (created.success === false) throw created.error
    return created.data.etag
  }
  const phases = () => Object.fromEntries(store.records().map(record => [record.run_id, record.phase]))
  return {deps, store, sends, admit, phases}
}

describe('closeUnrunRequests', () => {
  it('closes what waited before this process started, and tells each waiting thread once', async () => {
    // #given two threads with requests waiting, a dashboard run, and a running one, all from the last process
    const {deps, store, sends, admit, phases} = await setup()
    const bootedAt = new Date()
    const before = new Date(bootedAt.getTime() - 5_000)
    await admit('first', 'thread-1', before)
    await admit('second', 'thread-1', before)
    await admit('other', 'thread-2', before)
    await admit('web', '', before, 'web')
    const running = await admit('running', 'thread-3', before)
    await transitionRun(store.config, IDENTITY, REPO, 'running', 'ACKNOWLEDGED', running, toRuntimeLogger(logger))
    // #and one this process has already admitted
    await admit('new', 'thread-4', new Date(bootedAt.getTime() + 1))

    // #when
    await closeUnrunRequests(deps, bootedAt)

    // #then
    expect(phases()).toEqual({
      first: 'FAILED',
      second: 'FAILED',
      other: 'FAILED',
      web: 'FAILED',
      running: 'ACKNOWLEDGED',
      new: 'PENDING',
    })
    const note = 'The bot restarted before your message was run. Please send it again.'
    expect(Object.fromEntries(sends)).toEqual({'thread-1': [note], 'thread-2': [note]})
    expect(deps.checkRepoQuiescence).not.toHaveBeenCalled()
  })

  it('tells a thread before it closes its records', async () => {
    // #given
    const {deps, admit, phases} = await setup()
    await admit('first', 'thread-1', new Date(Date.now() - 5_000))
    let phasesWhenTold: unknown
    const told: RecoverStaleRunsDeps = {
      ...deps,
      resolveThread: async () => ({
        send: async () => {
          phasesWhenTold = phases()
        },
      }),
    }

    // #when
    await closeUnrunRequests(told, new Date())

    // #then
    expect(phasesWhenTold).toEqual({first: 'PENDING'})
    expect(phases()).toEqual({first: 'FAILED'})
  })

  it('leaves a thread it could not tell for the next start', async () => {
    // #given two waiting threads, and a send to one of them that fails
    const {deps, sends, admit, phases} = await setup()
    const before = new Date(Date.now() - 5_000)
    await admit('first', 'thread-1', before)
    await admit('second', 'thread-1', before)
    await admit('other', 'thread-2', before)
    const failing: RecoverStaleRunsDeps = {
      ...deps,
      resolveThread: async threadId =>
        threadId === 'thread-1'
          ? {send: async () => Promise.reject(new Error('unavailable'))}
          : deps.resolveThread(threadId),
    }

    // #when
    await closeUnrunRequests(failing, new Date())

    // #then
    expect(phases()).toEqual({first: 'PENDING', second: 'PENDING', other: 'FAILED'})

    // #when the next start can send
    await closeUnrunRequests(deps, new Date())

    // #then
    expect(phases()).toEqual({first: 'FAILED', second: 'FAILED', other: 'FAILED'})
    expect(sends.get('thread-1')).toHaveLength(1)
    expect(sends.get('thread-2')).toHaveLength(1)
  })

  it('closes the records of a thread that cannot be found', async () => {
    const {deps, admit, phases} = await setup()
    await admit('first', 'thread-1', new Date(Date.now() - 5_000))

    await closeUnrunRequests({...deps, resolveThread: async () => null}, new Date())

    expect(phases()).toEqual({first: 'FAILED'})
  })

  it('tells nothing a second time', async () => {
    // #given
    const {deps, sends, admit} = await setup()
    await admit('first', 'thread-1', new Date(Date.now() - 5_000))
    await closeUnrunRequests(deps, new Date())

    // #when
    await closeUnrunRequests(deps, new Date())

    // #then
    expect(sends.get('thread-1')).toHaveLength(1)
  })
})
