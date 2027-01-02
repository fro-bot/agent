/**
 * Schedules in the object store: one object per schedule, in a folder of their own under the gateway's identity,
 * holding everything about it. The gateway loads them once, keeps them in memory with their ETags, and writes only on
 * a condition, so that a button and a tick cannot undo each other. One gateway per object store is assumed.
 */

import type {ObjectStoreAdapter, ObjectStoreConfig, ObjectStoreOperationError, Result} from '@fro-bot/runtime'
import type {GatewayLogger} from '../discord/client.js'

import {isDeepStrictEqual} from 'node:util'
import {buildObjectStoreKey, err, isPreconditionFailedError, ok} from '@fro-bot/runtime'
import {Either, Schema} from 'effect'

/** How many ended runs a record keeps, newest first. */
export const SCHEDULE_RUN_HISTORY = 5

// Stands where a repository would in the key. A GitHub login has no underscore, so no repository can share it.
const FOLDER = '_schedules'

const Person = Schema.Struct({id: Schema.String, name: Schema.String})

const ScheduleRunSchema = Schema.Struct({
  runId: Schema.String,
  plannedAt: Schema.Number,
  outcome: Schema.Literal('completed', 'failed', 'cancelled'),
  threadId: Schema.NullOr(Schema.String),
  sessionId: Schema.NullOr(Schema.String),
  /** Whether people went on in the run's thread. */
  continued: Schema.Boolean,
})

// Times are epoch milliseconds.
const ScheduleSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  id: Schema.String,
  channelId: Schema.String,
  repository: Schema.Struct({owner: Schema.String, repo: Schema.String}),
  /** In whose name the runs are. */
  owner: Person,
  task: Schema.String,
  /** What was typed; `cron` is what it was read as. */
  when: Schema.String,
  cron: Schema.String,
  timeZone: Schema.String,
  state: Schema.Union(
    Schema.Struct({status: Schema.Literal('active')}),
    Schema.Struct({
      status: Schema.Literal('paused'),
      reason: Schema.Literal('operator', 'owner-not-allowed', 'binding-changed'),
    }),
  ),
  nextRunAt: Schema.Number,
  /**
   * The run the schedule owes or has under way. `answer` is saved before the run is recorded as completed and counts
   * for nothing until it is: whoever settles the run moves it to `lastAnswer` only then.
   */
  claim: Schema.NullOr(
    Schema.Struct({
      runId: Schema.String,
      plannedAt: Schema.Number,
      answer: Schema.NullOr(Schema.String),
      /** The answer mentioned the owner, who is told when the run is settled. */
      needsOwner: Schema.optionalWith(Schema.Boolean, {default: () => false}),
      /** Who the run was launched for, and who is told of it. Null in a claim written before this was kept. */
      ownerId: Schema.optionalWith(Schema.NullOr(Schema.String), {default: () => null}),
      continued: Schema.Boolean,
    }),
  ),
  runs: Schema.Array(ScheduleRunSchema),
  /** The planned time last skipped because the run before was still going. */
  skippedAt: Schema.NullOr(Schema.Number),
  /** The answer of the last run that completed. */
  lastAnswer: Schema.NullOr(Schema.Struct({runId: Schema.String, at: Schema.Number, text: Schema.String})),
  /** The person who last saved the schedule. The scheduler's own writes leave both as they are. */
  savedBy: Person,
  savedAt: Schema.Number,
})

export type Schedule = typeof ScheduleSchema.Type
export type ScheduleRun = typeof ScheduleRunSchema.Type

/** A schedule and the version of it that was read. */
export interface StoredSchedule {
  readonly schedule: Schedule
  readonly etag: string
}

/** What became of a {@link ScheduleStore.change}. */
export type ScheduleChange = 'saved' | 'unchanged' | 'gone' | 'failed'

/** What a schedule is called where its whole task does not fit. */
export function scheduleTitle(task: string): string {
  const line = task.trim().split('\n', 1)[0]?.trim() ?? ''
  return line.length > 100 ? `${line.slice(0, 99)}…` : line
}

export type ScheduleWriteError =
  /** The stored record was no longer that version. It has been reloaded; `current` is null when there is none. */
  {readonly kind: 'refused'; readonly current: StoredSchedule | null} | {readonly kind: 'failed'; readonly error: Error}

export interface ScheduleStore {
  /** Reads every schedule into memory, or fails when the store could not be read completely. */
  readonly load: () => Promise<Result<void, Error>>
  /** Whether a load has succeeded. Until then the schedules here are not all there are. */
  readonly loaded: () => boolean
  /** Writes what `edit` makes of the schedule as it is now, again when another write got in between. `null`: leave it. */
  readonly change: (id: string, edit: (schedule: Schedule) => Schedule | null) => Promise<ScheduleChange>
  readonly get: (id: string) => StoredSchedule | null
  readonly list: () => readonly StoredSchedule[]
  readonly listForChannel: (channelId: string) => readonly StoredSchedule[]
  readonly create: (schedule: Schedule) => Promise<Result<StoredSchedule, ScheduleWriteError>>
  /** `next` replaces `from` and keeps its id. */
  readonly update: (from: StoredSchedule, next: Schedule) => Promise<Result<StoredSchedule, ScheduleWriteError>>
  readonly delete: (from: StoredSchedule) => Promise<Result<void, ScheduleWriteError>>
}

export interface ScheduleStoreDeps {
  readonly adapter: ObjectStoreAdapter
  readonly storeConfig: ObjectStoreConfig
  readonly identity: string
  readonly logger: GatewayLogger
}

const decodeSchedule = Schema.decodeUnknownEither(Schema.parseJson(ScheduleSchema))

/** Whether the store answered that there is no such object. */
export function isMissing(error: Error): boolean {
  const {errorCode, errorName} = error as Partial<ObjectStoreOperationError>
  const code = errorCode ?? errorName
  return code === 'NoSuchKey' || code === 'NotFound'
}

function failed(error: Error): Result<never, ScheduleWriteError> {
  return err({kind: 'failed', error})
}

const unsupported = (): Error => new Error('Object store adapter does not support conditional records')

export function createScheduleStore({adapter, storeConfig, identity, logger}: ScheduleStoreDeps): ScheduleStore {
  const records = new Map<string, StoredSchedule>()
  let complete = false

  function keyFor({id}: Schedule): Result<string, Error> {
    return buildObjectStoreKey(storeConfig, identity, FOLDER, 'schedules', `${id}.json`)
  }

  /** `ok(null)` for a record that is gone or cannot be parsed; `err` only when the store did not answer. */
  async function read(key: string): Promise<Result<StoredSchedule | null, Error>> {
    if (adapter.getObject === undefined) return err(unsupported())
    const object = await adapter.getObject(key)
    if (object.success === false) return isMissing(object.error) ? ok(null) : err(object.error)

    // The decode error quotes the record, which holds the task and the answers, so it is dropped.
    const parsed = decodeSchedule(object.data.data)
    if (Either.isRight(parsed)) {
      const expected = keyFor(parsed.right)
      if (expected.success && expected.data === key) return ok({schedule: parsed.right, etag: object.data.etag})
    }
    const scheduleId = key.slice(key.lastIndexOf('/') + 1, -'.json'.length)
    logger.warn({scheduleId}, 'schedules: unreadable record skipped')
    return ok(null)
  }

  async function load(): Promise<Result<void, Error>> {
    const folder = buildObjectStoreKey(storeConfig, identity, FOLDER, 'schedules')
    if (folder.success === false) return err(folder.error)
    const listed = await adapter.list(folder.data, {requireComplete: true})
    if (listed.success === false) return err(listed.error)

    const found: StoredSchedule[] = []
    for (const key of listed.data) {
      const record = await read(key)
      if (record.success === false) return err(record.error)
      if (record.data !== null) found.push(record.data)
    }

    // One already in memory was written while this was reading, and is newer.
    for (const record of found) {
      if (records.has(record.schedule.id) === false) records.set(record.schedule.id, record)
    }
    complete = true
    return ok(undefined)
  }

  async function reloadAfterRefusal(key: string, id: string): Promise<Result<never, ScheduleWriteError>> {
    const reloaded = await read(key)
    if (reloaded.success === false) return failed(reloaded.error)
    if (reloaded.data === null) records.delete(id)
    else records.set(id, reloaded.data)
    return err({kind: 'refused', current: reloaded.data})
  }

  async function put(
    schedule: Schedule,
    condition: {readonly ifMatch?: string; readonly ifNoneMatch?: '*'},
  ): Promise<Result<StoredSchedule, ScheduleWriteError>> {
    if (adapter.conditionalPut === undefined) return failed(unsupported())
    const key = keyFor(schedule)
    if (key.success === false) return failed(key.error)

    const saved: Schedule = {...schedule, runs: schedule.runs.slice(0, SCHEDULE_RUN_HISTORY)}
    const written = await adapter.conditionalPut(key.data, JSON.stringify(saved), condition)
    if (written.success === false) {
      const refused = isPreconditionFailedError(written.error) || isMissing(written.error)
      if (!refused) return failed(written.error)
      const reloaded = await reloadAfterRefusal(key.data, saved.id)
      // Already as asked: the write was made, its answer was lost, and the retry of it was refused.
      const current = !reloaded.success && reloaded.error.kind === 'refused' ? reloaded.error.current : null
      return current !== null && isDeepStrictEqual(current.schedule, saved) ? ok(current) : reloaded
    }

    const stored = {schedule: saved, etag: written.data.etag}
    records.set(saved.id, stored)
    return ok(stored)
  }

  async function remove({schedule, etag}: StoredSchedule): Promise<Result<void, ScheduleWriteError>> {
    if (adapter.conditionalDelete === undefined) return failed(unsupported())
    const key = keyFor(schedule)
    if (key.success === false) return failed(key.error)

    const deleted = await adapter.conditionalDelete(key.data, {ifMatch: etag})
    if (deleted.success === false) {
      const refused = isPreconditionFailedError(deleted.error) || isMissing(deleted.error)
      return refused ? reloadAfterRefusal(key.data, schedule.id) : failed(deleted.error)
    }

    records.delete(schedule.id)
    return ok(undefined)
  }

  async function change(id: string, edit: (schedule: Schedule) => Schedule | null): Promise<ScheduleChange> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const stored = records.get(id)
      if (stored === undefined) return 'gone'
      const next = edit(stored.schedule)
      if (next === null) return 'unchanged'
      const written = await put(next, {ifMatch: stored.etag})
      if (written.success) return 'saved'
      if (written.error.kind === 'failed') return 'failed'
    }
    return 'failed'
  }

  return {
    load,
    loaded: () => complete,
    change,
    get: id => records.get(id) ?? null,
    list: () => [...records.values()],
    listForChannel: channelId => [...records.values()].filter(record => record.schedule.channelId === channelId),
    create: async schedule => put(schedule, {ifNoneMatch: '*'}),
    update: async (from, next) => put(next, {ifMatch: from.etag}),
    delete: remove,
  }
}
