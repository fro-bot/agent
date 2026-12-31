/**
 * The bound channel's threads as the operator web surface uses them: a web launch is a turn in one of them.
 */

import type {AnyThreadChannel, Client, Message, NewsChannel, TextChannel} from 'discord.js'
import type {RepoBinding} from '../bindings/types.js'
import type {LaunchWorkRequest} from '../execute/launch-types.js'
import type {RunMentionDeps} from '../execute/run.js'
import type {
  OperatorThreadListResponse,
  OperatorThreadMessage,
  OperatorThreadMessagesResponse,
  OperatorThreadSummary,
} from '../operator-contract/index.js'

import {ChannelType, SnowflakeUtil} from 'discord.js'
import {createThreadRequest} from '../execute/run.js'
import {sendMessage} from './io.js'
import {canReadHistory} from './thread-history.js'
import {formatWebPrompt, parseWebPrompt, WEB_PROMPT_FLAG} from './web-prompt.js'

/** One page of the operator's thread list, and of one thread's messages. */
const PAGE = 50
/** Discord's own page of archived threads, and how many of them are read of each kind. */
const ARCHIVED_PAGE = 100
const MAX_ARCHIVED_PAGES = 5
const UNKNOWN_CHANNEL_CODE = 10_003
const MISSING_ACCESS_CODE = 50_001
const UNKNOWN_MESSAGE_CODE = 10_008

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

export type ThreadRead<T> =
  {readonly kind: 'ok'; readonly data: T} | {readonly kind: 'not-found'} | {readonly kind: 'unavailable'}

export interface WebThreads {
  readonly openTurn: (input: WebTurnInput) => Promise<WebTurn>
  /** `before` is the `nextCursor` of the previous page. */
  readonly list: (input: {
    readonly binding: RepoBinding
    readonly before: string | undefined
  }) => Promise<ThreadRead<OperatorThreadListResponse>>
  readonly read: (input: {
    readonly binding: RepoBinding
    readonly threadId: string
    readonly before: string | undefined
  }) => Promise<ThreadRead<OperatorThreadMessagesResponse>>
}

const errorCode = (error: unknown): unknown =>
  typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined

/** The bound channel, or `null` when it cannot hold threads. Throws what Discord throws. */
async function boundChannel(client: Client, binding: RepoBinding) {
  const channel = await client.channels.fetch(binding.channelId)
  return channel?.type === ChannelType.GuildText || channel?.type === ChannelType.GuildAnnouncement ? channel : null
}

/**
 * The archived threads of one kind, and whether some were left unread. A private one is listed only when the bot is in
 * it (that needs no permission to manage threads); a public one says whether it is.
 */
async function archivedThreads(channel: TextChannel | NewsChannel, type: 'public' | 'private') {
  const found: AnyThreadChannel[] = []
  let before: AnyThreadChannel | undefined
  for (let page = 0; page < MAX_ARCHIVED_PAGES; page += 1) {
    const result = await channel.threads.fetchArchived({
      type,
      limit: ARCHIVED_PAGE,
      ...(before === undefined ? {} : {before}),
    })
    const threads = [...result.threads.values()]
    found.push(...threads)
    before = threads.at(-1)
    if (!result.hasMore || before === undefined) return {found, truncated: false}
  }
  return {found, truncated: true}
}

/** Where a thread sorts in the list: its newest message, then its id, so no two sort alike. */
function activityOf(thread: AnyThreadChannel): {readonly at: number; readonly id: string} {
  return {at: SnowflakeUtil.timestampFrom(thread.lastMessageId ?? thread.id), id: thread.id}
}

const newestFirst = (a: {at: number; id: string}, b: {at: number; id: string}): number =>
  a.at === b.at ? b.id.localeCompare(a.id) : b.at - a.at

function toMessage(message: Message, botUserId: string): OperatorThreadMessage | null {
  if (message.system) return null
  const bot = message.author.id === botUserId
  const web = bot ? parseWebPrompt(message, message.cleanContent) : null
  const text = web?.text ?? message.cleanContent
  const attachments = [...message.attachments.values()].map(attachment => attachment.name)
  // The bot's cards and status lines are only embeds and buttons.
  if (bot && text === '' && attachments.length === 0) return null
  return {
    messageId: message.id,
    author: web?.login ?? message.member?.displayName ?? message.author.displayName,
    bot: bot && web === null,
    sentAt: message.createdAt.toISOString(),
    text,
    attachments,
  }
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
    let source: Message | undefined
    const messageIds: string[] = []
    let created: AnyThreadChannel | undefined
    /** The prompt in the thread. `sendMessage` pings nobody. */
    const post = async (thread: AnyThreadChannel): Promise<void> => {
      const sent: Message[] = []
      for (const content of formatWebPrompt(operator.login, prompt)) {
        // The one place the flag is set: it is what makes this a web prompt (`web-prompt.ts`).
        const result = await sendMessage<Message>(thread, {content, flags: WEB_PROMPT_FLAG}, logger)
        if (!result.success) {
          // Part of a prompt is not a request: take it back, as far as Discord lets us.
          await Promise.allSettled(sent.map(async message => message.delete()))
          throw result.error
        }
        sent.push(result.data)
      }
      source ??= sent[0]
      messageIds.push(...sent.map(message => message.id))
    }
    try {
      const channel = await boundChannel(client, binding)
      if (channel === null) return {kind: 'unavailable'}
      let existing: AnyThreadChannel | null = null
      if (input.threadId !== undefined) {
        existing = await threadOf(client, channel.id, input.threadId)
        if (existing === null) return {kind: 'not-found'}
        if (existing.locked === true) return {kind: 'closed'}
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
            return created
          },
          postRequest: post,
          source: () => source,
          messageIds,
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

  async function list(input: Parameters<WebThreads['list']>[0]): Promise<ThreadRead<OperatorThreadListResponse>> {
    const [at, id = ''] = input.before?.split('-') ?? []
    try {
      const channel = client.isReady() ? await boundChannel(client, input.binding) : null
      if (channel === null) return {kind: 'unavailable'}
      const [active, open, closed] = await Promise.all([
        channel.threads.fetchActive(),
        archivedThreads(channel, 'public'),
        // An announcement channel has no private threads.
        channel.type === ChannelType.GuildText ? archivedThreads(channel, 'private') : {found: [], truncated: false},
      ])
      // By id: a thread can be archived between two of the reads.
      const joined = new Map(
        [...closed.found, ...open.found, ...active.threads.values()]
          .filter(thread => thread.joined)
          .map(thread => [thread.id, thread]),
      )
      const after = [...joined.values()]
        .map(thread => ({...activityOf(thread), thread}))
        .sort(newestFirst)
        .filter(entry => input.before === undefined || newestFirst({at: Number(at), id}, entry) < 0)
      const page = after.slice(0, PAGE)
      const last = page.at(-1)
      const threads: OperatorThreadSummary[] = page.map(({thread, at: activity}) => ({
        threadId: thread.id,
        name: thread.name,
        lastActivityAt: new Date(activity).toISOString(),
        archived: thread.archived === true,
      }))
      return {
        kind: 'ok',
        data: {
          threads,
          ...(after.length > PAGE && last !== undefined ? {nextCursor: `${last.at}-${last.id}`} : {}),
          ...(open.truncated || closed.truncated ? {truncated: true} : {}),
        },
      }
    } catch (error: unknown) {
      logger.warn({channelId: input.binding.channelId, code: errorCode(error)}, 'web-threads: could not list')
      return {kind: 'unavailable'}
    }
  }

  async function read(input: Parameters<WebThreads['read']>[0]): Promise<ThreadRead<OperatorThreadMessagesResponse>> {
    const {binding, threadId, before} = input
    try {
      const channel = client.isReady() ? await boundChannel(client, binding) : null
      if (channel === null) return {kind: 'unavailable'}
      const thread = await threadOf(client, channel.id, threadId)
      if (thread === null) return {kind: 'not-found'}
      if (!(await canReadHistory(thread))) {
        logger.warn({threadId}, 'web-threads: missing Read Message History')
        return {kind: 'unavailable'}
      }
      const fetched = [
        ...(await thread.messages.fetch({limit: PAGE, ...(before === undefined ? {} : {before})})).values(),
      ]
      const oldest = fetched.length < PAGE
      // The oldest page also holds the channel message the thread was opened on, when there is one.
      const starter = oldest
        ? await thread.fetchStarterMessage().catch((error: unknown) => {
            if (errorCode(error) === UNKNOWN_MESSAGE_CODE) return null
            throw error
          })
        : null
      const botUserId = client.user?.id ?? ''
      const messages = [...(starter === null ? [] : [starter]), ...fetched.reverse()].flatMap(
        message => toMessage(message, botUserId) ?? [],
      )
      const cursor = oldest ? undefined : fetched[0]?.id
      return {
        kind: 'ok',
        data: {
          threadId: thread.id,
          name: thread.name,
          archived: thread.archived === true,
          messages,
          ...(cursor === undefined ? {} : {nextCursor: cursor}),
        },
      }
    } catch (error: unknown) {
      logger.warn({threadId, code: errorCode(error)}, 'web-threads: could not read')
      return {kind: 'unavailable'}
    }
  }

  return {openTurn, list, read}
}
