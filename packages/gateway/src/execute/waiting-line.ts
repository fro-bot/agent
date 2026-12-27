/**
 * The requests waiting for their channel's turn. A channel has one line, shared by its threads and by web launches, and
 * it lives in memory: what a restart leaves of it is closed by `closeUnrunRequests`.
 */

import type {CoordinationConfig, RunState} from '@fro-bot/runtime'
import type {GatewayLogger} from '../discord/client.js'
import type {LaunchWorkRequest} from './launch-types.js'
import type {ChannelQueue} from './queue.js'
import type {RunTask} from './run.js'

import {toErrorMessage, transitionRun} from '@fro-bot/runtime'

import {toRuntimeLogger} from './runtime-logger.js'

export const JOINED_REPLY = 'Added to the request already waiting in this thread.'
export const DROPPED_BY_CANCEL_NOTICE =
  'The running task was cancelled, so your waiting message was not run. Send it again to run it.'
export const DROPPED_BY_WORKSPACE_RESTART_NOTICE =
  'The workspace restarted, so your waiting message was not run. Please send it again.'
export const DROPPED_BY_CLEAR_NOTICE = 'The queue was cleared, so your waiting message was not run.'
export const DROPPED_BY_CLOSED_THREAD_NOTICE = 'This thread is closed to replies, so your waiting message was not run.'

/** Joined messages stop here; the next one waits as a turn of its own. */
const JOINED_PROMPT_MAX_LENGTH = 16_000

const admissions = new WeakMap<object, Map<string, Promise<unknown>>>()

/**
 * Run `admit` after the channel's earlier admissions, so the line keeps the order of arrival and a mention can join a
 * request that is still being admitted.
 */
export async function inArrivalOrder<T>(queue: object, channelId: string, admit: () => Promise<T>): Promise<T> {
  const channels = admissions.get(queue) ?? new Map<string, Promise<unknown>>()
  admissions.set(queue, channels)
  const result = (channels.get(channelId) ?? Promise.resolve()).then(admit)
  const ended = result.catch(() => undefined)
  channels.set(channelId, ended)
  try {
    return await result
  } finally {
    if (channels.get(channelId) === ended) channels.delete(channelId)
  }
}

/** A message under its sender's name. No name: the text already carries its labels. */
function labelled(sender: string | undefined, text: string): string {
  return sender === undefined ? text : `${sender.replaceAll(/[\p{Cc}\p{Cf}]+/gu, ' ').slice(0, 80)}: ${text}`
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
      const promptText = `${labelled(sender, waiting.promptText)}\n\n${labelled(request.sender, request.promptText)}`
      if (promptText.length > JOINED_PROMPT_MAX_LENGTH) return undefined
      return {...task, request: {...waiting, promptText}}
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
): Promise<void> {
  const {coordinationConfig, identity, logger} = deps
  const threads = new Map<string, RunTask>()
  for (const task of tasks) {
    const {owner, repo} = task.request.binding
    try {
      const closed = await transitionRun(
        coordinationConfig,
        identity,
        `${owner}/${repo}`,
        task.runId,
        'CANCELLED',
        task.adoptionEtag,
        toRuntimeLogger(logger),
      )
      if (closed.success) await deps.runObserver?.observe(closed.data.state)
      else logger.warn({runId: task.runId, err: closed.error.message}, 'waiting-line: record not closed')
    } catch (error: unknown) {
      logger.warn({runId: task.runId, err: toErrorMessage(error)}, 'waiting-line: record not closed')
    }
    if (task.threadId !== '') threads.set(task.threadId, task)
  }
  if (notice === null) return
  for (const task of threads.values()) {
    try {
      await task.request.replySink.send('thread', {content: notice})
    } catch (error: unknown) {
      logger.warn({runId: task.runId, err: toErrorMessage(error)}, 'waiting-line: could not tell a thread')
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
  const ofThread = (task: RunTask): boolean => task.threadId === threadId
  const take = (): RunTask[] => {
    const taken: RunTask[] = []
    for (let task = deps.queue.removeBy(channelId, ofThread); task; task = deps.queue.removeBy(channelId, ofThread)) {
      taken.push(task)
    }
    return taken
  }
  // At once, so no hand-off starts them; and again for a message sent before this that was still being admitted.
  const waiting = take()
  const arriving = await inArrivalOrder(deps.queue, channelId, async () => take())
  await closeDropped(deps, [...waiting, ...arriving], notice)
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
