/**
 * The bound channel's threads as the operator web surface uses them: a web launch is a turn in one of them.
 */

import type {AnyThreadChannel, Client, Message} from 'discord.js'
import type {RepoBinding} from '../bindings/types.js'
import type {LaunchWorkRequest} from '../execute/launch-types.js'
import type {RunMentionDeps} from '../execute/run.js'

import {ChannelType} from 'discord.js'
import {createThreadRequest} from '../execute/run.js'
import {sendMessage} from './io.js'
import {formatWebPrompt} from './web-prompt.js'

const UNKNOWN_CHANNEL_CODE = 10_003
const MISSING_ACCESS_CODE = 50_001

export interface WebTurnInput {
  readonly binding: RepoBinding
  /** The thread to resume. Absent: the turn opens one. */
  readonly threadId: string | undefined
  readonly prompt: string
  readonly runId: string
  readonly operator: Extract<LaunchWorkRequest['requester'], {readonly kind: 'web-operator'}>
}

export type WebTurn =
  | {readonly kind: 'ready'; readonly request: LaunchWorkRequest; readonly threadId: () => string | undefined}
  /** No such thread in the bound channel: one elsewhere is the same as none. */
  | {readonly kind: 'not-found'}
  /** The thread is locked. */
  | {readonly kind: 'closed'}
  /** Discord is not connected, or refused. */
  | {readonly kind: 'unavailable'}

export interface WebThreads {
  readonly openTurn: (input: WebTurnInput) => Promise<WebTurn>
}

const errorCode = (error: unknown): unknown =>
  typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined

/** The bound channel, or `null` when it cannot hold threads. Throws what Discord throws. */
async function boundChannel(client: Client, binding: RepoBinding) {
  const channel = await client.channels.fetch(binding.channelId)
  return channel?.type === ChannelType.GuildText || channel?.type === ChannelType.GuildAnnouncement ? channel : null
}

/** A thread of `parentId`, or `null` for anything else, one the bot cannot see included. */
async function threadOf(client: Client, parentId: string, threadId: string): Promise<AnyThreadChannel | null> {
  try {
    const found = await client.channels.fetch(threadId, {force: true})
    return found !== null && found.isThread() && found.parentId === parentId ? found : null
  } catch (error: unknown) {
    const code = errorCode(error)
    if (code === UNKNOWN_CHANNEL_CODE || code === MISSING_ACCESS_CODE) return null
    throw error
  }
}

export function createWebThreads(client: Client, deps: RunMentionDeps): WebThreads {
  const {logger} = deps

  async function openTurn(input: WebTurnInput): Promise<WebTurn> {
    const {binding, operator, prompt} = input
    if (!client.isReady()) return {kind: 'unavailable'}
    let posted: readonly Message[] = []
    let created: AnyThreadChannel | undefined
    /** The prompt in the thread. `sendMessage` pings nobody. */
    const post = async (thread: AnyThreadChannel): Promise<void> => {
      const sent: Message[] = []
      for (const content of formatWebPrompt(operator.login, prompt)) {
        const result = await sendMessage<Message>(thread, {content}, logger)
        if (!result.success) throw result.error
        sent.push(result.data)
      }
      posted = sent
    }
    try {
      const channel = await boundChannel(client, binding)
      if (channel === null) return {kind: 'unavailable'}
      let existing: AnyThreadChannel | null = null
      if (input.threadId !== undefined) {
        existing = await threadOf(client, channel.id, input.threadId)
        if (existing === null) return {kind: 'not-found'}
        if (existing.locked === true) return {kind: 'closed'}
        await post(existing)
      }
      const request = createThreadRequest(
        {
          binding,
          channelId: binding.channelId,
          promptText: prompt,
          surface: 'web',
          requester: operator,
          sender: operator.login,
          runId: input.runId,
          guildId: channel.guildId,
          persistOperatorPrompt: true,
          existingThread: existing,
          openThread: async name => {
            // Without a starter message Discord makes a private thread unless told otherwise.
            created =
              channel.type === ChannelType.GuildText
                ? await channel.threads.create({name, type: ChannelType.PublicThread})
                : await channel.threads.create({name})
            await post(created)
            return created
          },
          source: () => posted[0],
          messageIds: posted.map(message => message.id),
          client: () => client,
        },
        deps,
      )
      return {kind: 'ready', request, threadId: () => existing?.id ?? created?.id}
    } catch (error: unknown) {
      logger.warn({channelId: binding.channelId, code: errorCode(error)}, 'web-threads: could not open the turn')
      return {kind: 'unavailable'}
    }
  }

  return {openTurn}
}
