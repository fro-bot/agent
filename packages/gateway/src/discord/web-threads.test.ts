import type {RunMentionDeps} from '../execute/run.js'
import type {WebTurnInput} from './web-threads.js'

import {ChannelType} from 'discord.js'
import {describe, expect, it, vi} from 'vitest'

import {makeFakeDiscord} from './test-helpers.js'
import {formatWebPrompt, parseWebPrompt} from './web-prompt.js'
import {createWebThreads} from './web-threads.js'

const CHANNEL = 'channel-1'
const binding = {owner: 'acme', repo: 'widget', channelId: CHANNEL} as WebTurnInput['binding']

function setup() {
  const discord = makeFakeDiscord(CHANNEL)
  const observeRunOutput = vi.fn()
  const deps = {
    logger: {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()},
    botUserId: 'bot',
    statusMode: 'typing-only',
    observeRunOutput,
  } as unknown as RunMentionDeps
  const {openTurn} = createWebThreads(discord.client, deps)
  const open = async (overrides: Partial<WebTurnInput> = {}) =>
    openTurn({
      binding,
      threadId: undefined,
      prompt: 'fix the login',
      runId: 'run-1',
      operator: {kind: 'web-operator', githubUserId: 1, login: 'octocat', sessionCorrelationId: 's'},
      ...overrides,
    })
  return {discord, deps, open, observeRunOutput}
}

/** The ready turn, with its thread opened as the engine opens it at admission. */
async function admitted(turn: Awaited<ReturnType<ReturnType<typeof setup>['open']>>) {
  if (turn.kind !== 'ready') throw new Error(`expected a ready turn, got ${turn.kind}`)
  const opened = await turn.request.threadFactory?.()
  return {...turn, opened}
}

describe('createWebThreads: openTurn', () => {
  it('opens a public thread and posts the prompt under the operator’s login, when the engine asks for it', async () => {
    // #given
    const {discord, open} = setup()

    // #when
    const turn = await open()

    // #then nothing is created before admission
    expect(discord.create).not.toHaveBeenCalled()

    // #when
    const {request, opened, threadId} = await admitted(turn)

    // #then
    expect(discord.create).toHaveBeenCalledExactlyOnceWith({name: 'fro-bot: widget', type: ChannelType.PublicThread})
    const thread = [...discord.threads.values()][0]
    expect(thread?.sent).toEqual(['**octocat** (web):\nfix the login'])
    expect(opened).toEqual({ok: true, threadId: thread?.id})
    expect(threadId()).toBe(thread?.id)
    expect(request).toMatchObject({
      surface: 'web',
      channelId: CHANNEL,
      runId: 'run-1',
      guildId: 'guild-1',
      persistOperatorPrompt: true,
      sender: 'octocat',
    })
    expect(request.threadId).toBeUndefined()
    expect(request.onSessionTitle).toBeTypeOf('function')
  })

  it('posts in the thread it resumes, and reads its history as a mention there does', async () => {
    // #given
    const {discord, open} = setup()
    const thread = discord.addThread()

    // #when
    const {request, opened} = await admitted(await open({threadId: thread.id}))

    // #then
    expect(discord.create).not.toHaveBeenCalled()
    expect(thread.sent).toEqual(['**octocat** (web):\nfix the login'])
    expect(opened).toEqual({ok: true, threadId: thread.id})
    expect(request.threadId).toBe(thread.id)
    expect(request.messageIds).toHaveLength(1)
    expect(request.newSession).toBeTypeOf('function')
  })

  it.each([
    ['unknown', undefined],
    ['of another channel', {id: '42', parentId: 'channel-2'}],
  ])('answers not-found for a thread that is %s, and posts nothing', async (_label, other) => {
    // #given
    const {discord, open} = setup()
    const thread = other === undefined ? undefined : discord.addThread(other)

    // #when
    const turn = await open({threadId: '42'})

    // #then
    expect(turn).toEqual({kind: 'not-found'})
    expect(thread?.sent ?? []).toEqual([])
  })

  it('refuses a locked thread', async () => {
    // #given
    const {discord, open} = setup()
    const thread = discord.addThread({locked: true})

    // #when / #then
    expect(await open({threadId: thread.id})).toEqual({kind: 'closed'})
    expect(thread.sent).toEqual([])
  })

  it.each([
    ['not connected', (discord: ReturnType<typeof makeFakeDiscord>) => discord.disconnect()],
    [
      'failing',
      (discord: ReturnType<typeof makeFakeDiscord>) => discord.fetch.mockRejectedValue(new Error('Discord 500')),
    ],
  ])('says Discord is unavailable while it is %s', async (_label, breakIt) => {
    // #given
    const {discord, open} = setup()
    breakIt(discord)

    // #when / #then
    expect(await open()).toEqual({kind: 'unavailable'})
    expect(await open({threadId: '42'})).toEqual({kind: 'unavailable'})
  })

  it('fails the thread factory when the thread cannot be created', async () => {
    // #given
    const {discord, open} = setup()
    discord.create.mockRejectedValue(new Error('Missing Permissions'))

    // #when
    const {opened} = await admitted(await open())

    // #then
    expect(opened).toMatchObject({ok: false})
  })

  it('shows the web what the thread is told', async () => {
    // #given
    const {open, discord, observeRunOutput} = setup()
    const {request} = await admitted(await open())

    // #when
    await request.replySink.send('thread', {content: 'Queued'})
    request.web?.finish()

    // #then
    expect([...discord.threads.values()][0]?.sent).toContain('Queued')
    expect(observeRunOutput).toHaveBeenLastCalledWith('run-1', 'Queued', {final: true})
  })
})

describe('formatWebPrompt', () => {
  it('reads back what it wrote', () => {
    const [message] = formatWebPrompt('octocat', 'fix it')
    expect(parseWebPrompt(message ?? '')).toEqual({login: 'octocat', text: 'fix it'})
  })

  it('splits a long prompt into messages Discord takes, losing nothing but the breaks', () => {
    // #given
    const prompt = `${'word '.repeat(700)}\n${'x'.repeat(4000)}`

    // #when
    const parts = formatWebPrompt('octocat', prompt)

    // #then
    expect(parts.length).toBeGreaterThan(1)
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(2000)
    const text = parts.map(part => parseWebPrompt(part)?.text ?? '').join('')
    expect(text.replaceAll(/\s/g, '')).toBe(prompt.replaceAll(/\s/g, ''))
  })

  it('takes no other message for a web prompt', () => {
    expect(parseWebPrompt('**Ana**: hello')).toBeNull()
  })
})
