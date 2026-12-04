import type {Logger} from '../../shared/logger.js'
import type {TriggerConfig} from './types.js'
import {beforeEach, describe, expect, it} from 'vitest'
import {createMockLogger} from '../../shared/test-helpers.js'
import {
  createDiscussionCommentCreatedEvent,
  createIssueCommentCreatedEvent,
  createIssuesOpenedEvent,
  createPullRequestOpenedEvent,
  createPullRequestReviewCommentCreatedEvent,
} from './__fixtures__/payloads.js'
import {checkSkipConditions, extractCommand, hasBotMention, routeEvent} from './router.js'
import {createMockGitHubContext} from './test-helpers.js'
import {ALL_AUTHOR_ASSOCIATIONS, ALLOWED_ASSOCIATIONS} from './types.js'

describe('hasBotMention', () => {
  it('detects @botname mention', () => {
    // #given a comment with @fro-bot mention
    const text = 'Hey @fro-bot can you help?'

    // #when checking for mention
    const result = hasBotMention(text, 'fro-bot')

    // #then it should detect the mention
    expect(result).toBe(true)
  })

  it('detects @botname[bot] mention', () => {
    // #given a comment with @fro-bot[bot] mention
    const text = 'Hey @fro-bot[bot] can you help?'

    // #when checking for mention
    const result = hasBotMention(text, 'fro-bot')

    // #then it should detect the mention
    expect(result).toBe(true)
  })

  it('does NOT match partial bot names like @fro-botty', () => {
    // #given a comment with @fro-botty (different bot)
    const text = 'Hey @fro-botty can you help?'

    // #when checking for @fro-bot mention
    const result = hasBotMention(text, 'fro-bot')

    // #then it should NOT detect a mention
    expect(result).toBe(false)
  })

  it('is case-insensitive', () => {
    // #given a comment with uppercase mention
    const text = 'Hey @FRO-BOT can you help?'

    // #when checking for mention
    const result = hasBotMention(text, 'fro-bot')

    // #then it should detect the mention
    expect(result).toBe(true)
  })

  it('detects mention at end of line', () => {
    // #given a comment ending with @fro-bot
    const text = 'Please review @fro-bot'

    // #when checking for mention
    const result = hasBotMention(text, 'fro-bot')

    // #then it should detect the mention
    expect(result).toBe(true)
  })

  it('returns false for empty login', () => {
    // #given an empty bot login
    const text = '@fro-bot help'

    // #when checking with empty login
    const result = hasBotMention(text, '')

    // #then it should return false
    expect(result).toBe(false)
  })

  it('handles special regex characters in bot name', () => {
    // #given a bot name with special characters
    const text = '@bot.name[bot] help'

    // #when checking for mention
    const result = hasBotMention(text, 'bot.name')

    // #then it should detect the mention
    expect(result).toBe(true)
  })

  it('normalizes [bot] suffix from botLogin before matching', () => {
    // #given a comment mentioning @fro-bot and a botLogin with [bot] suffix
    // (getBotLogin() returns 'fro-bot[bot]' from the GitHub API)
    const text = 'Hey @fro-bot can you help?'

    // #when checking for mention with the [bot]-suffixed login
    const result = hasBotMention(text, 'fro-bot[bot]')

    // #then it should detect the mention (stripping [bot] before matching)
    expect(result).toBe(true)
  })
})

describe('extractCommand', () => {
  it('extracts command after @botname', () => {
    // #given a comment with a command
    const text = '@fro-bot review this PR'

    // #when extracting the command
    const result = extractCommand(text, 'fro-bot')

    // #then it should extract the command
    expect(result).toEqual({
      raw: 'review this PR',
      action: 'review',
      args: 'this PR',
    })
  })

  it('extracts command after @botname[bot]', () => {
    // #given a comment with [bot] suffix
    const text = '@fro-bot[bot] help me'

    // #when extracting the command
    const result = extractCommand(text, 'fro-bot')

    // #then it should extract the command
    expect(result).toEqual({
      raw: 'help me',
      action: 'help',
      args: 'me',
    })
  })

  it('returns null when no mention', () => {
    // #given a comment without mention
    const text = 'No mention here'

    // #when extracting the command
    const result = extractCommand(text, 'fro-bot')

    // #then it should return null
    expect(result).toBeNull()
  })

  it('returns null action when mention has no following text', () => {
    // #given a comment with just the mention
    const text = 'Hey @fro-bot'

    // #when extracting the command
    const result = extractCommand(text, 'fro-bot')

    // #then it should return empty command
    expect(result).toEqual({
      raw: '',
      action: null,
      args: '',
    })
  })

  it('handles multiline commands', () => {
    // #given a multiline comment
    const text = '@fro-bot review\nThis is a detailed\nrequest'

    // #when extracting the command
    const result = extractCommand(text, 'fro-bot')

    // #then it should capture the full text
    expect(result?.raw).toContain('review')
    expect(result?.action).toBe('review')
  })

  it('returns null for empty login', () => {
    // #given an empty bot login
    const text = '@fro-bot help'

    // #when extracting with empty login
    const result = extractCommand(text, '')

    // #then it should return null
    expect(result).toBeNull()
  })
})

describe('checkSkipConditions', () => {
  let logger: Logger
  let config: TriggerConfig

  beforeEach(() => {
    logger = createMockLogger()
    config = {
      botLogin: 'fro-bot',
      botLoginVerified: false,
      requireMention: true,
      allowedAssociations: ALLOWED_ASSOCIATIONS,
      skipDraftPRs: true,
      promptInput: null,
      senderAssociation: null,
      reviewSkipLabel: null,
    }
  })

  it('skips unsupported events', () => {
    // #given an unsupported event context
    const payload = createIssueCommentCreatedEvent()
    const ghContext = createMockGitHubContext('push', payload)
    const context = {
      eventType: 'unsupported' as const,
      eventName: 'push',
      repo: ghContext.repo,
      ref: ghContext.ref,
      sha: ghContext.sha,
      runId: ghContext.runId,
      actor: ghContext.actor,
      author: null,
      target: null,
      commentBody: null,
      commentId: null,
      hasMention: false,
      command: null,
      isBotReviewRequested: false,
      action: null,
      raw: ghContext,
    }

    // #when checking skip conditions
    const result = checkSkipConditions(context, config, logger)

    // #then it should skip with unsupported_event reason
    expect(result.shouldSkip).toBe(true)
    expect(result.shouldSkip && result.reason).toBe('unsupported_event')
  })

  it('skips non-created comment actions', () => {
    // #given an edited comment
    const payload = createIssueCommentCreatedEvent({action: 'edited'})
    const ghContext = createMockGitHubContext('issue_comment', payload)
    const context = {
      eventType: 'issue_comment' as const,
      eventName: 'issue_comment',
      repo: ghContext.repo,
      ref: ghContext.ref,
      sha: ghContext.sha,
      runId: ghContext.runId,
      actor: ghContext.actor,
      author: {login: 'commenter', association: 'MEMBER', isBot: false},
      target: {kind: 'issue' as const, number: 123, title: 'Test', body: null, locked: false},
      commentBody: 'test',
      commentId: 456,
      hasMention: true,
      command: null,
      isBotReviewRequested: false,
      action: 'edited',
      raw: ghContext,
    }

    // #when checking skip conditions
    const result = checkSkipConditions(context, config, logger)

    // #then it should skip with action_not_created reason
    expect(result.shouldSkip).toBe(true)
    expect(result.shouldSkip && result.reason).toBe('action_not_created')
  })

  it('skips locked issues', () => {
    // #given a locked issue
    const payload = createIssueCommentCreatedEvent({issueLocked: true})
    const ghContext = createMockGitHubContext('issue_comment', payload)
    const context = {
      eventType: 'issue_comment' as const,
      eventName: 'issue_comment',
      repo: ghContext.repo,
      ref: ghContext.ref,
      sha: ghContext.sha,
      runId: ghContext.runId,
      actor: ghContext.actor,
      author: {login: 'commenter', association: 'MEMBER', isBot: false},
      target: {kind: 'issue' as const, number: 123, title: 'Test', body: null, locked: true},
      commentBody: '@fro-bot help',
      commentId: 456,
      hasMention: true,
      command: null,
      isBotReviewRequested: false,
      action: 'created',
      raw: ghContext,
    }

    // #when checking skip conditions
    const result = checkSkipConditions(context, config, logger)

    // #then it should skip with issue_locked reason
    expect(result.shouldSkip).toBe(true)
    expect(result.shouldSkip && result.reason).toBe('issue_locked')
  })

  it('skips self-comments (anti-loop)', () => {
    // #given a comment from the bot itself
    const payload = createIssueCommentCreatedEvent({authorLogin: 'fro-bot'})
    const ghContext = createMockGitHubContext('issue_comment', payload)
    const context = {
      eventType: 'issue_comment' as const,
      eventName: 'issue_comment',
      repo: ghContext.repo,
      ref: ghContext.ref,
      sha: ghContext.sha,
      runId: ghContext.runId,
      actor: ghContext.actor,
      author: {login: 'fro-bot', association: 'MEMBER', isBot: true},
      target: {kind: 'issue' as const, number: 123, title: 'Test', body: null, locked: false},
      commentBody: '@fro-bot help',
      commentId: 456,
      hasMention: true,
      command: null,
      isBotReviewRequested: false,
      action: 'created',
      raw: ghContext,
    }

    // #when checking skip conditions
    const result = checkSkipConditions(context, config, logger)

    // #then it should skip with self_comment reason
    expect(result.shouldSkip).toBe(true)
    expect(result.shouldSkip && result.reason).toBe('self_comment')
  })

  it('skips self-comments with [bot] suffix', () => {
    // #given a comment from the bot with [bot] suffix
    const payload = createIssueCommentCreatedEvent({authorLogin: 'fro-bot[bot]'})
    const ghContext = createMockGitHubContext('issue_comment', payload)
    const context = {
      eventType: 'issue_comment' as const,
      eventName: 'issue_comment',
      repo: ghContext.repo,
      ref: ghContext.ref,
      sha: ghContext.sha,
      runId: ghContext.runId,
      actor: ghContext.actor,
      author: {login: 'fro-bot[bot]', association: 'NONE', isBot: true},
      target: {kind: 'issue' as const, number: 123, title: 'Test', body: null, locked: false},
      commentBody: 'test',
      commentId: 456,
      hasMention: false,
      command: null,
      isBotReviewRequested: false,
      action: 'created',
      raw: ghContext,
    }

    // #when checking skip conditions
    const result = checkSkipConditions(context, config, logger)

    // #then it should skip with self_comment reason
    expect(result.shouldSkip).toBe(true)
    expect(result.shouldSkip && result.reason).toBe('self_comment')
  })

  it('skips unauthorized author associations', () => {
    // #given a comment from an unauthorized user
    const payload = createIssueCommentCreatedEvent({authorAssociation: 'NONE'})
    const ghContext = createMockGitHubContext('issue_comment', payload)
    const context = {
      eventType: 'issue_comment' as const,
      eventName: 'issue_comment',
      repo: ghContext.repo,
      ref: ghContext.ref,
      sha: ghContext.sha,
      runId: ghContext.runId,
      actor: ghContext.actor,
      author: {login: 'random-user', association: 'NONE', isBot: false},
      target: {kind: 'issue' as const, number: 123, title: 'Test', body: null, locked: false},
      commentBody: '@fro-bot help',
      commentId: 456,
      hasMention: true,
      command: null,
      isBotReviewRequested: false,
      action: 'created',
      raw: ghContext,
    }

    // #when checking skip conditions
    const result = checkSkipConditions(context, config, logger)

    // #then it should skip with unauthorized_author reason
    expect(result.shouldSkip).toBe(true)
    expect(result.shouldSkip && result.reason).toBe('unauthorized_author')
  })

  it('skips comments without mention when requireMention is true', () => {
    // #given a comment without mention
    const payload = createIssueCommentCreatedEvent({commentBody: 'Just a regular comment'})
    const ghContext = createMockGitHubContext('issue_comment', payload)
    const context = {
      eventType: 'issue_comment' as const,
      eventName: 'issue_comment',
      repo: ghContext.repo,
      ref: ghContext.ref,
      sha: ghContext.sha,
      runId: ghContext.runId,
      actor: ghContext.actor,
      author: {login: 'commenter', association: 'MEMBER', isBot: false},
      target: {kind: 'issue' as const, number: 123, title: 'Test', body: null, locked: false},
      commentBody: 'Just a regular comment',
      commentId: 456,
      hasMention: false,
      command: null,
      isBotReviewRequested: false,
      action: 'created',
      raw: ghContext,
    }

    // #when checking skip conditions
    const result = checkSkipConditions(context, config, logger)

    // #then it should skip with no_mention reason
    expect(result.shouldSkip).toBe(true)
    expect(result.shouldSkip && result.reason).toBe('no_mention')
  })

  it('allows comments without mention when requireMention is false', () => {
    // #given requireMention is false
    const configNoMention = {...config, requireMention: false}
    const payload = createIssueCommentCreatedEvent({commentBody: 'Just a regular comment'})
    const ghContext = createMockGitHubContext('issue_comment', payload)
    const context = {
      eventType: 'issue_comment' as const,
      eventName: 'issue_comment',
      repo: ghContext.repo,
      ref: ghContext.ref,
      sha: ghContext.sha,
      runId: ghContext.runId,
      actor: ghContext.actor,
      author: {login: 'commenter', association: 'MEMBER', isBot: false},
      target: {kind: 'issue' as const, number: 123, title: 'Test', body: null, locked: false},
      commentBody: 'Just a regular comment',
      commentId: 456,
      hasMention: false,
      command: null,
      isBotReviewRequested: false,
      action: 'created',
      raw: ghContext,
    }

    // #when checking skip conditions
    const result = checkSkipConditions(context, configNoMention, logger)

    // #then it should not skip
    expect(result.shouldSkip).toBe(false)
  })

  it('allows valid comments', () => {
    // #given a valid comment with mention from authorized user
    const payload = createIssueCommentCreatedEvent({
      commentBody: '@fro-bot help',
      authorAssociation: 'OWNER',
    })
    const ghContext = createMockGitHubContext('issue_comment', payload)
    const context = {
      eventType: 'issue_comment' as const,
      eventName: 'issue_comment',
      repo: ghContext.repo,
      ref: ghContext.ref,
      sha: ghContext.sha,
      runId: ghContext.runId,
      actor: ghContext.actor,
      author: {login: 'owner', association: 'OWNER', isBot: false},
      target: {kind: 'issue' as const, number: 123, title: 'Test', body: null, locked: false},
      commentBody: '@fro-bot help',
      commentId: 456,
      hasMention: true,
      command: {raw: 'help', action: 'help', args: ''},
      isBotReviewRequested: false,
      action: 'created',
      raw: ghContext,
    }

    // #when checking skip conditions
    const result = checkSkipConditions(context, config, logger)

    // #then it should not skip
    expect(result.shouldSkip).toBe(false)
  })
})

describe('routeEvent', () => {
  let logger: Logger

  beforeEach(() => {
    logger = createMockLogger()
  })

  it('routes valid issue_comment event', () => {
    // #given a valid issue_comment event
    const payload = createIssueCommentCreatedEvent({
      commentBody: '@fro-bot review',
      authorAssociation: 'MEMBER',
    })
    const ghContext = createMockGitHubContext('issue_comment', payload)
    const config = {botLogin: 'fro-bot'}

    // #when routing the event
    const result = routeEvent(ghContext, logger, config)

    // #then it should process
    expect(result.shouldProcess).toBe(true)
    expect(result.context.eventType).toBe('issue_comment')
    expect(result.context.hasMention).toBe(true)
    expect(result.context.command?.action).toBe('review')
  })

  it('detects @fro-bot mention when login has [bot] suffix', () => {
    // #given a comment mentioning @fro-bot, with login from getBotLogin() API
    const payload = createIssueCommentCreatedEvent({
      commentBody: '@fro-bot help with this',
      authorAssociation: 'OWNER',
      authorLogin: 'marcusrbrown',
    })
    const ghContext = createMockGitHubContext('issue_comment', payload)
    const config = {botLogin: 'fro-bot[bot]'}

    // #when routing the event
    const result = routeEvent(ghContext, logger, config)

    // #then it should process (not skip with no_mention)
    expect(result.shouldProcess).toBe(true)
    expect(result.context.hasMention).toBe(true)
    expect(result.context.command?.action).toBe('help')
  })

  it('skips unsupported events', () => {
    // #given a push event
    const ghContext = createMockGitHubContext('push', {})

    // #when routing the event
    const result = routeEvent(ghContext, logger)

    // #then it should not process
    expect(result.shouldProcess).toBe(false)
    expect(result.shouldProcess === false && result.skipReason).toBe('unsupported_event')
    expect(result.context.eventType).toBe('unsupported')
  })

  it('skips a discussion created event (no comment) instead of throwing', () => {
    // #given a raw `discussion` created payload, which carries no `comment`
    const payload = {
      action: 'created',
      discussion: {
        number: 7,
        title: 'New discussion',
        body: 'Hello @fro-bot',
        locked: false,
        user: {login: 'discussant'},
        author_association: 'MEMBER',
      },
      repository: {name: 'repo', owner: {login: 'owner'}},
      sender: {login: 'discussant'},
    }
    const ghContext = createMockGitHubContext('discussion', payload)

    // #when routing the event
    const result = routeEvent(ghContext, logger)

    // #then it should skip as unsupported
    expect(result.shouldProcess).toBe(false)
    expect(result.shouldProcess === false && result.skipReason).toBe('unsupported_event')
    expect(result.context.eventType).toBe('unsupported')
  })

  it('builds complete TriggerContext for issue_comment', () => {
    // #given an issue_comment on a PR
    const payload = createIssueCommentCreatedEvent({
      isPullRequest: true,
      commentBody: '@fro-bot help me please',
      authorLogin: 'contributor',
      authorAssociation: 'COLLABORATOR',
    })
    const ghContext = createMockGitHubContext('issue_comment', payload)
    const config = {botLogin: 'fro-bot'}

    // #when routing the event
    const result = routeEvent(ghContext, logger, config)

    // #then context should be complete
    expect(result.context.eventType).toBe('issue_comment')
    expect(result.context.target?.kind).toBe('pr')
    expect(result.context.author?.login).toBe('contributor')
    expect(result.context.author?.association).toBe('COLLABORATOR')
    expect(result.context.target?.body).toBe('@fro-bot help me please')
    expect(result.context.hasMention).toBe(true)
    expect(result.context.command?.action).toBe('help')
    expect(result.context.command?.args).toBe('me please')
  })

  it('applies default config when none provided', () => {
    // #given an event with no config
    const payload = createIssueCommentCreatedEvent({
      commentBody: 'No mention here',
      authorAssociation: 'MEMBER',
    })
    const ghContext = createMockGitHubContext('issue_comment', payload)

    // #when routing with default config
    const result = routeEvent(ghContext, logger)

    // #then it should use default requireMention=true
    expect(result.shouldProcess).toBe(false)
    expect(result.shouldProcess === false && result.skipReason).toBe('no_mention')
  })

  it('merges partial config with defaults', () => {
    // #given partial config
    const payload = createIssueCommentCreatedEvent({commentBody: 'No mention'})
    const ghContext = createMockGitHubContext('issue_comment', payload)
    const config = {requireMention: false}

    // #when routing with partial config
    const result = routeEvent(ghContext, logger, config)

    // #then it should merge with defaults and process
    expect(result.context.hasMention).toBe(false)
  })

  it('routes discussion_comment event', () => {
    // #given a discussion_comment event
    const payload = {
      action: 'created',
      discussion: {
        number: 42,
        title: 'Test Discussion',
        body: 'Discussion body',
        locked: false,
      },
      comment: {
        id: 789,
        body: '@fro-bot help with this',
        user: {login: 'contributor'},
        author_association: 'MEMBER',
      },
    }
    const ghContext = createMockGitHubContext('discussion_comment', payload)
    const config = {botLogin: 'fro-bot'}

    // #when routing the event
    const result = routeEvent(ghContext, logger, config)

    // #then it should process with correct context
    expect(result.shouldProcess).toBe(true)
    expect(result.context.eventType).toBe('discussion_comment')
    expect(result.context.target?.kind).toBe('discussion')
    expect(result.context.target?.number).toBe(42)
    expect(result.context.hasMention).toBe(true)
    expect(result.context.command?.action).toBe('help')
  })

  it('routes workflow_dispatch event', () => {
    // #given a workflow_dispatch event
    const payload = {
      inputs: {
        prompt: 'Please review the codebase',
      },
    }
    const ghContext = createMockGitHubContext('workflow_dispatch', payload)

    // #when routing the event
    const result = routeEvent(ghContext, logger)

    // #then it should process with correct context
    expect(result.shouldProcess).toBe(true)
    expect(result.context.eventType).toBe('workflow_dispatch')
    expect(result.context.target?.kind).toBe('manual')
    expect(result.context.target?.body).toBe('Please review the codebase')
    expect(result.context.author?.login).toBe('actor')
    expect(result.context.author?.association).toBe('OWNER')
    expect(result.context.commentBody).toBe('Please review the codebase')
  })

  it('skips workflow_dispatch event without prompt input', () => {
    // #given a workflow_dispatch event without prompt
    const payload = {
      inputs: {},
    }
    const ghContext = createMockGitHubContext('workflow_dispatch', payload)

    // #when routing the event
    const result = routeEvent(ghContext, logger)

    // #then it should skip with prompt_required reason
    expect(result.shouldProcess).toBe(false)
    expect(result.shouldProcess === false && result.skipReason).toBe('prompt_required')
  })

  it('skips workflow_dispatch event with empty prompt input', () => {
    // #given a workflow_dispatch event with empty prompt
    const payload = {
      inputs: {
        prompt: '   ',
      },
    }
    const ghContext = createMockGitHubContext('workflow_dispatch', payload)

    // #when routing the event
    const result = routeEvent(ghContext, logger)

    // #then it should skip with prompt_required reason
    expect(result.shouldProcess).toBe(false)
    expect(result.shouldProcess === false && result.skipReason).toBe('prompt_required')
  })

  it('skips discussion_comment from bot itself', () => {
    // #given a discussion comment from the bot
    const payload = {
      action: 'created',
      discussion: {number: 1, title: 'Test', locked: false},
      comment: {
        id: 1,
        body: 'Bot response',
        user: {login: 'fro-bot[bot]'},
        author_association: 'NONE',
      },
    }
    const ghContext = createMockGitHubContext('discussion_comment', payload)
    const config = {botLogin: 'some-user'}

    // #when routing the event
    const result = routeEvent(ghContext, logger, config)

    // #then it should skip with self_comment reason (bot actors are rejected)
    expect(result.shouldProcess).toBe(false)
    expect(result.shouldProcess === false && result.skipReason).toBe('self_comment')
  })

  it('skips locked discussion', () => {
    // #given a locked discussion
    const payload = {
      action: 'created',
      discussion: {number: 1, title: 'Test', locked: true},
      comment: {
        id: 1,
        body: '@fro-bot help',
        user: {login: 'user'},
        author_association: 'MEMBER',
      },
    }
    const ghContext = createMockGitHubContext('discussion_comment', payload)
    const config = {botLogin: 'fro-bot'}

    // #when routing the event
    const result = routeEvent(ghContext, logger, config)

    // #then it should skip with issue_locked reason
    expect(result.shouldProcess).toBe(false)
    expect(result.shouldProcess === false && result.skipReason).toBe('issue_locked')
  })

  describe('issues event', () => {
    it('routes issues.opened event', () => {
      // #given an issues.opened event
      const payload = {
        action: 'opened',
        issue: {
          number: 42,
          title: 'Bug: Something is broken',
          body: 'Description of the bug',
          state: 'open',
          user: {login: 'reporter'},
          locked: false,
          author_association: 'MEMBER',
        },
        repository: {
          owner: {login: 'owner'},
          name: 'repo',
        },
        sender: {login: 'reporter'},
      }
      const ghContext = createMockGitHubContext('issues', payload)
      const config = {botLogin: 'fro-bot'}

      // #when routing the event
      const result = routeEvent(ghContext, logger, config)

      // #then it should process with correct context
      expect(result.shouldProcess).toBe(true)
      expect(result.context.eventType).toBe('issues')
      expect(result.context.target?.kind).toBe('issue')
      expect(result.context.target?.number).toBe(42)
      expect(result.context.target?.title).toBe('Bug: Something is broken')
    })

    it('routes issues.edited event with bot mention', () => {
      // #given an issues.edited event with @fro-bot mention
      const payload = {
        action: 'edited',
        issue: {
          number: 42,
          title: 'Bug: Something is broken',
          body: '@fro-bot please help with this',
          state: 'open',
          user: {login: 'reporter'},
          locked: false,
          author_association: 'MEMBER',
        },
        repository: {
          owner: {login: 'owner'},
          name: 'repo',
        },
        sender: {login: 'reporter'},
      }
      const ghContext = createMockGitHubContext('issues', payload)
      const config = {botLogin: 'fro-bot'}

      // #when routing the event
      const result = routeEvent(ghContext, logger, config)

      // #then it should process and detect the mention
      expect(result.shouldProcess).toBe(true)
      expect(result.context.eventType).toBe('issues')
      expect(result.context.hasMention).toBe(true)
    })

    it('skips issues.edited event without bot mention', () => {
      // #given an issues.edited event without mention
      const payload = {
        action: 'edited',
        issue: {
          number: 42,
          title: 'Bug: Something is broken',
          body: 'Updated description without mention',
          state: 'open',
          user: {login: 'reporter'},
          locked: false,
          author_association: 'MEMBER',
        },
        repository: {
          owner: {login: 'owner'},
          name: 'repo',
        },
        sender: {login: 'reporter'},
      }
      const ghContext = createMockGitHubContext('issues', payload)
      const config = {botLogin: 'fro-bot'}

      // #when routing the event
      const result = routeEvent(ghContext, logger, config)

      // #then it should skip with no_mention reason
      expect(result.shouldProcess).toBe(false)
      expect(result.shouldProcess === false && result.skipReason).toBe('no_mention')
    })

    it('skips issues.closed event (unsupported action)', () => {
      // #given an issues.closed event
      const payload = {
        action: 'closed',
        issue: {
          number: 42,
          title: 'Bug: Something is broken',
          body: 'Description',
          state: 'closed',
          user: {login: 'reporter'},
          locked: false,
        },
        repository: {
          owner: {login: 'owner'},
          name: 'repo',
        },
        sender: {login: 'reporter'},
      }
      const ghContext = createMockGitHubContext('issues', payload)
      const config = {botLogin: 'fro-bot'}

      // #when routing the event
      const result = routeEvent(ghContext, logger, config)

      // #then it should skip with action_not_supported reason
      expect(result.shouldProcess).toBe(false)
      expect(result.shouldProcess === false && result.skipReason).toBe('action_not_supported')
    })

    it('skips issues from bot sender (type: Bot)', () => {
      // #given an issues.opened event from a bot
      const payload = {
        action: 'opened',
        issue: {
          number: 42,
          title: 'Automated issue',
          body: 'Created by automation',
          state: 'open',
          user: {login: 'automation-bot[bot]'},
          locked: false,
          author_association: 'NONE',
        },
        repository: {
          owner: {login: 'owner'},
          name: 'repo',
        },
        sender: {login: 'automation-bot[bot]', type: 'Bot'},
      }
      const ghContext = createMockGitHubContext('issues', payload)
      const config = {botLogin: 'fro-bot'}

      // #when routing the event
      const result = routeEvent(ghContext, logger, config)

      // #then it should skip with self_comment reason (bot actors are rejected)
      expect(result.shouldProcess).toBe(false)
      expect(result.shouldProcess === false && result.skipReason).toBe('self_comment')
    })

    it('skips issues from bot sender (login ends with [bot])', () => {
      // #given an issues.opened event from a bot identified by login suffix
      const payload = {
        action: 'opened',
        issue: {
          number: 42,
          title: 'Automated issue',
          body: 'Created by automation',
          state: 'open',
          user: {login: 'some-bot[bot]'},
          locked: false,
          author_association: 'NONE',
        },
        repository: {
          owner: {login: 'owner'},
          name: 'repo',
        },
        sender: {login: 'some-bot[bot]'},
      }
      const ghContext = createMockGitHubContext('issues', payload)
      const config = {botLogin: 'fro-bot'}

      // #when routing the event
      const result = routeEvent(ghContext, logger, config)

      // #then it should skip with self_comment reason (bot actors are rejected)
      expect(result.shouldProcess).toBe(false)
      expect(result.shouldProcess === false && result.skipReason).toBe('self_comment')
    })

    it('skips issues from unauthorized author association', () => {
      // #given an issues.opened event from an unauthorized user
      const payload = {
        action: 'opened',
        issue: {
          number: 42,
          title: 'Feature request',
          body: 'Please add this feature',
          state: 'open',
          user: {login: 'random-user'},
          locked: false,
          author_association: 'NONE',
        },
        repository: {
          owner: {login: 'owner'},
          name: 'repo',
        },
        sender: {login: 'random-user'},
      }
      const ghContext = createMockGitHubContext('issues', payload)
      const config = {botLogin: 'fro-bot'}

      // #when routing the event
      const result = routeEvent(ghContext, logger, config)

      // #then it should skip with unauthorized_author reason
      expect(result.shouldProcess).toBe(false)
      expect(result.shouldProcess === false && result.skipReason).toBe('unauthorized_author')
    })
  })

  describe('pull_request event', () => {
    it('routes pull_request.opened event', () => {
      // #given a pull_request.opened event
      const payload = {
        action: 'opened',
        pull_request: {
          head: {sha: 'event-head-sha'},
          number: 99,
          title: 'feat: add new feature',
          body: 'Description of the feature',
          state: 'open',
          user: {login: 'contributor'},
          draft: false,
          locked: false,
          author_association: 'COLLABORATOR',
        },
        repository: {
          owner: {login: 'owner'},
          name: 'repo',
        },
        sender: {login: 'contributor'},
      }
      const ghContext = createMockGitHubContext('pull_request', payload)
      const config = {botLogin: 'fro-bot'}

      // #when routing the event
      const result = routeEvent(ghContext, logger, config)

      // #then it should process with correct context
      expect(result.shouldProcess).toBe(true)
      expect(result.context.eventType).toBe('pull_request')
      expect(result.context.target?.kind).toBe('pr')
      expect(result.context.target?.number).toBe(99)
      expect(result.context.target?.isDraft).toBe(false)
      expect(result.context.target?.headSha).toBe('event-head-sha')
    })

    it('maps the synchronize before SHA onto target.beforeSha', () => {
      // #given a synchronize event carrying before/head SHAs
      const payload = {
        action: 'synchronize',
        before: 'old-sha',
        after: 'event-head-sha',
        pull_request: {
          head: {sha: 'event-head-sha'},
          number: 99,
          title: 'feat: add new feature',
          body: 'Description of the feature',
          state: 'open',
          user: {login: 'contributor'},
          draft: false,
          locked: false,
          author_association: 'COLLABORATOR',
        },
        repository: {owner: {login: 'owner'}, name: 'repo'},
        sender: {login: 'contributor'},
      }
      const ghContext = createMockGitHubContext('pull_request', payload)

      // #when routing the event
      const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot'})

      // #then both SHAs reach the target
      expect(result.context.target?.headSha).toBe('event-head-sha')
      expect(result.context.target?.beforeSha).toBe('old-sha')
    })

    it('maps normalized labels onto target.labels', () => {
      // #given a pull_request event with labels on the payload
      const payload = {
        action: 'synchronize',
        pull_request: {
          head: {sha: 'event-head-sha'},
          number: 99,
          title: 'feat: add new feature',
          body: 'Description of the feature',
          state: 'open',
          user: {login: 'contributor'},
          draft: false,
          locked: false,
          author_association: 'COLLABORATOR',
          labels: [
            {id: 1, name: 'skip-agent-review', color: 'ededed', description: null},
            {id: 2, name: 'needs-triage', color: 'ff0000', description: null},
          ],
        },
        repository: {
          owner: {login: 'owner'},
          name: 'repo',
        },
        sender: {login: 'contributor'},
      }
      const ghContext = createMockGitHubContext('pull_request', payload)
      const config = {botLogin: 'fro-bot'}

      // #when routing the event
      const result = routeEvent(ghContext, logger, config)

      // #then target.labels should carry the label names
      expect(result.shouldProcess).toBe(true)
      expect(result.context.target?.labels).toEqual(['skip-agent-review', 'needs-triage'])
    })

    it('routes pull_request.synchronize event', () => {
      // #given a pull_request.synchronize event
      const payload = {
        action: 'synchronize',
        pull_request: {
          head: {sha: 'event-head-sha'},
          number: 99,
          title: 'feat: add new feature',
          body: 'Description',
          state: 'open',
          user: {login: 'contributor'},
          draft: false,
          locked: false,
          author_association: 'COLLABORATOR',
        },
        repository: {
          owner: {login: 'owner'},
          name: 'repo',
        },
        sender: {login: 'contributor'},
      }
      const ghContext = createMockGitHubContext('pull_request', payload)
      const config = {botLogin: 'fro-bot'}

      // #when routing the event
      const result = routeEvent(ghContext, logger, config)

      // #then it should process
      expect(result.shouldProcess).toBe(true)
      expect(result.context.eventType).toBe('pull_request')
    })

    it('routes pull_request.reopened event', () => {
      // #given a pull_request.reopened event
      const payload = {
        action: 'reopened',
        pull_request: {
          head: {sha: 'event-head-sha'},
          number: 99,
          title: 'feat: add new feature',
          body: 'Description',
          state: 'open',
          user: {login: 'contributor'},
          draft: false,
          locked: false,
          author_association: 'COLLABORATOR',
        },
        repository: {
          owner: {login: 'owner'},
          name: 'repo',
        },
        sender: {login: 'contributor'},
      }
      const ghContext = createMockGitHubContext('pull_request', payload)
      const config = {botLogin: 'fro-bot'}

      // #when routing the event
      const result = routeEvent(ghContext, logger, config)

      // #then it should process
      expect(result.shouldProcess).toBe(true)
      expect(result.context.eventType).toBe('pull_request')
    })

    it('skips draft PRs when skipDraftPRs is true', () => {
      // #given a draft pull_request.opened event
      const payload = {
        action: 'opened',
        pull_request: {
          head: {sha: 'event-head-sha'},
          number: 99,
          title: 'feat: WIP feature',
          body: 'Description',
          state: 'open',
          user: {login: 'contributor'},
          draft: true,
          locked: false,
          author_association: 'COLLABORATOR',
        },
        repository: {
          owner: {login: 'owner'},
          name: 'repo',
        },
        sender: {login: 'contributor'},
      }
      const ghContext = createMockGitHubContext('pull_request', payload)
      const config = {botLogin: 'fro-bot', skipDraftPRs: true}

      // #when routing the event
      const result = routeEvent(ghContext, logger, config)

      // #then it should skip with draft_pr reason
      expect(result.shouldProcess).toBe(false)
      expect(result.shouldProcess === false && result.skipReason).toBe('draft_pr')
    })

    it('processes draft PRs when skipDraftPRs is false', () => {
      // #given a draft pull_request.opened event with skipDraftPRs false
      const payload = {
        action: 'opened',
        pull_request: {
          head: {sha: 'event-head-sha'},
          number: 99,
          title: 'feat: WIP feature',
          body: 'Description',
          state: 'open',
          user: {login: 'contributor'},
          draft: true,
          locked: false,
          author_association: 'COLLABORATOR',
        },
        repository: {
          owner: {login: 'owner'},
          name: 'repo',
        },
        sender: {login: 'contributor'},
      }
      const ghContext = createMockGitHubContext('pull_request', payload)
      const config = {botLogin: 'fro-bot', skipDraftPRs: false}

      // #when routing the event
      const result = routeEvent(ghContext, logger, config)

      // #then it should process
      expect(result.shouldProcess).toBe(true)
      expect(result.context.target?.isDraft).toBe(true)
    })

    it('skips pull_request.closed event (unsupported action)', () => {
      // #given a pull_request.closed event
      const payload = {
        action: 'closed',
        pull_request: {
          head: {sha: 'event-head-sha'},
          number: 99,
          title: 'feat: add new feature',
          body: 'Description',
          state: 'closed',
          user: {login: 'contributor'},
          draft: false,
          locked: false,
        },
        repository: {
          owner: {login: 'owner'},
          name: 'repo',
        },
        sender: {login: 'contributor'},
      }
      const ghContext = createMockGitHubContext('pull_request', payload)
      const config = {botLogin: 'fro-bot'}

      // #when routing the event
      const result = routeEvent(ghContext, logger, config)

      // #then it should skip with action_not_supported reason
      expect(result.shouldProcess).toBe(false)
      expect(result.shouldProcess === false && result.skipReason).toBe('action_not_supported')
    })

    it('skips pull_request from bot sender (type: Bot)', () => {
      // #given a pull_request.opened event from a bot (e.g., Renovate)
      const payload = {
        action: 'opened',
        pull_request: {
          head: {sha: 'event-head-sha'},
          number: 99,
          title: 'chore(deps): update dependencies',
          body: 'Automated dependency update',
          state: 'open',
          user: {login: 'renovate[bot]'},
          draft: false,
          locked: false,
          author_association: 'NONE',
        },
        repository: {
          owner: {login: 'owner'},
          name: 'repo',
        },
        sender: {login: 'renovate[bot]', type: 'Bot'},
      }
      const ghContext = createMockGitHubContext('pull_request', payload)
      const config = {botLogin: 'fro-bot'}

      // #when routing the event
      const result = routeEvent(ghContext, logger, config)

      // #then it should skip with self_comment reason (bot actors are rejected)
      expect(result.shouldProcess).toBe(false)
      expect(result.shouldProcess === false && result.skipReason).toBe('self_comment')
    })

    it('skips pull_request from bot sender (login ends with [bot])', () => {
      // #given a pull_request.opened event from a bot identified by login suffix
      const payload = {
        action: 'opened',
        pull_request: {
          head: {sha: 'event-head-sha'},
          number: 99,
          title: 'chore(deps): update dependencies',
          body: 'Automated dependency update',
          state: 'open',
          user: {login: 'dependabot[bot]'},
          draft: false,
          locked: false,
          author_association: 'NONE',
        },
        repository: {
          owner: {login: 'owner'},
          name: 'repo',
        },
        sender: {login: 'dependabot[bot]'},
      }
      const ghContext = createMockGitHubContext('pull_request', payload)
      const config = {botLogin: 'fro-bot'}

      // #when routing the event
      const result = routeEvent(ghContext, logger, config)

      // #then it should skip with self_comment reason (bot actors are rejected)
      expect(result.shouldProcess).toBe(false)
      expect(result.shouldProcess === false && result.skipReason).toBe('self_comment')
    })

    it('skips pull_request from unauthorized author association', () => {
      // #given a pull_request.opened event from an unauthorized user
      const payload = {
        action: 'opened',
        pull_request: {
          head: {sha: 'event-head-sha'},
          number: 99,
          title: 'feat: add new feature',
          body: 'Description',
          state: 'open',
          user: {login: 'random-user'},
          draft: false,
          locked: false,
          author_association: 'NONE',
        },
        repository: {
          owner: {login: 'owner'},
          name: 'repo',
        },
        sender: {login: 'random-user'},
      }
      const ghContext = createMockGitHubContext('pull_request', payload)
      const config = {botLogin: 'fro-bot'}

      // #when routing the event
      const result = routeEvent(ghContext, logger, config)

      // #then it should skip with unauthorized_author reason
      expect(result.shouldProcess).toBe(false)
      expect(result.shouldProcess === false && result.skipReason).toBe('unauthorized_author')
    })
  })

  describe('senderAssociation override', () => {
    it('overrides author association for review_requested', () => {
      // #given a review_requested event where the PR author has CONTRIBUTOR association
      // but the sender (requester) has been resolved as COLLABORATOR via API
      const payload = {
        action: 'review_requested',
        pull_request: {
          head: {sha: 'event-head-sha'},
          number: 99,
          title: 'feat: bot-authored PR',
          body: 'Automated changes',
          state: 'open',
          user: {login: 'Copilot'},
          draft: false,
          locked: false,
          author_association: 'CONTRIBUTOR',
          requested_reviewers: [{login: 'fro-bot[bot]', type: 'Bot'}],
        },
        requested_reviewer: {login: 'fro-bot[bot]', type: 'Bot'},
        repository: {owner: {login: 'owner'}, name: 'repo'},
        sender: {login: 'marcusrbrown'},
      }
      const ghContext = createMockGitHubContext('pull_request', payload)
      const config = {botLogin: 'fro-bot', senderAssociation: 'OWNER'}

      // #when routing the event
      const result = routeEvent(ghContext, logger, config)

      // #then the author association should be overridden to OWNER
      expect(result.shouldProcess).toBe(true)
      expect(result.context.author?.association).toBe('OWNER')
    })

    it('overrides author association for ready_for_review', () => {
      // #given a ready_for_review event on a bot-authored PR
      // where the sender (who marked it ready) is the repo owner
      const payload = {
        action: 'ready_for_review',
        pull_request: {
          head: {sha: 'event-head-sha'},
          number: 22,
          title: 'fix: SPA routing on GitHub Pages',
          body: 'Automated fix',
          state: 'open',
          user: {login: 'Copilot'},
          draft: false,
          locked: false,
          author_association: 'CONTRIBUTOR',
          requested_reviewers: [{login: 'fro-bot', type: 'User'}],
        },
        repository: {owner: {login: 'marcusrbrown'}, name: 'mrbro.dev'},
        sender: {login: 'marcusrbrown'},
      }
      const ghContext = createMockGitHubContext('pull_request', payload)
      const config = {botLogin: 'fro-bot', senderAssociation: 'OWNER'}

      // #when routing the event
      const result = routeEvent(ghContext, logger, config)

      // #then the author association should be overridden to OWNER
      expect(result.shouldProcess).toBe(true)
      expect(result.context.author?.association).toBe('OWNER')
    })

    it('does not override when senderAssociation is null', () => {
      // #given a review_requested event without resolved sender association
      // and the PR author has an unauthorized association (CONTRIBUTOR)
      const payload = {
        action: 'review_requested',
        pull_request: {
          head: {sha: 'event-head-sha'},
          number: 99,
          title: 'feat: bot-authored PR',
          body: 'Automated changes',
          state: 'open',
          user: {login: 'Copilot'},
          draft: false,
          locked: false,
          author_association: 'CONTRIBUTOR',
          requested_reviewers: [{login: 'fro-bot[bot]', type: 'Bot'}],
        },
        requested_reviewer: {login: 'fro-bot[bot]', type: 'Bot'},
        repository: {owner: {login: 'owner'}, name: 'repo'},
        sender: {login: 'marcusrbrown'},
      }
      const ghContext = createMockGitHubContext('pull_request', payload)
      const config = {botLogin: 'fro-bot', senderAssociation: null}

      // #when routing the event
      const result = routeEvent(ghContext, logger, config)

      // #then association remains the PR author's (CONTRIBUTOR) — unauthorized, so blocked
      expect(result.shouldProcess).toBe(false)
      expect(result.shouldProcess === false && result.skipReason).toBe('unauthorized_author')
    })

    it('does not override for non-sender-triggered actions', () => {
      // #given an opened PR with senderAssociation provided (should be ignored)
      const payload = {
        action: 'opened',
        pull_request: {
          head: {sha: 'event-head-sha'},
          number: 99,
          title: 'feat: new feature',
          body: 'Description',
          state: 'open',
          user: {login: 'contributor'},
          draft: false,
          locked: false,
          author_association: 'CONTRIBUTOR',
        },
        repository: {owner: {login: 'owner'}, name: 'repo'},
        sender: {login: 'contributor'},
      }
      const ghContext = createMockGitHubContext('pull_request', payload)
      const config = {botLogin: 'fro-bot', senderAssociation: 'COLLABORATOR'}

      // #when routing the event
      const result = routeEvent(ghContext, logger, config)

      // #then senderAssociation should NOT override (opened action)
      // and the CONTRIBUTOR association should cause unauthorized_author skip
      expect(result.shouldProcess).toBe(false)
      expect(result.shouldProcess === false && result.skipReason).toBe('unauthorized_author')
      expect(result.context.author?.association).toBe('CONTRIBUTOR')
    })
  })

  describe('pull_request_review_comment event', () => {
    it('routes pull_request_review_comment.created event', () => {
      // #given a pull_request_review_comment.created event
      const payload = {
        action: 'created',
        pull_request: {
          head: {sha: 'event-head-sha'},
          number: 99,
          title: 'feat: add new feature',
          locked: false,
        },
        comment: {
          id: 123,
          body: '@fro-bot please explain this code',
          user: {login: 'reviewer'},
          author_association: 'MEMBER',
          path: 'src/lib/feature.ts',
          line: 42,
          diff_hunk: '@@ -10,6 +10,8 @@ function example() {\n+  const newCode = true\n }',
          commit_id: 'abc123',
        },
        repository: {
          owner: {login: 'owner'},
          name: 'repo',
        },
        sender: {login: 'reviewer'},
      }
      const ghContext = createMockGitHubContext('pull_request_review_comment', payload)
      const config = {botLogin: 'fro-bot'}

      // #when routing the event
      const result = routeEvent(ghContext, logger, config)

      // #then it should process with correct context
      expect(result.shouldProcess).toBe(true)
      expect(result.context.eventType).toBe('pull_request_review_comment')
      expect(result.context.target?.kind).toBe('pr')
      expect(result.context.target?.path).toBe('src/lib/feature.ts')
      expect(result.context.target?.line).toBe(42)
      expect(result.context.target?.diffHunk).toContain('const newCode')
      expect(result.context.target?.commitId).toBe('abc123')
      expect(result.context.hasMention).toBe(true)
    })

    it('skips pull_request_review_comment.edited event', () => {
      // #given a pull_request_review_comment.edited event
      const payload = {
        action: 'edited',
        pull_request: {
          head: {sha: 'event-head-sha'},
          number: 99,
          title: 'feat: add new feature',
          locked: false,
        },
        comment: {
          id: 123,
          body: '@fro-bot please explain this code',
          user: {login: 'reviewer'},
          author_association: 'MEMBER',
          path: 'src/lib/feature.ts',
          line: 42,
          diff_hunk: '',
          commit_id: 'abc123',
        },
        repository: {
          owner: {login: 'owner'},
          name: 'repo',
        },
        sender: {login: 'reviewer'},
      }
      const ghContext = createMockGitHubContext('pull_request_review_comment', payload)
      const config = {botLogin: 'fro-bot'}

      // #when routing the event
      const result = routeEvent(ghContext, logger, config)

      // #then it should skip with action_not_created reason
      expect(result.shouldProcess).toBe(false)
      expect(result.shouldProcess === false && result.skipReason).toBe('action_not_created')
    })

    it('handles pull_request_review_comment with null line number', () => {
      // #given a review comment without a line number (file-level comment)
      const payload = {
        action: 'created',
        pull_request: {
          head: {sha: 'event-head-sha'},
          number: 99,
          title: 'feat: add new feature',
          locked: false,
        },
        comment: {
          id: 123,
          body: '@fro-bot please review this file',
          user: {login: 'reviewer'},
          author_association: 'MEMBER',
          path: 'src/lib/feature.ts',
          line: null,
          diff_hunk: '@@ -10,6 +10,8 @@ function example() {',
          commit_id: 'abc123',
        },
        repository: {
          owner: {login: 'owner'},
          name: 'repo',
        },
        sender: {login: 'reviewer'},
      }
      const ghContext = createMockGitHubContext('pull_request_review_comment', payload)
      const config = {botLogin: 'fro-bot'}

      // #when routing the event
      const result = routeEvent(ghContext, logger, config)

      // #then it should process and line should be undefined
      expect(result.shouldProcess).toBe(true)
      expect(result.context.target?.line).toBeUndefined()
      expect(result.context.target?.path).toBe('src/lib/feature.ts')
    })
  })

  describe('schedule event', () => {
    it('routes schedule event with prompt input', () => {
      // #given a schedule event with promptInput configured
      const payload = {schedule: '0 0 * * *'}
      const ghContext = createMockGitHubContext('schedule', payload)
      const config = {botLogin: 'fro-bot', promptInput: 'Run daily maintenance tasks'}

      // #when routing the event
      const result = routeEvent(ghContext, logger, config)

      // #then it should process
      expect(result.shouldProcess).toBe(true)
      expect(result.context.eventType).toBe('schedule')
      expect(result.context.target?.kind).toBe('manual')
      expect(result.context.commentBody).toBe('Run daily maintenance tasks')
    })

    it('fails schedule event without prompt input', () => {
      // #given a schedule event without promptInput
      const payload = {schedule: '0 0 * * *'}
      const ghContext = createMockGitHubContext('schedule', payload)
      const config = {botLogin: 'fro-bot', promptInput: null}

      // #when routing the event
      const result = routeEvent(ghContext, logger, config)

      // #then it should skip with prompt_required reason
      expect(result.shouldProcess).toBe(false)
      expect(result.shouldProcess === false && result.skipReason).toBe('prompt_required')
    })

    it('fails schedule event with empty prompt input', () => {
      // #given a schedule event with empty promptInput
      const payload = {schedule: '0 0 * * *'}
      const ghContext = createMockGitHubContext('schedule', payload)
      const config = {botLogin: 'fro-bot', promptInput: '   '}

      // #when routing the event
      const result = routeEvent(ghContext, logger, config)

      // #then it should skip with prompt_required reason
      expect(result.shouldProcess).toBe(false)
      expect(result.shouldProcess === false && result.skipReason).toBe('prompt_required')
    })
  })
})

describe('ALL_AUTHOR_ASSOCIATIONS', () => {
  it('contains all 8 GitHub author association values', () => {
    expect(ALL_AUTHOR_ASSOCIATIONS).toHaveLength(8)
  })

  it('includes all allowed associations', () => {
    for (const allowed of ALLOWED_ASSOCIATIONS) {
      expect(ALL_AUTHOR_ASSOCIATIONS).toContain(allowed)
    }
  })

  it('includes unauthorized associations for completeness', () => {
    expect(ALL_AUTHOR_ASSOCIATIONS).toContain('CONTRIBUTOR')
    expect(ALL_AUTHOR_ASSOCIATIONS).toContain('FIRST_TIME_CONTRIBUTOR')
    expect(ALL_AUTHOR_ASSOCIATIONS).toContain('FIRST_TIMER')
    expect(ALL_AUTHOR_ASSOCIATIONS).toContain('MANNEQUIN')
    expect(ALL_AUTHOR_ASSOCIATIONS).toContain('NONE')
  })

  it('is sorted alphabetically', () => {
    const sorted = [...ALL_AUTHOR_ASSOCIATIONS].sort()
    expect(ALL_AUTHOR_ASSOCIATIONS).toEqual(sorted)
  })
})

describe('ALLOWED_ASSOCIATIONS', () => {
  it('contains exactly OWNER, MEMBER, COLLABORATOR', () => {
    expect(ALLOWED_ASSOCIATIONS).toHaveLength(3)
    expect(ALLOWED_ASSOCIATIONS).toContain('OWNER')
    expect(ALLOWED_ASSOCIATIONS).toContain('MEMBER')
    expect(ALLOWED_ASSOCIATIONS).toContain('COLLABORATOR')
  })

  it('does not include untrusted associations', () => {
    expect(ALLOWED_ASSOCIATIONS).not.toContain('CONTRIBUTOR')
    expect(ALLOWED_ASSOCIATIONS).not.toContain('NONE')
    expect(ALLOWED_ASSOCIATIONS).not.toContain('FIRST_TIMER')
  })
})

describe('routeEvent review-skip-label integration', () => {
  let logger: Logger

  beforeEach(() => {
    logger = createMockLogger()
  })

  it('skips a labeled pull_request event end-to-end via routeEvent', () => {
    // #given a pull_request payload carrying the opt-out label
    const payload = createPullRequestOpenedEvent({authorAssociation: 'MEMBER'})
    payload.pull_request.labels = [{name: 'skip-agent-review'}] as never
    const ghContext = createMockGitHubContext('pull_request', payload)

    // #when routing with the label configured
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot', reviewSkipLabel: 'skip-agent-review'})

    // #then it should skip before any acknowledgement/processing
    expect(result.shouldProcess).toBe(false)
    expect(result.shouldProcess === false && result.skipReason).toBe('review_skip_label')
  })

  it('leaves issue-triage events unaffected by a same-named label', () => {
    // #given an issues event whose issue carries a same-named label
    const payload = createIssuesOpenedEvent({authorAssociation: 'MEMBER'})
    payload.issue.labels = [{name: 'skip-agent-review'}] as never
    const ghContext = createMockGitHubContext('issues', payload)

    // #when routing with the label configured
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot', reviewSkipLabel: 'skip-agent-review'})

    // #then issue-triage routing is unaffected — it processes normally
    expect(result.shouldProcess).toBe(true)
  })
})

describe('routeEvent skips comments that carry the Action post marker', () => {
  let logger: Logger

  beforeEach(() => {
    logger = createMockLogger()
  })

  const MARKER = '<!-- fro-bot-agent -->'

  const commentEvents = [
    [
      'issue_comment',
      (authorLogin: string, commentBody: string) =>
        createIssueCommentCreatedEvent({authorLogin, authorAssociation: 'OWNER', commentBody}),
    ],
    [
      'discussion_comment',
      (authorLogin: string, commentBody: string) =>
        createDiscussionCommentCreatedEvent({authorLogin, authorAssociation: 'OWNER', commentBody}),
    ],
    [
      'pull_request_review_comment',
      (authorLogin: string, commentBody: string) =>
        createPullRequestReviewCommentCreatedEvent({authorLogin, authorAssociation: 'OWNER', commentBody}),
    ],
  ] as const

  const marked = `@fro-bot see the summary\n${MARKER}`
  const unmarked = '@fro-bot see the summary'

  it.each(commentEvents)('skips a marked %s from an OWNER with a mention', (eventName, make) => {
    // #given a marked comment that mentions the bot, from an OWNER who is not a [bot] account
    const ghContext = createMockGitHubContext(eventName, make('some-pat-user', marked))

    // #when routing the event
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot'})

    // #then it skips for the Action's own post, not for authorization or mention
    expect(result.context.author?.isBot).toBe(false)
    expect(result.shouldProcess).toBe(false)
    expect(result.shouldProcess === false && result.skipReason).toBe('own_posted_comment')
  })

  it.each(commentEvents)('skips a marked %s whatever the stored login is', (eventName, make) => {
    // #given a marked comment and each stored-login state: unknown, empty and the lookup's fallback value
    const ghContext = createMockGitHubContext(eventName, make('some-pat-user', marked))

    for (const botLogin of [null, '', 'fro-bot[bot]']) {
      // #when routing the event
      const result = routeEvent(ghContext, logger, {botLogin, requireMention: false})

      // #then it skips for the Action's own post
      expect(result.shouldProcess === false && result.skipReason).toBe('own_posted_comment')
    }
  })

  it.each(commentEvents)('routes an unmarked %s from the Action login normally', (eventName, make) => {
    // #given a person using the Action's token who mentions the bot, with no marker in the body
    const ghContext = createMockGitHubContext(eventName, make('fro-bot', unmarked))

    // #when routing the event
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot'})

    // #then the mention is processed
    expect(result.shouldProcess).toBe(true)
  })
})
