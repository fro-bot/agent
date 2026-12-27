/**
 * A stand-in for the part of a discord.js client the web surface uses: a bound text channel and its threads.
 */

import type {Client} from 'discord.js'

import {ChannelType} from 'discord.js'
import {vi} from 'vitest'

export interface FakeThread {
  readonly id: string
  readonly name: string
  readonly parentId: string
  readonly locked: boolean
  readonly ownerId: string
  readonly isThread: () => true
  /** What was sent to it, oldest first. */
  readonly sent: string[]
  readonly send: (options: {readonly content?: string}) => Promise<{readonly id: string}>
  readonly sendTyping: () => Promise<void>
}

export function makeFakeDiscord(channelId: string) {
  const threads = new Map<string, FakeThread>()
  let nextId = 0
  let ready = true

  const addThread = (init: Partial<Pick<FakeThread, 'id' | 'name' | 'parentId' | 'locked' | 'ownerId'>> = {}) => {
    const sent: string[] = []
    const thread: FakeThread = {
      id: init.id ?? String(1_600_000_000_000_000_000n + BigInt(++nextId)),
      name: init.name ?? 'a thread',
      parentId: init.parentId ?? channelId,
      locked: init.locked ?? false,
      ownerId: init.ownerId ?? 'bot',
      isThread: () => true,
      sent,
      sendTyping: async () => {},
      send: async options => {
        sent.push(options.content ?? '')
        return {id: `message-${++nextId}`, react: async () => {}, edit: async () => {}}
      },
    }
    threads.set(thread.id, thread)
    return thread
  }

  const create = vi.fn(async (options: {readonly name: string}) => addThread({name: options.name}))
  const channel = {id: channelId, guildId: 'guild-1', type: ChannelType.GuildText, threads: {create}}
  const fetch = vi.fn(async (id: string) => {
    if (id === channelId) return channel
    const thread = threads.get(id)
    if (thread === undefined) throw Object.assign(new Error('Unknown Channel'), {code: 10_003})
    return thread
  })
  const client = {isReady: () => ready, channels: {fetch}} as unknown as Client

  return {
    client,
    create,
    fetch,
    threads,
    addThread,
    disconnect: () => {
      ready = false
    },
  }
}
