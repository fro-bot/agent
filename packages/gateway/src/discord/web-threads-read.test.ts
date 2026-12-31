import type {RunMentionDeps} from '../execute/run.js'
import type {WebTurnInput} from './web-threads.js'

import {MessageFlags} from 'discord.js'
import {describe, expect, it, vi} from 'vitest'

import {makeFakeDiscord, snowflakeAt} from './test-helpers.js'
import {createWebThreads} from './web-threads.js'

const CHANNEL = 'channel-1'
const binding = {owner: 'acme', repo: 'widget', channelId: CHANNEL} as WebTurnInput['binding']

function setup() {
  const discord = makeFakeDiscord(CHANNEL)
  const logger = {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()}
  return {discord, ...createWebThreads(discord.client, {logger} as unknown as RunMentionDeps)}
}

/** A thread whose newest message was sent at `minute`. */
function threadAt(
  discord: ReturnType<typeof makeFakeDiscord>,
  minute: number,
  init: Parameters<ReturnType<typeof makeFakeDiscord>['addThread']>[0] = {},
) {
  return discord.addThread({name: `at-${minute}`, lastMessageId: snowflakeAt(minute), joined: true, ...init})
}

const names = (result: Awaited<ReturnType<ReturnType<typeof setup>['list']>>): string[] =>
  result.kind === 'ok' ? result.data.threads.map(thread => thread.name) : [result.kind]

describe('createWebThreads: list', () => {
  it('lists open and archived threads the bot is in, newest activity first', async () => {
    // #given
    const {discord, list} = setup()
    threadAt(discord, 1)
    threadAt(discord, 4, {archived: true})
    threadAt(discord, 2, {archived: true, private: true})
    threadAt(discord, 3)
    threadAt(discord, 5, {joined: false})
    threadAt(discord, 6, {archived: true, joined: false})
    threadAt(discord, 7, {parentId: 'channel-2'})

    // #when
    const result = await list({binding, before: undefined})

    // #then
    expect(names(result)).toEqual(['at-4', 'at-3', 'at-2', 'at-1'])
    expect(result.kind === 'ok' ? result.data.threads[0] : null).toMatchObject({
      archived: true,
      lastActivityAt: new Date(Date.parse('2026-01-01T00:04:00.000Z')).toISOString(),
    })
    expect(result.kind === 'ok' ? result.data.nextCursor : 'x').toBeUndefined()
  })

  it('pages through more threads than one page holds, without repeats or gaps', async () => {
    // #given more archived threads than Discord returns at once, and some with the same time
    const {discord, list} = setup()
    for (let minute = 1; minute <= 130; minute += 1) threadAt(discord, minute, {archived: true})
    threadAt(discord, 7)

    // #when
    const seen: string[] = []
    let before: string | undefined
    do {
      const result = await list({binding, before})
      if (result.kind !== 'ok') throw new Error(result.kind)
      seen.push(...result.data.threads.map(thread => thread.threadId))
      before = result.data.nextCursor
    } while (before !== undefined)

    // #then
    expect(seen).toHaveLength(131)
    expect(new Set(seen).size).toBe(131)
  })

  it('says when older archived threads are left unread', async () => {
    // #given
    const {discord, list} = setup()
    for (let minute = 1; minute <= 501; minute += 1) threadAt(discord, minute, {archived: true})

    // #when
    const result = await list({binding, before: undefined})

    // #then
    expect(result).toMatchObject({kind: 'ok', data: {truncated: true}})
  })

  it.each([
    ['not connected', (discord: ReturnType<typeof makeFakeDiscord>) => discord.disconnect()],
    [
      'failing',
      (discord: ReturnType<typeof makeFakeDiscord>) => discord.fetch.mockRejectedValue(new Error('Discord 500')),
    ],
    [
      'refusing the archived threads',
      (discord: ReturnType<typeof makeFakeDiscord>) => discord.fetchArchived.mockRejectedValue(new Error('403')),
    ],
  ])('says Discord is unavailable while it is %s, and lists nothing', async (_label, breakIt) => {
    // #given
    const {discord, list} = setup()
    threadAt(discord, 1)
    breakIt(discord)

    // #when / #then
    expect(await list({binding, before: undefined})).toEqual({kind: 'unavailable'})
  })
})

describe('createWebThreads: read', () => {
  const read = async (threads: ReturnType<typeof setup>, threadId: string, before?: string) =>
    threads.read({binding, threadId, before})

  it('returns the messages oldest first, starting with the one the thread was opened on', async () => {
    // #given
    const threads = setup()
    const thread = threadAt(threads.discord, 1, {
      starter: {content: 'look at this', from: 'Ana'},
      history: [
        {content: 'sure', bot: true},
        {content: '', bot: true},
        {content: '**octocat** (web):\nfix it', bot: true, flags: MessageFlags.SuppressNotifications},
        // The same words in an answer of the bot's own, which no flag marks.
        {content: '**octocat** (web):\nfix it', bot: true},
        {content: 'joined the thread', system: true},
        {content: '', from: 'Bo', attachments: ['log.txt']},
      ],
    })

    // #when
    const result = await read(threads, thread.id)

    // #then
    expect(result).toMatchObject({kind: 'ok', data: {threadId: thread.id, name: 'at-1', archived: false}})
    expect(
      result.kind === 'ok' ? result.data.messages.map(m => [m.author, m.bot, m.text, m.attachments]) : null,
    ).toEqual([
      ['Ana', false, 'look at this', []],
      ['fro-bot', true, 'sure', []],
      ['octocat', false, 'fix it', []],
      ['fro-bot', true, '**octocat** (web):\nfix it', []],
      ['Bo', false, '', ['log.txt']],
    ])
  })

  it('pages backwards, with the opening message only on the oldest page', async () => {
    // #given
    const threads = setup()
    const thread = threadAt(threads.discord, 1, {
      starter: {content: 'start', from: 'Ana'},
      history: Array.from({length: 60}, (_, index) => ({content: `m${index + 1}`, from: 'Bo'})),
    })

    // #when
    const newest = await read(threads, thread.id)
    if (newest.kind !== 'ok') throw new Error(newest.kind)
    const oldest = await read(threads, thread.id, newest.data.nextCursor)
    if (oldest.kind !== 'ok') throw new Error(oldest.kind)

    // #then
    expect(newest.data.messages.map(m => m.text)).toEqual(Array.from({length: 50}, (_, index) => `m${index + 11}`))
    expect(oldest.data.messages.map(m => m.text)).toEqual([
      'start',
      ...Array.from({length: 10}, (_, index) => `m${index + 1}`),
    ])
    expect(oldest.data.nextCursor).toBeUndefined()
  })

  it.each([
    ['unknown', undefined],
    ['of another channel', {id: '42', parentId: 'channel-2'}],
  ])('answers not-found for a thread that is %s', async (_label, other) => {
    // #given
    const threads = setup()
    if (other !== undefined) threads.discord.addThread(other)

    // #when / #then
    expect(await read(threads, '42')).toEqual({kind: 'not-found'})
  })

  it('says so when the bot may not read the history, not that the thread is empty', async () => {
    // #given Discord would answer with an empty page
    const threads = setup()
    const thread = threadAt(threads.discord, 1, {unreadable: true, history: [{content: 'sure', bot: true}]})

    // #when / #then
    expect(await read(threads, thread.id)).toEqual({kind: 'unavailable'})
  })

  it('says Discord is unavailable when the messages cannot be read, not that there are none', async () => {
    // #given
    const threads = setup()
    const thread = threadAt(threads.discord, 1)
    Object.assign(thread, {messages: {fetch: async () => Promise.reject(new Error('Missing Access'))}})

    // #when / #then
    expect(await read(threads, thread.id)).toEqual({kind: 'unavailable'})
  })
})
