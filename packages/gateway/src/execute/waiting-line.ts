/**
 * The requests waiting for their channel's turn. A channel has one line, shared by its threads and by web launches, and
 * it lives in memory: what a restart leaves of it is closed by `closeUnrunRequests`.
 */

import type {CoordinationConfig, RunState} from '@fro-bot/runtime'
import type {GatewayLogger} from '../discord/client.js'
import type {LaunchWorkRequest, MessageExtras} from './launch-types.js'
import type {ChannelQueue} from './queue.js'
import type {RunTask} from './run.js'

import {toErrorMessage, transitionRun} from '@fro-bot/runtime'

import {toRuntimeLogger} from './runtime-logger.js'
import {endRun} from './web-mirror.js'

export const QUEUED_REPLY = "Queued — I'll start this when it's its turn."
export const JOINED_REPLY = 'Added to the request already waiting in this thread.'
export const DROPPED_BY_CANCEL_NOTICE =
  'The running task was cancelled, so your waiting message was not run. Send it again to run it.'
export const DROPPED_BY_WORKSPACE_RESTART_NOTICE =
  'The workspace restarted, so your waiting message was not run. Please send it again.'
export const DROPPED_BY_CLEAR_NOTICE = 'The queue was cleared, so your waiting message was not run.'
export const DROPPED_BY_CLOSED_THREAD_NOTICE = 'This thread is closed to replies, so your waiting message was not run.'

/** Joined messages stop here; the next one waits as a turn of its own. */
const JOINED_PROMPT_MAX_LENGTH = 16_000

/** What a dropped request says: its drop's notice, until the thread has been told once. */
type Drop = () => string | null

interface Line {
  last: Promise<unknown>
  /** The drops that hit each admission under way; gone with its admission. */
  readonly underWay: Set<Map<string, Drop>>
}

const lines = new WeakMap<object, Map<string, Line>>()

/**
 * Run `admit` after the channel's earlier admissions, so the line keeps the order of arrival and a mention can join a
 * request that is still being admitted. `droppedBy` tells it whether its thread was dropped meanwhile.
 */
export async function inArrivalOrder<T>(
  queue: object,
  channelId: string,
  admit: (droppedBy: (threadId: string | undefined) => Drop | undefined) => Promise<T>,
): Promise<T> {
  const channels = lines.get(queue) ?? new Map<string, Line>()
  lines.set(queue, channels)
  const line: Line = channels.get(channelId) ?? {last: Promise.resolve(), underWay: new Set()}
  channels.set(channelId, line)
  const drops = new Map<string, Drop>()
  line.underWay.add(drops)
  const result = line.last.then(async () => admit(threadId => drops.get(threadId ?? '')))
  line.last = result.catch(() => undefined)
  try {
    return await result
  } finally {
    line.underWay.delete(drops)
    if (line.underWay.size === 0) channels.delete(channelId)
  }
}

/** A display name as it may stand in a prompt: one line, bounded. */
export function senderName(name: string): string {
  return name.replaceAll(/[\p{Cc}\p{Cf}]+/gu, ' ').slice(0, 80)
}

/**
 * A message under its sender's name, with what it replies to and brought, which the turn otherwise holds for all of
 * them together. No name: the text already carries its labels.
 */
function labelled({sender, promptText, extras}: LaunchWorkRequest): string {
  if (sender === undefined) return promptText
  const [own] = extras ?? []
  const brought = [
    ...(own?.replyToId === undefined ? [] : [`replies to message ${own.replyToId}`]),
    ...(own === undefined || own.files.length === 0 ? [] : [`attached ${own.files.map(file => file.name).join(', ')}`]),
  ]
  return `${senderName(sender)}${brought.length === 0 ? '' : ` (${brought.join('; ')})`}: ${promptText}`
}

/** `joining`'s own files under names `waiting`'s do not have yet: Discord calls every pasted image `image.png`. */
function renamed(waiting: readonly MessageExtras[], joining: readonly MessageExtras[]): readonly MessageExtras[] {
  const used = new Set(waiting.flatMap(message => message.files.map(file => file.name)))
  return joining.map(message => ({
    ...message,
    files: message.files.map(file => {
      let {name} = file
      for (let count = 2; used.has(name); count++) name = file.name.replace(/(\.[^.]*)?$/, ` (${count})$1`)
      used.add(name)
      return {...file, name}
    }),
  }))
}

/** `task`'s prompt and extras with `request` added, or `undefined` when that is too long for one turn. */
function joinedTurn(task: RunTask, request: LaunchWorkRequest) {
  const waiting = task.request.extras ?? []
  const joining = renamed(waiting, request.extras ?? [])
  const promptText = `${labelled(task.request)}\n\n${labelled({...request, extras: joining})}`
  return promptText.length > JOINED_PROMPT_MAX_LENGTH ? undefined : {promptText, extras: [...waiting, ...joining]}
}

/** Whether `joinWaiting` would add `request` to a waiting turn now. Changes nothing. */
export function canJoinWaiting(queue: ChannelQueue<RunTask>, channelId: string, request: LaunchWorkRequest): boolean {
  const {threadId} = request
  if (threadId === undefined) return false
  let fits = false
  queue.updateLast(
    channelId,
    task => task.threadId === threadId,
    task => {
      fits = joinedTurn(task, request) !== undefined
      return undefined
    },
  )
  return fits
}

/**
 * Add a thread's mention to the newest request waiting for that thread, while it fits. Synchronous, so the request is
 * either still waiting and takes the message, or has started and the message waits for the next turn.
 */
export function joinWaiting(
  queue: ChannelQueue<RunTask>,
  channelId: string,
  request: LaunchWorkRequest,
): string | undefined {
  const {threadId} = request
  if (threadId === undefined) return undefined
  const joined = queue.updateLast(
    channelId,
    task => task.threadId === threadId,
    task => {
      const {sender, ...waiting} = task.request
      const next = joinedTurn(task, request)
      if (next === undefined) return undefined
      const {promptText, extras} = next
      const messageIds = [...(waiting.messageIds ?? []), ...(request.messageIds ?? [])]
      return {...task, request: {...waiting, promptText, messageIds, ...(extras.length === 0 ? {} : {extras})}}
    },
  )
  return joined?.runId
}

export interface DropWaitingDeps {
  readonly coordinationConfig: CoordinationConfig
  readonly identity: string
  readonly logger: GatewayLogger
  readonly runObserver?: {readonly observe: (runState: RunState) => Promise<void>}
}

/** Close the records of requests taken out of the line, and tell each of their threads once. Never throws. */
export async function closeDropped(
  deps: DropWaitingDeps,
  tasks: readonly RunTask[],
  notice: string | null,
  /** Merged into each closed record's details. */
  detailsPatch?: Readonly<Record<string, unknown>>,
): Promise<void> {
  const {coordinationConfig, identity, logger} = deps
  const threads = new Map<string, RunTask>()
  /** Every task, with the state its record was closed in; `undefined` when that could not be written. */
  const records: {readonly task: RunTask; readonly state: RunState | undefined}[] = []
  for (const task of tasks) {
    const {owner, repo} = task.request.binding
    let state: RunState | undefined
    try {
      const closed = await transitionRun(
        coordinationConfig,
        identity,
        `${owner}/${repo}`,
        task.runId,
        'CANCELLED',
        task.adoptionEtag,
        toRuntimeLogger(logger),
        detailsPatch === undefined ? undefined : {detailsPatch},
      )
      if (closed.success) state = closed.data.state
      else logger.warn({runId: task.runId, err: closed.error.message}, 'waiting-line: record not closed')
    } catch (error: unknown) {
      logger.warn({runId: task.runId, err: toErrorMessage(error)}, 'waiting-line: record not closed')
    }
    records.push({task, state})
    if (task.threadId !== '') threads.set(task.threadId, task)
  }
  for (const task of notice === null ? [] : threads.values()) {
    try {
      await task.request.replySink.send('thread', {content: notice ?? ''})
    } catch (error: unknown) {
      logger.warn({runId: task.runId, err: toErrorMessage(error)}, 'waiting-line: could not tell a thread')
    }
  }
  // Told first: a run's web subscribers are closed by its terminal status.
  for (const {task, state} of records) {
    try {
      // Its mirror ends either way; only a stored status is announced.
      await endRun(task.runId, async () => (state === undefined ? undefined : deps.runObserver?.observe(state)))
    } catch (error: unknown) {
      logger.warn({runId: task.runId, err: toErrorMessage(error)}, 'waiting-line: record not observed')
    }
  }
}

/** Take what waits for one thread out of its channel's line. The other threads keep their places. */
export async function dropThread(
  deps: DropWaitingDeps & {readonly queue: ChannelQueue<RunTask>},
  channelId: string,
  threadId: string,
  notice: string,
): Promise<void> {
  if (threadId === '') return
  const dropped: RunTask[] = []
  const ofThread = (task: RunTask): boolean => task.threadId === threadId
  for (let task = deps.queue.removeBy(channelId, ofThread); task; task = deps.queue.removeBy(channelId, ofThread)) {
    dropped.push(task)
  }
  // A request still being admitted was sent before this: it finds the mark before it reaches the line.
  let told = dropped.length > 0
  const drop: Drop = () => {
    const say = told ? null : notice
    told = true
    return say
  }
  for (const drops of lines.get(deps.queue)?.get(channelId)?.underWay ?? []) drops.set(threadId, drop)
  await closeDropped(deps, dropped, notice)
}

/**
 * The workspace restarted under a run: what waits in its thread was asked for on top of it. A gateway that is shutting
 * down drops the whole line instead, and says so when it is back.
 */
export async function dropThreadAfterRestart(
  deps: DropWaitingDeps & {
    readonly queue: ChannelQueue<RunTask>
    readonly isShuttingDown?: () => boolean
    readonly shutdownSignal?: AbortSignal
  },
  channelId: string,
  threadId: string,
  workspaceRestarting: boolean,
): Promise<void> {
  const gatewayStopping = deps.isShuttingDown?.() === true || deps.shutdownSignal?.aborted === true
  if (workspaceRestarting && gatewayStopping === false) {
    await dropThread(deps, channelId, threadId, DROPPED_BY_WORKSPACE_RESTART_NOTICE)
  }
}
