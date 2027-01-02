/**
 * A stand-in for the part of a discord.js client the web surface uses: a bound text channel and its threads.
 */

import type {Client} from 'discord.js'

import {ChannelType, MessageFlagsBitField, PermissionFlagsBits, PermissionsBitField, SnowflakeUtil} from 'discord.js'
import {vi} from 'vitest'

/** A message id sent `minute` minutes into 2026. */
export function snowflakeAt(minute: number): string {
  return String(SnowflakeUtil.generate({timestamp: Date.parse('2026-01-01T00:00:00.000Z') + minute * 60_000}))
}

export interface FakeMessage {
  readonly content: string
  /** A person's display name. Absent with `bot`. */
  readonly from?: string
  readonly bot?: boolean
  readonly system?: boolean
  readonly attachments?: readonly string[]
  readonly flags?: number
}

export interface FakeThreadInit {
  readonly id?: string
  readonly name?: string
  readonly parentId?: string
  readonly locked?: boolean
  readonly ownerId?: string
  readonly archived?: boolean
  readonly private?: boolean
  readonly joined?: boolean
  /** The bot lacks Read Message History: Discord then answers a read with an empty page. */
  readonly unreadable?: boolean
  readonly lastMessageId?: string
  readonly starter?: FakeMessage
  readonly history?: readonly FakeMessage[]
}

const BOT_ID = 'bot'

function asMessage(message: FakeMessage, id: string) {
  const author = message.bot === true ? {id: BOT_ID, displayName: 'fro-bot'} : {id: 'u', displayName: message.from}
  return {
    id,
    system: message.system === true,
    author,
    member: null,
    cleanContent: message.content,
    createdAt: new Date(SnowflakeUtil.timestampFrom(id)),
    attachments: new Map((message.attachments ?? []).map((name, index) => [String(index), {name}])),
    stickers: new Map<string, never>(),
    components: [],
    flags: new MessageFlagsBitField(message.flags ?? 0),
  }
}

export function makeFakeDiscord(channelId: string) {
  const threads = new Map<string, ReturnType<typeof addThread>>()
  let nextId = 0
  let ready = true

  function addThread(init: FakeThreadInit = {}) {
    const sent: string[] = []
    /** Who each message could notify, for those that could notify anybody. */
    const notified: {readonly content: string; readonly users: readonly string[]}[] = []
    const id = init.id ?? String(1_000_000_000_000_000_000n + BigInt(++nextId))
    const history = (init.history ?? []).map((message, index) => asMessage(message, snowflakeAt(index + 1)))
    let posted = history.length
    // What is posted is part of the thread's history from then on.
    const post = async (options: {
      readonly content?: string
      readonly flags?: number
      readonly allowedMentions?: {readonly users?: readonly string[]}
    }) => {
      sent.push(options.content ?? '')
      const users = options.allowedMentions?.users
      if (users !== undefined) notified.push({content: options.content ?? '', users})
      const id = snowflakeAt(++posted)
      history.push(asMessage({content: options.content ?? '', bot: true, flags: options.flags}, id))
      const remove = async () => {
        const at = history.findIndex(message => message.id === id)
        if (at !== -1) history.splice(at, 1)
      }
      // A reply to a message lands in its channel.
      return {id, react: async () => {}, edit: async () => {}, delete: remove, reply: post}
    }
    const thread = {
      id,
      name: init.name ?? 'a thread',
      parentId: init.parentId ?? channelId,
      locked: init.locked ?? false,
      ownerId: init.ownerId ?? BOT_ID,
      archived: init.archived ?? false,
      private: init.private ?? false,
      joined: init.joined ?? true,
      lastMessageId: init.lastMessageId ?? null,
      isThread: () => true as const,
      /** What was sent to it, oldest first. */
      sent,
      notified,
      isSendable: () => true,
      guild: {members: {fetchMe: async () => ({id: BOT_ID})}},
      permissionsFor: () =>
        new PermissionsBitField(init.unreadable === true ? 0n : PermissionFlagsBits.ReadMessageHistory),
      sendTyping: async () => {},
      send: post,
      messages: {
        // Newest first, as Discord returns them.
        fetch: async ({limit, before}: {limit: number; before?: string}) => {
          if (init.unreadable === true) return new Map<string, never>()
          const older = before === undefined ? history : history.filter(m => BigInt(m.id) < BigInt(before))
          return new Map(
            older
              .slice(-limit)
              .reverse()
              .map(m => [m.id, m]),
          )
        },
      },
      fetchStarterMessage: async () => {
        if (init.starter === undefined) throw Object.assign(new Error('Unknown Message'), {code: 10_008})
        return asMessage(init.starter, snowflakeAt(0))
      },
    }
    threads.set(id, thread)
    return thread
  }

  const inChannel = () => [...threads.values()].filter(thread => thread.parentId === channelId)
  const collection = <T extends {readonly id: string}>(items: readonly T[]): Map<string, T> =>
    new Map(items.map(t => [t.id, t]))

  const create = vi.fn(async (options: {readonly name: string}) => addThread({name: options.name}))
  const fetchActive = vi.fn(async () => ({threads: collection(inChannel().filter(t => !t.archived))}))
  // Public threads are paged by archive time; the private ones the bot joined, by id. Both newest first.
  const fetchArchived = vi.fn(
    async (options: {type: 'public' | 'private'; limit: number; before?: string | {id: string}}) => {
      const isPrivate = options.type === 'private'
      const all = inChannel()
        .filter(t => t.archived && t.private === isPrivate && (!isPrivate || t.joined))
        .sort((a, b) => Number(BigInt(b.id) - BigInt(a.id)))
      const after = typeof options.before === 'object' ? options.before.id : options.before
      const rest = after === undefined ? all : all.slice(all.findIndex(t => t.id === after) + 1)
      return {threads: collection(rest.slice(0, options.limit)), hasMore: rest.length > options.limit}
    },
  )
  const channel = {
    id: channelId,
    guildId: 'guild-1',
    type: ChannelType.GuildText,
    threads: {create, fetchActive, fetchArchived},
  }
  const fetch = vi.fn(async (id: string) => {
    if (id === channelId) return channel
    const thread = threads.get(id)
    if (thread === undefined) throw Object.assign(new Error('Unknown Channel'), {code: 10_003})
    return thread
  })
  const client = {isReady: () => ready, user: {id: BOT_ID}, channels: {fetch}} as unknown as Client

  return {
    client,
    create,
    fetch,
    fetchArchived,
    threads,
    addThread,
    disconnect: () => {
      ready = false
    },
  }
}
