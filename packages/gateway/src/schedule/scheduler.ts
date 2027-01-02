/**
 * Starts due scheduled tasks and settles what became of them.
 *
 * A planned run is claimed in its schedule's record before anything is started, and the run's own record decides what
 * became of it, at every tick and after a restart. All this process adds is which claimed runs it launched itself.
 */

import type {Client, Message} from 'discord.js'
import type {BindingsStore} from '../bindings/store.js'
import type {GatewayLogger} from '../discord/client.js'
import type {RunMentionDeps} from '../execute/run.js'
import type {Schedule, ScheduleRun, ScheduleStore, StoredSchedule} from './store.js'

import {getRunKey, parseRunState, readLock, toErrorMessage} from '@fro-bot/runtime'
import {ChannelType, DiscordAPIError, RESTJSONErrorCodes} from 'discord.js'

import {notifyUser, sendMessage} from '../discord/io.js'
import {checkTriggerRole} from '../discord/mentions.js'
import {splitMessage} from '../discord/web-prompt.js'
import {isRunLive, isRunQuarantined} from '../execute/live-run-registry.js'
import {createThreadRequest, launchWork, threadSessionId} from '../execute/run.js'
import {unlessAborted} from '../execute/session-store.js'
import {runContext} from './earlier-runs.js'
import {isMissing, scheduleTitle} from './store.js'
import {nextTimes} from './when.js'

export const SCHEDULER_INTERVAL_MS = 15_000
/** After a start, how long due runs wait for the workspace to answer. */
const WORKSPACE_WAIT_MS = 5 * 60_000
const LOAD_RETRY_MAX_MS = 5 * 60_000
/** For the reads that decide whether a run may start, and for reading what became of one. */
const CHECK_LIMIT_MS = 10_000
/** How long a tick waits for one schedule, or for the listing, before it goes on without it. */
const TICK_WAIT_MS = 60_000
const THREAD_NAME_MAX = 100
const MESSAGE_MAX = 2_000

export type PauseReason = Extract<Schedule['state'], {readonly status: 'paused'}>['reason']

export type RunNowResult =
  | {readonly kind: 'started' | 'running'; readonly threadId: string | null}
  /** There is no room for it. It starts when there is. */
  | {readonly kind: 'waiting'}
  | {readonly kind: 'paused'; readonly reason: PauseReason}
  /** `unavailable`: a check or a write got no answer, and nothing was started. */
  | {readonly kind: 'failed' | 'unavailable' | 'gone'}

export interface Scheduler {
  readonly start: () => void
  readonly stop: () => void
  /** One pass over the schedules. Never overlaps itself. */
  readonly tick: () => Promise<void>
  /** Starts a run without moving the next planned time. */
  readonly runNow: (scheduleId: string) => Promise<RunNowResult>
  /** Somebody asked for more in a thread: mark the run it belongs to, if any. Never throws. */
  readonly noteThreadContinued: (threadId: string) => void
}

export interface SchedulerDeps {
  readonly store: ScheduleStore
  readonly bindingsStore: Pick<BindingsStore, 'getBindingByChannelId'>
  readonly client: Client
  /** The deps mentions and web launches run with. */
  readonly run: RunMentionDeps
  readonly triggerRoleId: string | null
  readonly logger: GatewayLogger
  readonly clock?: () => number
}

type Claim = NonNullable<Schedule['claim']>

interface RunRecord {
  readonly phase: 'none' | 'waiting' | 'began' | 'never-began' | ScheduleRun['outcome']
  readonly threadId: string | null
  readonly startedAt: number
}

/**
 * `launched`: its record has not ended. `ended`: the run is over, whatever the record says. `failed`: it could not be
 * launched. `no-room`: it was refused and is to be tried again.
 */
type Launch = 'launched' | 'ended' | 'failed' | 'no-room'

const isEnded = (phase: RunRecord['phase']): phase is ScheduleRun['outcome'] =>
  phase === 'completed' || phase === 'failed' || phase === 'cancelled'

function threadName(task: string, at: number, timeZone: string): string {
  const date = new Intl.DateTimeFormat('sv-SE', {timeZone, dateStyle: 'short'}).format(at)
  return `${scheduleTitle(task).slice(0, THREAD_NAME_MAX - date.length - 3)} · ${date}`
}

export function createScheduler(deps: SchedulerDeps): Scheduler {
  const {store, bindingsStore, client, run, triggerRoleId, logger, clock = Date.now} = deps
  const launches = new Map<string, Launch>()
  /** Threads of runs started here, which a claim does not record. */
  const threads = new Map<string, string>()
  /** Answers of runs that are not settled, for one the store did not take. */
  const answers = new Map<string, Pick<Claim, 'answer' | 'needsOwner'>>()
  let timer: ReturnType<typeof setInterval> | undefined
  let stopped = false
  let ticking = false
  /**
   * The one operation under way on each schedule: a tick's step or a run now. Never two, so that a run cannot be
   * settled, told of, paused or launched twice, also when a tick has given up waiting for a step.
   */
  const busy = new Map<string, Promise<unknown>>()
  let loaded = false
  let loadAfter = 0
  let loadRetry = SCHEDULER_INTERVAL_MS
  let startedAt: number | undefined
  let workspaceAnswered = false

  const after = (schedule: Schedule, time: number): number =>
    nextTimes(schedule.cron, schedule.timeZone, time, 1)[0] ?? Number.MAX_SAFE_INTEGER

  function forget(runId: string): void {
    launches.delete(runId)
    threads.delete(runId)
    answers.delete(runId)
  }

  /** `null` when the record could not be read, which says nothing about the run. */
  async function readRun(schedule: Schedule, runId: string): Promise<RunRecord | null> {
    const {storeAdapter} = run.coordinationConfig
    const {owner, repo} = schedule.repository
    const key = getRunKey(run.coordinationConfig, run.identity, `${owner}/${repo}`, runId)
    if (!key.success || storeAdapter.getObject === undefined) return null
    // The signal aborts the request; the race is for an adapter that does not answer it.
    const limit = AbortSignal.timeout(CHECK_LIMIT_MS)
    const object = await unlessAborted(storeAdapter.getObject(key.data, {signal: limit}), limit)
    if (object === undefined) return null
    if (!object.success) return isMissing(object.error) ? {phase: 'none', threadId: null, startedAt: 0} : null
    const parsed = parseRunState(object.data.data)
    if (!parsed.success) return null

    const {phase, details} = parsed.data
    const found = {threadId: parsed.data.thread_id || null, startedAt: Date.parse(parsed.data.started_at)}
    if (phase === 'PENDING') return {...found, phase: 'waiting'}
    if (phase === 'ACKNOWLEDGED' || phase === 'EXECUTING') return {...found, phase: 'began'}
    if (phase === 'COMPLETED') return {...found, phase: 'completed'}
    if (details.neverBegan === true) return {...found, phase: 'never-began'}
    return {...found, phase: phase === 'FAILED' ? 'failed' : 'cancelled'}
  }

  /** Posts in the run's thread, or in the channel when there is none, and notifies the owner. Never throws. */
  async function tell(schedule: Schedule, userId: string, threadId: string | null, content: string): Promise<void> {
    for (const id of threadId === null ? [schedule.channelId] : [threadId, schedule.channelId]) {
      const channel = await client.channels.fetch(id).catch(() => null)
      if (channel?.isSendable() !== true) continue
      const sent = await notifyUser(channel, userId, {content}, logger)
      // Only a refusal goes on to the channel: after any other failure the message may have been posted.
      if (sent.success || !(sent.error instanceof DiscordAPIError)) return
    }
    logger.warn({scheduleId: schedule.id}, 'schedules: could not tell the owner')
  }

  /**
   * The one place a run's outcome is saved, and the owner told of it: after the save, so once. `null` when it could not
   * be saved: the next tick settles it again.
   */
  async function recordOutcome(
    stored: StoredSchedule,
    claim: Claim,
    outcome: ScheduleRun['outcome'],
    {threadId, startedAt: at}: Pick<RunRecord, 'threadId' | 'startedAt'>,
  ): Promise<StoredSchedule | null> {
    const {schedule} = stored
    const sessionId = threadId === null ? null : threadSessionId(threadId)
    const {runId, plannedAt, continued} = claim
    const {answer, needsOwner} = claim.answer === null ? (answers.get(runId) ?? claim) : claim
    const saved = await store.update(stored, {
      ...schedule,
      claim: null,
      runs: [{runId, plannedAt, outcome, threadId, sessionId, continued}, ...schedule.runs],
      lastAnswer: outcome === 'completed' && answer !== null ? {runId, at, text: answer} : schedule.lastAnswer,
    })
    if (!saved.success) return null
    forget(runId)
    const name = `scheduled task "${scheduleTitle(schedule.task)}"`
    // The person the run was for, who may not be the owner by now.
    const userId = claim.ownerId ?? schedule.owner.id
    if (outcome === 'failed') {
      const what = threadId === null ? `Could not start the ${name}.` : `This run of the ${name} failed.`
      await tell(schedule, userId, threadId, what)
    } else if (outcome === 'completed' && needsOwner) {
      await tell(schedule, userId, threadId, `The ${name} needs you.`)
    }
    return saved.data
  }

  async function noteSkip(stored: StoredSchedule): Promise<void> {
    const {schedule} = stored
    const now = clock()
    if (schedule.state.status !== 'active' || schedule.nextRunAt > now) return
    await store.update(stored, {...schedule, skippedAt: schedule.nextRunAt, nextRunAt: after(schedule, now)})
  }

  /**
   * The settling table. Returns the schedule when its run has ended and is saved, so that it may be due again.
   * A run that began and that this process did not launch counts as failed at once: with one gateway per store it is
   * not running, whether or not its record can be closed. The repo lock keeps the next run from starting too early.
   */
  async function settle(stored: StoredSchedule, claim: Claim): Promise<StoredSchedule | null> {
    // Read before the record: a run that ends while the record is on its way must not be judged by the older record.
    const launch = launches.get(claim.runId)
    const record = await readRun(stored.schedule, claim.runId)
    if (record === null) return null
    const {phase} = record
    if (isEnded(phase)) return recordOutcome(stored, claim, phase, record)

    const over = (launch === 'failed' && phase !== 'began') || (launch === 'ended' && phase === 'waiting')
    if (over || (launch === undefined && phase === 'began')) {
      const threadId = record.threadId ?? threads.get(claim.runId) ?? null
      return recordOutcome(stored, claim, 'failed', {threadId, startedAt: record.startedAt})
    }

    const mine = launch === 'launched' || launch === 'ended'
    if (phase === 'never-began' || (phase === 'waiting' && !mine)) {
      await begin(stored, {runId: crypto.randomUUID(), plannedAt: claim.plannedAt})
    } else if (phase === 'none' && !mine) {
      await begin(stored, claim)
    } else {
      await noteSkip(stored)
    }
    return null
  }

  /** A check that got no answer in time is `unknown`, like one that failed. */
  async function admissible(schedule: Schedule) {
    const answer = await unlessAborted(check(schedule), AbortSignal.timeout(CHECK_LIMIT_MS))
    return answer ?? ({kind: 'unknown'} as const)
  }

  async function check(schedule: Schedule) {
    const bound = await bindingsStore.getBindingByChannelId(schedule.channelId)
    if (!bound.success) return {kind: 'unknown'} as const
    const binding = bound.data
    const {owner, repo} = schedule.repository
    const changed = {kind: 'refused', reason: 'binding-changed'} as const
    if (binding?.channelId !== schedule.channelId || binding.owner !== owner || binding.repo !== repo) return changed
    if (!client.isReady()) return {kind: 'unknown'} as const

    let channel
    try {
      channel = await client.channels.fetch(schedule.channelId)
    } catch (error: unknown) {
      const gone =
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === RESTJSONErrorCodes.UnknownChannel
      return gone ? changed : ({kind: 'unknown'} as const)
    }
    if (channel?.type !== ChannelType.GuildText && channel?.type !== ChannelType.GuildAnnouncement) {
      return {kind: 'unknown'} as const
    }

    const member = await checkTriggerRole(channel.guild, schedule.owner.id, triggerRoleId, logger)
    if (member === 'unknown') return {kind: 'unknown'} as const
    if (member === 'not-allowed') return {kind: 'refused', reason: 'owner-not-allowed'} as const
    return {kind: 'allowed', binding, channel, connected: client} as const
  }

  /**
   * Whether somebody else holds the repo: an unexpired lease of a run that is not working here, or that is held in
   * quarantine. A run working here is waited for in the line. `null` when the lock could not be read.
   */
  async function repoHeld({repository: {owner, repo}}: Schedule): Promise<boolean | null> {
    const limit = AbortSignal.timeout(CHECK_LIMIT_MS)
    const lock = await readLock(run.coordinationConfig, `${owner}/${repo}`, 'repo', limit)
    if (!lock.success) return null
    if (lock.data === null) return false
    const {run_id: holder, acquired_at: since, ttl_seconds: ttl} = lock.data.record
    const working = isRunLive(holder) && !isRunQuarantined(holder)
    return !working && Date.parse(since) + ttl * 1000 > Date.now()
  }

  /** `false` when the pause could not be saved. */
  async function pause(stored: StoredSchedule, reason: PauseReason): Promise<boolean> {
    const {schedule} = stored
    const saved = await store.update(stored, {...schedule, state: {status: 'paused', reason}, claim: null})
    if (!saved.success) return false
    if (schedule.claim !== null) forget(schedule.claim.runId)
    const why =
      reason === 'owner-not-allowed'
        ? `${schedule.owner.name} may no longer start tasks here`
        : `this channel is no longer bound to ${schedule.repository.owner}/${schedule.repository.repo}`
    await tell(
      schedule,
      schedule.owner.id,
      null,
      `Paused the scheduled task "${scheduleTitle(schedule.task)}": ${why}.`,
    )
    return true
  }

  /**
   * Checks that a run may start, claims it, and starts it. Every launch, a second try included, comes through here.
   * The claim is written also when it does not change, so that a schedule changed since the check is not started.
   */
  async function begin(
    stored: StoredSchedule,
    {runId, plannedAt}: Pick<Claim, 'runId' | 'plannedAt'>,
    keepNext = false,
  ): Promise<RunNowResult> {
    const {schedule} = stored
    const previous = schedule.claim?.runId
    if (schedule.state.status === 'paused') {
      // A run that never began is dropped with the claim.
      const dropped = await store.update(stored, {...schedule, claim: null})
      if (dropped.success && previous !== undefined) forget(previous)
      return {kind: 'paused', reason: schedule.state.reason}
    }

    const gate = await admissible(schedule)
    if (gate.kind === 'refused') {
      return (await pause(stored, gate.reason)) ? {kind: 'paused', reason: gate.reason} : {kind: 'unavailable'}
    }
    const held = gate.kind === 'unknown' ? null : await repoHeld(schedule)
    if (gate.kind === 'unknown' || held === null || stopped) return {kind: 'unavailable'}

    const now = clock()
    const due = !keepNext && schedule.nextRunAt <= now
    const refusedBefore = launches.get(runId) === 'no-room'
    // Marked before the claim is visible to anybody, so that nobody takes it for a run of an earlier process.
    launches.set(runId, 'launched')
    const claimed = await store.update(stored, {
      ...schedule,
      claim: {runId, plannedAt, answer: null, needsOwner: false, ownerId: schedule.owner.id, continued: false},
      nextRunAt: due ? after(schedule, now) : schedule.nextRunAt,
      skippedAt: due && refusedBefore ? schedule.nextRunAt : schedule.skippedAt,
    })
    if (!claimed.success) {
      forget(runId)
      return {kind: 'unavailable'}
    }
    if (previous !== undefined && previous !== runId) forget(previous)
    // No thread is opened for a run that could only be refused: it stays due, as with no room.
    if (held) {
      launches.set(runId, 'no-room')
      return {kind: 'waiting'}
    }
    return launch(claimed.data.schedule, runId, gate)
  }

  async function launch(
    schedule: Schedule,
    runId: string,
    {binding, channel, connected}: Extract<Awaited<ReturnType<typeof admissible>>, {readonly kind: 'allowed'}>,
  ): Promise<RunNowResult> {
    const {id, task, owner, channelId} = schedule
    const name = threadName(task, clock(), schedule.timeZone)
    let source: Message | undefined
    try {
      const request = createThreadRequest(
        {
          binding,
          channelId,
          promptText: task,
          surface: 'discord',
          requester: {kind: 'discord-user', userId: owner.id},
          sender: owner.name,
          askUserId: owner.id,
          runId,
          guildId: channel.guildId,
          existingThread: null,
          openThread: async () => {
            // Without a starter message Discord makes a private thread unless told otherwise.
            const thread =
              channel.type === ChannelType.GuildText
                ? await channel.threads.create({name, type: ChannelType.PublicThread})
                : await channel.threads.create({name})
            threads.set(runId, thread.id)
            return thread
          },
          postRequest: async thread => {
            for (const content of splitMessage(task, MESSAGE_MAX)) {
              const sent = await sendMessage<Message>(thread, {content}, logger)
              if (!sent.success) throw sent.error
              source ??= sent.data
            }
          },
          source: () => source,
          messageIds: [],
          client: () => connected,
          // Read when the run starts: people may have gone on in an earlier thread while it waited.
          // The owner stays the one this run was launched for, whose mention its cards and answer are checked for.
          startSession: async () => ({
            title: name,
            context: runContext({...(store.get(id)?.schedule ?? schedule), owner}),
          }),
        },
        run,
      )
      // The mention is looked for in what the agent wrote only: a tool line can hold a command with it.
      const onAnswer = async (answer: string, agentText: string): Promise<void> => {
        const needsOwner = agentText.includes(`<@${owner.id}>`) || agentText.includes(`<@!${owner.id}>`)
        await saveAnswer(id, runId, {answer, needsOwner})
      }
      // The schedule, while it still wants this run: the same task, for the same person.
      const unchanged = (): Schedule | null => {
        const current = store.get(id)?.schedule
        if (current?.claim?.runId !== runId || current.state.status !== 'active') return null
        return current.task === task && current.owner.id === owner.id ? current : null
      }
      // Asked before the run takes the lock: unchanged, the role read again, and the binding it was launched with.
      // Otherwise it is closed as never begun, and starts again with what the schedule says then.
      const mayStillRun = async (): Promise<boolean> => {
        const current = unchanged()
        if (current === null) return false
        const {kind} = await admissible({...current, repository: schedule.repository})
        // Looked at again: the schedule can be changed while the lookups are on their way.
        return kind === 'allowed' && unchanged() !== null
      }
      const admission = await launchWork({...request, scheduleId: id, onAnswer, mayStillRun}, run)
      if (admission.accepted) {
        // `runPromise` never rejects. Only a run that took a slot at once has one.
        // eslint-disable-next-line no-void
        void admission.runPromise?.then(() => {
          if (launches.has(runId)) launches.set(runId, 'ended')
        })
        return {kind: 'started', threadId: threads.get(runId) ?? null}
      }
      if (admission.reason === 'cap' || admission.reason === 'queue-full') {
        launches.set(runId, 'no-room')
        return {kind: 'waiting'}
      }
      if (admission.reason === 'shutting-down') {
        forget(runId)
        return {kind: 'unavailable'}
      }
      logger.warn({scheduleId: id, runId, reason: admission.reason}, 'schedules: the run was refused')
    } catch (error: unknown) {
      logger.error(
        {scheduleId: id, runId, err: error instanceof Error ? error.name : typeof error},
        'schedules: launch failed',
      )
    }
    launches.set(runId, 'failed')
    return {kind: 'failed'}
  }

  async function saveAnswer(id: string, runId: string, answered: Pick<Claim, 'answer' | 'needsOwner'>): Promise<void> {
    answers.set(runId, answered)
    const saved = await store.change(id, schedule =>
      schedule.claim?.runId === runId ? {...schedule, claim: {...schedule.claim, ...answered}} : null,
    )
    if (saved === 'failed') throw new Error('the schedule record was not written')
  }

  function noteThreadContinued(threadId: string): void {
    const mark = (schedule: Schedule): Schedule | null => {
      const {claim, runs} = schedule
      const claimed = claim !== null && !claim.continued && threads.get(claim.runId) === threadId
      if (!claimed && !runs.some(entry => entry.threadId === threadId && !entry.continued)) return null
      return {
        ...schedule,
        claim: claimed ? {...claim, continued: true} : claim,
        runs: runs.map(entry => (entry.threadId === threadId ? {...entry, continued: true} : entry)),
      }
    }
    const marked = store.list().find(({schedule}) => mark(schedule) !== null)
    if (marked === undefined) return
    const warn = (): void => logger.warn({scheduleId: marked.schedule.id, threadId}, 'schedules: run not marked')
    store
      .change(marked.schedule.id, mark)
      .then(saved => {
        if (saved === 'failed') warn()
      })
      .catch(warn)
  }

  async function load(): Promise<boolean> {
    if (loaded) return true
    if (clock() < loadAfter) return false
    const result = await unlessAborted(store.load(), AbortSignal.timeout(TICK_WAIT_MS))
    if (result?.success === true) {
      loaded = true
      return true
    }
    logger.error(
      {err: result?.error.message ?? 'no answer', retryInMs: loadRetry},
      'schedules: could not load them — no scheduled run starts until they are loaded',
    )
    loadAfter = clock() + loadRetry
    loadRetry = Math.min(loadRetry * 2, LOAD_RETRY_MAX_MS)
    return false
  }

  /** So that a run caught up after a restart does not fail because the workspace is still starting. */
  async function workspaceReady(): Promise<boolean> {
    startedAt ??= clock()
    if (workspaceAnswered || store.list().length === 0 || clock() - startedAt >= WORKSPACE_WAIT_MS) return true
    const ready = await run.readyz().catch(() => undefined)
    workspaceAnswered = ready?.success === true && ready.data.ready === true
    return workspaceAnswered
  }

  async function step(id: string): Promise<void> {
    let stored = store.get(id)
    if (stored === null) return
    const {claim} = stored.schedule
    if (claim !== null) stored = await settle(stored, claim)
    if (stored === null) return
    const {state, nextRunAt} = stored.schedule
    if (state.status === 'active' && nextRunAt <= clock()) {
      await begin(stored, {runId: crypto.randomUUID(), plannedAt: nextRunAt})
    }
  }

  /** The caller has seen that nothing else is under way on the schedule. */
  async function alone<T>(id: string, work: () => Promise<T>): Promise<T> {
    const running = work()
    busy.set(
      id,
      running.catch(() => undefined),
    )
    try {
      return await running
    } finally {
      busy.delete(id)
    }
  }

  async function tick(): Promise<void> {
    if (ticking || stopped) return
    ticking = true
    try {
      if (!(await load()) || !(await workspaceReady())) return
      // Nobody will settle a run whose claim is gone, as after a delete. Not while a schedule is being worked on: its
      // claim may be on the way.
      if (busy.size === 0) {
        const claimed = new Set(store.list().map(({schedule}) => schedule.claim?.runId))
        for (const runId of [...launches.keys(), ...threads.keys(), ...answers.keys()]) {
          if (!claimed.has(runId)) forget(runId)
        }
      }
      for (const {schedule} of store.list()) {
        if (stopped) return
        const {id} = schedule
        if (busy.has(id)) continue
        const work = alone(id, async () => step(id)).catch((error: unknown) => {
          logger.error({scheduleId: id, err: toErrorMessage(error)}, 'schedules: tick failed for one')
        })
        await unlessAborted(work, AbortSignal.timeout(TICK_WAIT_MS))
      }
    } catch (error: unknown) {
      logger.error({err: toErrorMessage(error)}, 'schedules: tick failed')
    } finally {
      ticking = false
    }
  }

  async function runNow(scheduleId: string): Promise<RunNowResult> {
    const limit = AbortSignal.timeout(CHECK_LIMIT_MS)
    for (let other = busy.get(scheduleId); other !== undefined; other = busy.get(scheduleId)) {
      await unlessAborted(other, limit)
      if (limit.aborted) return {kind: 'unavailable'}
    }
    return alone(scheduleId, async () => pressed(scheduleId))
  }

  async function pressed(scheduleId: string): Promise<RunNowResult> {
    let stored = store.get(scheduleId)
    if (stored === null) return {kind: 'gone'}
    const {claim} = stored.schedule
    if (claim !== null) {
      // A run that has ended and is not yet settled does not hold this one back.
      const record = await readRun(stored.schedule, claim.runId)
      if (record === null) return {kind: 'unavailable'}
      if (!isEnded(record.phase))
        return {kind: 'running', threadId: record.threadId ?? threads.get(claim.runId) ?? null}
      stored = await recordOutcome(stored, claim, record.phase, record)
      if (stored === null) return {kind: 'unavailable'}
    }
    const {state} = stored.schedule
    if (state.status === 'paused') return {kind: 'paused', reason: state.reason}
    return begin(stored, {runId: crypto.randomUUID(), plannedAt: clock()}, true)
  }

  return {
    start: () => {
      // A stop that landed first (shutdown during startup) wins.
      if (stopped || timer !== undefined) return
      timer = setInterval(() => {
        // eslint-disable-next-line no-void
        void tick()
      }, SCHEDULER_INTERVAL_MS)
      timer.unref()
      // eslint-disable-next-line no-void
      void tick()
    },
    stop: () => {
      stopped = true
      if (timer !== undefined) clearInterval(timer)
      timer = undefined
    },
    tick,
    runNow,
    noteThreadContinued,
  }
}
