import type {Guild, GuildMember, Message, TextChannel} from 'discord.js'
import type {BindingsStore} from '../bindings/store.js'
import type {MentionDeps} from './mentions.js'

import {PermissionsBitField} from 'discord.js'
import {Effect} from 'effect'
import {beforeEach, describe, expect, it, vi} from 'vitest'

// ---------------------------------------------------------------------------
// Mock execute/run so mentions.test.ts does not need a full coordination stack
// ---------------------------------------------------------------------------

vi.mock('../execute/run.js', () => ({
  runMention: vi.fn().mockResolvedValue(undefined),
}))

const BOT_USER_ID = 'bot-user-123'
const CHANNEL_ID = 'ch-abc'
const TRIGGER_ROLE_ID = 'role-xyz'

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

function makeGuildMember(overrides: {hasRole?: boolean; hasManageChannels?: boolean} = {}): GuildMember {
  const {hasRole = false, hasManageChannels = false} = overrides
  const permissions = new PermissionsBitField(hasManageChannels ? PermissionsBitField.Flags.ManageChannels : 0n)
  return {
    roles: {
      cache: {
        has: (roleId: string) => hasRole && roleId === TRIGGER_ROLE_ID,
      },
    },
    permissions,
  } as unknown as GuildMember
}

function makeGuild(member: GuildMember | null | 'throw'): Guild {
  return {
    members: {
      fetch: async (_userId: string): Promise<GuildMember> => {
        if (member === 'throw') throw new Error('fetch failed')
        if (member === null) throw new Error('unknown member')
        return member
      },
    },
  } as unknown as Guild
}

function makeReplyFn(): ReturnType<typeof vi.fn> {
  return vi.fn().mockResolvedValue(undefined)
}

function makeMessage(
  overrides: Partial<{
    isThread: boolean
    mentionsBot: boolean
    guildMember: GuildMember | null | 'throw'
    guild: Guild | null
    replyFn: ReturnType<typeof vi.fn>
    startThreadFn: ReturnType<typeof vi.fn>
    content: string
    parentId: string | null
  }> = {},
): Message {
  const {
    isThread = false,
    mentionsBot = true,
    guild: guildOverride,
    guildMember = makeGuildMember({hasManageChannels: true}),
    replyFn = makeReplyFn(),
    startThreadFn = vi.fn().mockResolvedValue({id: 'thread-1', send: vi.fn().mockResolvedValue(undefined)}),
    content = 'please do the thing',
    parentId = CHANNEL_ID,
  } = overrides

  const guild = guildOverride === undefined ? makeGuild(guildMember) : guildOverride

  return {
    channel: {
      id: isThread ? 'thread-7' : CHANNEL_ID,
      isThread: () => isThread,
      ...(isThread ? {parentId} : {}),
    } as unknown as TextChannel,
    mentions: {
      has: (id: string) => mentionsBot && id === BOT_USER_ID,
    },
    author: {id: 'user-111', bot: false},
    guild,
    startThread: startThreadFn,
    reply: replyFn,
    content,
    attachments: new Map(),
  } as unknown as Message
}

function makeBindingsStore(result: 'found' | 'not-found' | 'error'): BindingsStore {
  const getBindingByChannelId = vi.fn(async (_channelId: string) => {
    if (result === 'found') {
      return {
        success: true as const,
        data: {
          owner: 'acme',
          repo: 'widget',
          channelId: CHANNEL_ID,
          channelName: 'widget-dev',
          workspacePath: '/repo',
          createdAt: '2026-01-01T00:00:00Z',
          createdByDiscordId: 'user-1',
        },
      }
    }
    if (result === 'not-found') {
      return {success: true as const, data: null}
    }
    // error
    return {success: false as const, error: new Error('store connection error')}
  })
  return {getBindingByChannelId} as unknown as BindingsStore
}

function makeRunMentionDeps(): MentionDeps['run'] {
  return {
    coordinationConfig: {} as MentionDeps['run']['coordinationConfig'],
    identity: 'discord-gateway',
    checkRepoQuiescence: vi.fn(),
    concurrency: {
      tryAcquire: vi.fn().mockReturnValue('ok'),
      release: vi.fn(),
      activeCount: vi.fn().mockReturnValue(0),
      max: 3,
    },
    queue: {
      enqueue: vi.fn().mockReturnValue('queued'),
      pendingCount: vi.fn().mockReturnValue(0),
      takeNext: vi.fn().mockReturnValue(undefined),
      waitingChannels: vi.fn().mockReturnValue([]),
      clear: vi.fn().mockReturnValue([]),
      removeBy: vi.fn().mockReturnValue(undefined),
      isFull: vi.fn(() => false),
      updateLast: vi.fn(() => undefined),
    },
    attachUrl: 'http://workspace:9200',
    attachToken: 'secret-token',
    runTimeoutMs: 600_000,
    runInactivityTimeoutMs: 300_000,
    botUserId: 'bot-user-id',
    logger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
    approvalRegistry: {
      register: vi.fn(),
      has: vi.fn().mockReturnValue(false),
      pending: vi.fn().mockReturnValue([]),
      hasPendingForScope: vi.fn().mockReturnValue(false),
      describePendingForScope: vi.fn().mockReturnValue([]),
      describePendingForRun: vi.fn().mockReturnValue([]),
      handleDecision: vi.fn().mockResolvedValue('ok'),
      applySettlement: vi.fn(),
      autoApprove: vi.fn().mockResolvedValue('not-found'),
      attachMessage: vi.fn(),
      markMessagePostFailed: vi.fn(),
      rejectUndeliverable: vi.fn().mockResolvedValue('rejected'),
      disposeRun: vi.fn(),
      confirmReply: vi.fn(),
      disposeAll: vi.fn(),
    },
    approvalMode: 'approval-required' as const,
    statusMode: 'live-status' as const,
    persona: null,
    ensureClone: vi.fn().mockResolvedValue({success: true as const, data: '/workspace/repos/acme/widget'}),
    readyz: vi.fn().mockResolvedValue({success: true as const, data: {ready: true, opencode: 'ready'}}),
    startOpencode: vi.fn().mockResolvedValue({success: true, data: undefined}),
    stopOpencode: vi.fn().mockResolvedValue({success: true, data: 'stopped'}),
    stopOpencodeKeepingDatabase: vi.fn().mockResolvedValue({success: false, error: {kind: 'network-error'}}),
    sessionStore: {
      restore: vi.fn().mockResolvedValue({success: true, data: {base: {kind: 'empty'}, uploaded: false}}),
      save: vi.fn().mockResolvedValue(true),
    },
    update: vi.fn().mockResolvedValue({
      success: true as const,
      data: {
        kind: 'ready' as const,
        change: 'unchanged' as const,
        branch: 'main',
        sha: 'a'.repeat(40),
        checkedAt: '2026-01-01T00:00:00.000Z',
      },
    }),
    previewRecovery: vi.fn(),
    recover: vi.fn(),
    listBackups: vi.fn(),
    recoveryBudgetMs: 569_000,
  }
}

function makeNoopLogger(): MentionDeps['logger'] {
  return {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()}
}

function makeDeps(overrides: Partial<MentionDeps> = {}): MentionDeps {
  return {
    bindingsStore: overrides.bindingsStore ?? makeBindingsStore('found'),
    triggerRoleId: overrides.triggerRoleId === undefined ? null : overrides.triggerRoleId,
    run: overrides.run ?? makeRunMentionDeps(),
    logger: overrides.logger ?? makeNoopLogger(),
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('handleMention', () => {
  let runMentionMock: ReturnType<typeof vi.fn>

  beforeEach(async () => {
    const runModule = await import('../execute/run.js')
    runMentionMock = vi.mocked(runModule.runMention)
    runMentionMock.mockReset()
    runMentionMock.mockResolvedValue(undefined)
  })

  // ── Early guards ────────────────────────────────────────────────────────────

  describe('early guards', () => {
    it('skips (no-op) when bot is not actually mentioned (reply-chain only)', async () => {
      // #given
      const {handleMention} = await import('./mentions.js')
      const replyFn1 = makeReplyFn()
      const message = makeMessage({mentionsBot: false, replyFn: replyFn1})
      const deps = makeDeps()

      // #when
      await Effect.runPromise(handleMention(message, BOT_USER_ID, deps))

      // #then
      expect(replyFn1).not.toHaveBeenCalled()
      expect(runMentionMock).not.toHaveBeenCalled()
    })
  })

  // ── Authorization gate ──────────────────────────────────────────────────────

  describe('authorization gate', () => {
    it('denies with "not authorized" reply when member lacks triggerRoleId', async () => {
      // #given
      const {handleMention} = await import('./mentions.js')
      const member = makeGuildMember({hasRole: false, hasManageChannels: true})
      const replyFn = makeReplyFn()
      const message = makeMessage({guildMember: member, replyFn})
      const deps = makeDeps({triggerRoleId: TRIGGER_ROLE_ID})

      // #when
      await Effect.runPromise(handleMention(message, BOT_USER_ID, deps))

      // #then
      expect(replyFn).toHaveBeenCalledOnce()
      const reply0 = replyFn.mock.calls[0]?.[0] as {content?: string; allowedMentions?: unknown} | undefined
      expect(reply0?.content).toContain('not authorized')
      expect(reply0?.allowedMentions).toEqual({parse: []})
      expect(runMentionMock).not.toHaveBeenCalled()
    })

    it('allows when member has the triggerRoleId', async () => {
      // #given
      const {handleMention} = await import('./mentions.js')
      const member = makeGuildMember({hasRole: true})
      const message = makeMessage({guildMember: member})
      const deps = makeDeps({triggerRoleId: TRIGGER_ROLE_ID})

      // #when
      await Effect.runPromise(handleMention(message, BOT_USER_ID, deps))

      // #then — runMention was called (not blocked)
      expect(runMentionMock).toHaveBeenCalledOnce()
    })

    it('denies with "not authorized" reply when triggerRoleId is null and member lacks ManageChannels', async () => {
      // #given
      const {handleMention} = await import('./mentions.js')
      const member = makeGuildMember({hasManageChannels: false})
      const replyFn = makeReplyFn()
      const message = makeMessage({guildMember: member, replyFn})
      const deps = makeDeps({triggerRoleId: null})

      // #when
      await Effect.runPromise(handleMention(message, BOT_USER_ID, deps))

      // #then
      expect(replyFn).toHaveBeenCalledOnce()
      const reply1 = replyFn.mock.calls[0]?.[0] as {content?: string; allowedMentions?: unknown} | undefined
      expect(reply1?.content).toContain('not authorized')
      expect(reply1?.allowedMentions).toEqual({parse: []})
      expect(runMentionMock).not.toHaveBeenCalled()
    })

    it('allows when triggerRoleId is null and member has ManageChannels', async () => {
      // #given
      const {handleMention} = await import('./mentions.js')
      const member = makeGuildMember({hasManageChannels: true})
      const message = makeMessage({guildMember: member})
      const deps = makeDeps({triggerRoleId: null})

      // #when
      await Effect.runPromise(handleMention(message, BOT_USER_ID, deps))

      // #then — runMention called
      expect(runMentionMock).toHaveBeenCalledOnce()
    })

    it('fails closed (denies) when guild.members.fetch throws', async () => {
      // #given
      const {handleMention} = await import('./mentions.js')
      const replyFn = makeReplyFn()
      const message = makeMessage({guildMember: 'throw', replyFn})
      const deps = makeDeps({triggerRoleId: null})

      // #when
      await Effect.runPromise(handleMention(message, BOT_USER_ID, deps))

      // #then — fail-closed: deny, no execution
      expect(replyFn).toHaveBeenCalledOnce()
      const reply2 = replyFn.mock.calls[0]?.[0] as {content?: string; allowedMentions?: unknown} | undefined
      expect(reply2?.content).toContain('not authorized')
      expect(reply2?.allowedMentions).toEqual({parse: []})
      expect(runMentionMock).not.toHaveBeenCalled()
    })

    it('skips (no-op) when guild is null (DM context)', async () => {
      // #given
      const {handleMention} = await import('./mentions.js')
      const replyFn = makeReplyFn()
      const message = makeMessage({guild: null, replyFn})
      const deps = makeDeps()

      // #when
      await Effect.runPromise(handleMention(message, BOT_USER_ID, deps))

      // #then — no reply, no execution (silently skipped — DM with no guild)
      expect(replyFn).not.toHaveBeenCalled()
      expect(runMentionMock).not.toHaveBeenCalled()
    })
  })

  // ── Binding lookup ──────────────────────────────────────────────────────────

  describe('binding lookup', () => {
    it('replies with "not bound" when no binding exists for the channel', async () => {
      // #given
      const {handleMention} = await import('./mentions.js')
      const member = makeGuildMember({hasManageChannels: true})
      const replyFn = makeReplyFn()
      const message = makeMessage({guildMember: member, replyFn})
      const deps = makeDeps({bindingsStore: makeBindingsStore('not-found'), triggerRoleId: null})

      // #when
      await Effect.runPromise(handleMention(message, BOT_USER_ID, deps))

      // #then
      expect(replyFn).toHaveBeenCalledOnce()
      const reply3 = replyFn.mock.calls[0]?.[0] as {content?: string; allowedMentions?: unknown} | undefined
      expect(reply3?.content).toContain('not bound')
      expect(reply3?.allowedMentions).toEqual({parse: []})
      expect(runMentionMock).not.toHaveBeenCalled()
    })

    it('replies with "try again" when binding store returns an error', async () => {
      // #given
      const {handleMention} = await import('./mentions.js')
      const member = makeGuildMember({hasManageChannels: true})
      const replyFn = makeReplyFn()
      const message = makeMessage({guildMember: member, replyFn})
      const deps = makeDeps({bindingsStore: makeBindingsStore('error'), triggerRoleId: null})

      // #when
      await Effect.runPromise(handleMention(message, BOT_USER_ID, deps))

      // #then — coarse message, no internal detail
      expect(replyFn).toHaveBeenCalledOnce()
      const call = replyFn.mock.calls[0]?.[0] as {content?: string; allowedMentions?: unknown} | undefined
      expect(call?.allowedMentions).toEqual({parse: []})
      // Must not leak the internal error message
      expect(call?.content).not.toContain('store connection error')
      expect(runMentionMock).not.toHaveBeenCalled()
    })
  })

  // ── Happy path ──────────────────────────────────────────────────────────────

  describe('authorized happy path', () => {
    it('calls runMention with the correct binding after auth + binding succeed', async () => {
      // #given
      const {handleMention} = await import('./mentions.js')
      const member = makeGuildMember({hasManageChannels: true})
      const message = makeMessage({guildMember: member})
      const runDeps = makeRunMentionDeps()
      const deps = makeDeps({triggerRoleId: null, run: runDeps})

      // #when
      await Effect.runPromise(handleMention(message, BOT_USER_ID, deps))

      // #then — runMention called with the right binding
      expect(runMentionMock).toHaveBeenCalledOnce()
      const [calledMessage, calledBinding, calledDeps] = runMentionMock.mock.calls[0] as [Message, unknown, unknown]
      const binding = calledBinding as {owner: string; repo: string}
      expect(calledMessage).toBe(message)
      expect(binding.owner).toBe('acme')
      expect(binding.repo).toBe('widget')
      expect(calledDeps).toBe(runDeps)
    })

    it('does not expose binding lookup result to binding store errors (no runMention call)', async () => {
      // #given
      const {handleMention} = await import('./mentions.js')
      const member = makeGuildMember({hasManageChannels: true})
      const message = makeMessage({guildMember: member})
      const deps = makeDeps({bindingsStore: makeBindingsStore('error')})

      // #when
      await Effect.runPromise(handleMention(message, BOT_USER_ID, deps))

      // #then
      expect(runMentionMock).not.toHaveBeenCalled()
    })
  })

  // ── Concurrency storm regression ────────────────────────────────────────────
  //
  // Verifies that duplicate mentions for the same channel do NOT each invoke
  // ensureClone before the busy/cap rejection fires. ensureClone is now owned
  // by runMention (after the concurrency gate), so mentions.ts never calls it.
  // This test confirms the ordering invariant at the mentions.ts boundary.

  describe('concurrency storm: duplicate mentions do not call ensureClone before rejection', () => {
    it('runMention is called once per mention — mentions.ts does not call ensureClone directly', async () => {
      // #given — two concurrent mentions for the same channel
      const {handleMention} = await import('./mentions.js')
      const member = makeGuildMember({hasManageChannels: true})
      const message1 = makeMessage({guildMember: member})
      const message2 = makeMessage({guildMember: member})

      // makeRunMentionDeps() already includes ensureClone as a vi.fn() spy.
      // runMention is mocked at module level — it will not actually call ensureClone.
      // The spy on run.ensureClone must remain uncalled because mentions.ts never
      // invokes it directly; only runMention (mocked) would call it.
      const runDeps = makeRunMentionDeps()
      const ensureCloneSpy = runDeps.ensureClone as ReturnType<typeof vi.fn>
      runMentionMock.mockResolvedValue(undefined)

      const deps = makeDeps({run: runDeps})

      // #when — both mentions fire concurrently
      await Promise.all([
        Effect.runPromise(handleMention(message1, BOT_USER_ID, deps)),
        Effect.runPromise(handleMention(message2, BOT_USER_ID, deps)),
      ])

      // #then — runMention was called for both (mentions.ts delegates to runMention)
      expect(runMentionMock).toHaveBeenCalledTimes(2)
      // #and — ensureClone was NOT called from mentions.ts (it lives in runMention now)
      expect(ensureCloneSpy).not.toHaveBeenCalled()
    })

    it('when runMention rejects busy, mentions.ts does not call ensureClone', async () => {
      // #given — first mention acquires slot; second is rejected as busy by runMention
      const {handleMention} = await import('./mentions.js')
      const member = makeGuildMember({hasManageChannels: true})
      const replyFn = makeReplyFn()
      const message = makeMessage({guildMember: member, replyFn})

      // makeRunMentionDeps() already includes ensureClone as a vi.fn() spy.
      // runMention is mocked — it handles busy internally without calling ensureClone.
      const runDeps = makeRunMentionDeps()
      const ensureCloneSpy = runDeps.ensureClone as ReturnType<typeof vi.fn>
      runMentionMock.mockResolvedValue(undefined)

      const deps = makeDeps({run: runDeps})

      // #when
      await Effect.runPromise(handleMention(message, BOT_USER_ID, deps))

      // #then — mentions.ts never called ensureClone; runMention owns that
      expect(ensureCloneSpy).not.toHaveBeenCalled()
      expect(runMentionMock).toHaveBeenCalledOnce()
    })
  })

  // ── allowedMentions invariant ───────────────────────────────────────────────

  describe('allowedMentions: {parse: []} invariant', () => {
    const expectSafeReply = (replyFn: ReturnType<typeof vi.fn>) => {
      for (const call of replyFn.mock.calls) {
        const arg = call[0] as {allowedMentions?: unknown}
        expect(arg.allowedMentions).toEqual({parse: []})
      }
    }

    it('unauthorized reply uses allowedMentions: {parse: []}', async () => {
      const {handleMention} = await import('./mentions.js')
      const member = makeGuildMember({hasManageChannels: false})
      const replyFn = makeReplyFn()
      const message = makeMessage({guildMember: member, replyFn})
      const deps = makeDeps({triggerRoleId: null})
      await Effect.runPromise(handleMention(message, BOT_USER_ID, deps))
      expectSafeReply(replyFn)
    })

    it('not-bound reply uses allowedMentions: {parse: []}', async () => {
      const {handleMention} = await import('./mentions.js')
      const member = makeGuildMember({hasManageChannels: true})
      const replyFn = makeReplyFn()
      const message = makeMessage({guildMember: member, replyFn})
      const deps = makeDeps({bindingsStore: makeBindingsStore('not-found')})
      await Effect.runPromise(handleMention(message, BOT_USER_ID, deps))
      expectSafeReply(replyFn)
    })

    it('store-error reply uses allowedMentions: {parse: []}', async () => {
      const {handleMention} = await import('./mentions.js')
      const member = makeGuildMember({hasManageChannels: true})
      const replyFn = makeReplyFn()
      const message = makeMessage({guildMember: member, replyFn})
      const deps = makeDeps({bindingsStore: makeBindingsStore('error')})
      await Effect.runPromise(handleMention(message, BOT_USER_ID, deps))
      expectSafeReply(replyFn)
    })
  })
  describe('in a thread', () => {
    const run = async (message: Message, store = makeBindingsStore('found')) => {
      const {handleMention} = await import('./mentions.js')
      await Effect.runPromise(handleMention(message, BOT_USER_ID, makeDeps({bindingsStore: store})))
      return store
    }

    it.each([`<@${BOT_USER_ID}> now add tests`, `<@!${BOT_USER_ID}> now add tests`, `and <@${BOT_USER_ID}>`])(
      'accepts a typed mention, with the binding of the parent channel (%s)',
      async content => {
        // #given
        const {runMention} = await import('../execute/run.js')
        const message = makeMessage({isThread: true, content})

        // #when
        const store = await run(message)

        // #then
        expect(store.getBindingByChannelId).toHaveBeenCalledExactlyOnceWith(CHANNEL_ID)
        expect(vi.mocked(runMention)).toHaveBeenCalledExactlyOnceWith(message, expect.anything(), expect.anything())
      },
    )

    it.each([
      ['a reply that only pings the bot', 'thanks, looks good'],
      ['@everyone', '@everyone standup in five'],
      ['@here', '@here anyone?'],
      ['a role ping', '<@&role-bots> please look'],
      ['another user’s mention', '<@someone-else> please look'],
    ])('ignores %s', async (_label, content) => {
      // #given — Discord still counts the bot as mentioned
      const {runMention} = await import('../execute/run.js')
      const reply = makeReplyFn()
      const message = makeMessage({isThread: true, mentionsBot: true, content, replyFn: reply})

      // #when
      await run(message)

      // #then
      expect(vi.mocked(runMention)).not.toHaveBeenCalled()
      expect(reply).not.toHaveBeenCalled()
    })

    it('refuses someone without permission, as in the channel', async () => {
      // #given
      const {runMention} = await import('../execute/run.js')
      const reply = makeReplyFn()
      const message = makeMessage({
        isThread: true,
        content: `<@${BOT_USER_ID}> now add tests`,
        guildMember: makeGuildMember(),
        replyFn: reply,
      })

      // #when
      await run(message)

      // #then
      expect(vi.mocked(runMention)).not.toHaveBeenCalled()
      expect(reply).toHaveBeenCalledWith(
        expect.objectContaining({content: 'You are not authorized to run tasks here.'}),
      )
    })

    it.each<[string, string | null, 'found' | 'not-found']>([
      ['the parent channel is not bound', CHANNEL_ID, 'not-found'],
      ['the thread has no parent', null, 'found'],
    ])('runs nothing when %s', async (_label, parentId, bound) => {
      // #given
      const {runMention} = await import('../execute/run.js')
      const reply = makeReplyFn()
      const message = makeMessage({
        isThread: true,
        parentId,
        content: `<@${BOT_USER_ID}> now add tests`,
        replyFn: reply,
      })

      // #when
      await run(message, makeBindingsStore(bound))

      // #then
      expect(vi.mocked(runMention)).not.toHaveBeenCalled()
      expect(reply).toHaveBeenCalledOnce()
    })
  })

  it('still accepts in a channel a mention that was not typed, as before', async () => {
    // #given
    const {runMention} = await import('../execute/run.js')
    const {handleMention} = await import('./mentions.js')

    // #when
    await Effect.runPromise(handleMention(makeMessage({content: 'no typed mention here'}), BOT_USER_ID, makeDeps()))

    // #then
    expect(vi.mocked(runMention)).toHaveBeenCalledOnce()
  })
})
