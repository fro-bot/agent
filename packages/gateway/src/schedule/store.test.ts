import type {Schedule, ScheduleRun, ScheduleStore, StoredSchedule} from './store.js'

import {describe, expect, it, vi} from 'vitest'
import {createTestObjectStore, type TestObjectStore} from '../web/auth/test-object-store.js'
import {createScheduleStore} from './store.js'

const CHANNEL = '111111111111111111'
const storeConfig = {enabled: true, bucket: 'test-bucket', region: 'us-east-1', prefix: 'fro-bot-state'}
const FOLDER = 'fro-bot-state/discord-gateway/_schedules/schedules/'
const keyOf = (id: string): string => `${FOLDER}${id}.json`

function makeSchedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    schemaVersion: 1,
    id: 'one',
    channelId: CHANNEL,
    repository: {owner: 'acme', repo: 'widget'},
    owner: {id: '222', name: 'marcus'},
    task: 'check the open pull requests',
    when: 'daily 08:00',
    cron: '0 8 * * *',
    timeZone: 'UTC',
    state: {status: 'active'},
    nextRunAt: 1_800_000_000_000,
    claim: null,
    runs: [],
    skippedAt: null,
    lastAnswer: null,
    savedBy: {id: '222', name: 'marcus'},
    savedAt: 1_700_000_000_000,
    ...overrides,
  }
}

function makeRun(runId: string): ScheduleRun {
  return {runId, plannedAt: 1, outcome: 'completed', threadId: 't', sessionId: 's', continued: false}
}

function setup(objectStore: TestObjectStore = createTestObjectStore()) {
  const logger = {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()}
  const open = (): ScheduleStore =>
    createScheduleStore({adapter: objectStore.adapter, storeConfig, identity: 'discord-gateway', logger})
  return {objectStore, logger, open, store: open()}
}

async function create(store: ScheduleStore, schedule: Schedule = makeSchedule()): Promise<StoredSchedule> {
  const created = await store.create(schedule)
  if (created.success === false) throw new Error(created.error.kind)
  return created.data
}

async function loaded(open: () => ScheduleStore): Promise<ScheduleStore> {
  const store = open()
  const result = await store.load()
  if (result.success === false) throw result.error
  return store
}

describe('createScheduleStore', () => {
  it('keeps what one process wrote for the next, through update and delete', async () => {
    // #given
    const {objectStore, store, open} = setup()
    const schedule = makeSchedule({
      claim: {runId: 'r2', plannedAt: 2, answer: null, needsOwner: false, ownerId: null, continued: false},
      runs: [makeRun('r1')],
      lastAnswer: {runId: 'r1', at: 3, text: 'two are open'},
    })

    // #when
    await create(store, schedule)
    const second = await loaded(open)

    // #then
    expect([...objectStore.objects.keys()]).toEqual([keyOf('one')])
    expect(second.get('one')?.schedule).toEqual(schedule)

    // #when
    const updated = await second.update(second.get('one') as StoredSchedule, {
      ...schedule,
      state: {status: 'active'},
      task: 'new',
    })
    const third = await loaded(open)

    // #then
    expect(updated.success).toBe(true)
    expect(third.get('one')?.schedule.task).toBe('new')

    // #when
    const deleted = await third.delete(third.get('one') as StoredSchedule)

    // #then
    expect(deleted.success).toBe(true)
    expect(third.list()).toEqual([])
    expect((await loaded(open)).list()).toEqual([])
  })

  it('lists the schedules of one channel apart from the others and from other records', async () => {
    // #given
    const {objectStore, store, open} = setup()
    await create(store)
    await create(store, makeSchedule({id: 'two', channelId: '333'}))
    objectStore.seed('fro-bot-state/discord-gateway/acme/widget/runs/x.json', '{}')

    // #when
    const second = await loaded(open)

    // #then
    expect(second.list()).toHaveLength(2)
    expect(second.listForChannel('333').map(record => record.schedule.id)).toEqual(['two'])
  })

  it.each(['create', 'update'] as const)('counts a %s that was already made as saved', async operation => {
    // #given: the store made the write, and refuses the retry of it
    const {objectStore, store} = setup()
    const from = operation === 'update' ? await create(store) : null
    const write = objectStore.adapter.conditionalPut as NonNullable<typeof objectStore.adapter.conditionalPut>
    vi.spyOn(objectStore.adapter, 'conditionalPut').mockImplementationOnce(async (...args) => {
      await write(...args)
      return write(...args)
    })
    const next = makeSchedule({task: 'new'})

    // #when
    const result = from === null ? await store.create(next) : await store.update(from, next)

    // #then
    expect(result.success && result.data.schedule).toEqual(next)
    expect(store.get('one')?.schedule).toEqual(next)
  })

  it('reads a claim written before it had an owner or a mention mark', async () => {
    // #given
    const {objectStore, open} = setup()
    const claim = {runId: 'r', plannedAt: 1, answer: null, continued: false}
    objectStore.seed(keyOf('one'), JSON.stringify({...makeSchedule(), claim}))

    // #when
    const store = await loaded(open)

    // #then
    expect(store.get('one')?.schedule.claim).toEqual({...claim, needsOwner: false, ownerId: null})
  })

  it('creates only when absent', async () => {
    // #given
    const {store} = setup()
    const first = await create(store)

    // #when
    const again = await store.create(makeSchedule({task: 'other'}))

    // #then
    expect(again).toEqual({success: false, error: {kind: 'refused', current: first}})
    expect(store.get('one')).toEqual(first)
  })

  it("refuses the second of two updates from one version and shows it the first one's data", async () => {
    // #given
    const {store} = setup()
    const from = await create(store)
    await store.update(from, makeSchedule({task: 'from the tick'}))

    // #when
    const second = await store.update(from, makeSchedule({task: 'from the button'}))

    // #then
    expect(second.success === false && second.error.kind === 'refused' && second.error.current?.schedule.task).toBe(
      'from the tick',
    )
    expect(store.get('one')?.schedule.task).toBe('from the tick')
  })

  it('reloads the one record another writer changed', async () => {
    // #given
    const {objectStore, store} = setup()
    const from = await create(store)
    objectStore.seed(keyOf('one'), JSON.stringify(makeSchedule({task: 'changed elsewhere'})))

    // #when
    const deleted = await store.delete(from)

    // #then
    expect(deleted.success === false && deleted.error.kind).toBe('refused')
    expect(store.get('one')?.schedule.task).toBe('changed elsewhere')
    expect(objectStore.objects.size).toBe(1)
  })

  it.each(['update', 'delete'] as const)('forgets a record that is gone when it refuses %s', async operation => {
    // #given
    const {objectStore, store} = setup()
    const from = await create(store)
    objectStore.remove(keyOf('one'))

    // #when
    const result = operation === 'update' ? await store.update(from, makeSchedule()) : await store.delete(from)

    // #then
    expect(result).toEqual({success: false, error: {kind: 'refused', current: null}})
    expect(store.get('one')).toBeNull()
    expect(objectStore.objects.size).toBe(0)
  })

  it('reports a write the store did not answer as failed and keeps what it had', async () => {
    // #given
    const {objectStore, store} = setup()
    const from = await create(store)
    objectStore.failNext('conditionalPut')

    // #when
    const result = await store.update(from, makeSchedule({task: 'new'}))

    // #then
    expect(result.success === false && result.error.kind).toBe('failed')
    expect(store.get('one')).toEqual(from)
  })

  it('keeps an answer of 100,000 characters complete', async () => {
    // #given
    const {store, open} = setup()
    const text = 'a'.repeat(100_000)

    // #when
    await create(store, makeSchedule({lastAnswer: {runId: 'r1', at: 1, text}}))

    // #then
    expect((await loaded(open)).get('one')?.schedule.lastAnswer?.text).toBe(text)
  })

  it('does not read the answer of a run that has not been settled as the last answer', async () => {
    // #given
    const {store, open} = setup()
    const previous = {runId: 'r1', at: 1, text: 'older'}
    const from = await create(
      store,
      makeSchedule({
        lastAnswer: previous,
        claim: {runId: 'r2', plannedAt: 2, answer: null, needsOwner: false, ownerId: null, continued: false},
      }),
    )

    // #when
    await store.update(from, {
      ...from.schedule,
      claim: {runId: 'r2', plannedAt: 2, answer: 'newer', needsOwner: false, ownerId: null, continued: false},
    })
    const record = (await loaded(open)).get('one')?.schedule

    // #then
    expect(record?.lastAnswer).toEqual(previous)
    expect(record?.claim?.answer).toBe('newer')
  })

  it('keeps the five newest runs', async () => {
    // #given
    const {store, open} = setup()
    const runs = ['r7', 'r6', 'r5', 'r4', 'r3', 'r2'].map(makeRun)

    // #when
    const created = await create(store, makeSchedule({runs}))

    // #then
    expect(created.schedule.runs.map(run => run.runId)).toEqual(['r7', 'r6', 'r5', 'r4', 'r3'])
    expect((await loaded(open)).get('one')?.schedule.runs).toEqual(created.schedule.runs)
  })

  it.each([
    ['is not JSON', '{"task": "SECRET'],
    ['misses fields', JSON.stringify({id: 'bad', task: 'SECRET'})],
    ['belongs under another key', JSON.stringify(makeSchedule({id: 'elsewhere', task: 'SECRET'}))],
    ['has an unknown version', JSON.stringify({...makeSchedule({id: 'bad', task: 'SECRET'}), schemaVersion: 2})],
  ])('loads the others when one record %s, and logs its id without content', async (_what, data) => {
    // #given
    const {objectStore, logger, store, open} = setup()
    await create(store)
    await create(store, makeSchedule({id: 'two'}))
    objectStore.seed(keyOf('bad'), data)

    // #when
    const second = await loaded(open)

    // #then
    expect(
      second
        .list()
        .map(record => record.schedule.id)
        .sort(),
    ).toEqual(['one', 'two'])
    expect(logger.warn).toHaveBeenCalledWith({scheduleId: 'bad'}, 'schedules: unreadable record skipped')
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('SECRET')
  })

  it.each(['list', 'getObject'] as const)('fails the load when %s fails, and loads on the next try', async method => {
    // #given
    const {objectStore, store, open} = setup()
    await create(store)
    const second = open()
    objectStore.failNext(method)

    // #when
    const first = await second.load()

    // #then
    expect(first.success).toBe(false)
    expect(second.list()).toEqual([])

    // #when
    await second.load()

    // #then
    expect(second.list()).toHaveLength(1)
  })

  it('asks for a complete listing of the schedules and of nothing else', async () => {
    // #given
    const {objectStore} = setup()
    const list = vi.spyOn(objectStore.adapter, 'list')
    const {store} = setup(objectStore)

    // #when
    await store.load()

    // #then
    expect(list).toHaveBeenCalledWith(FOLDER, {requireComplete: true})
  })
})
