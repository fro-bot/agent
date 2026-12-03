import type {Octokit} from '../../services/github/types.js'
import type {Logger} from '../../shared/logger.js'
import type {ReactionContext} from './types.js'

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {createMockOctokit} from '../../services/github/test-helpers.js'
import {createMockLogger} from '../../shared/test-helpers.js'
import {
  acknowledgeReceipt,
  addEyesReaction,
  addWorkingLabel,
  applyTerminalReaction,
  completeAcknowledgment,
  removeWorkingLabel,
  updateReactionOnFailure,
  updateReactionOnIncomplete,
  updateReactionOnSuccess,
} from './reactions.js'

function createMockReactionContext(overrides: Partial<ReactionContext> = {}): ReactionContext {
  return {
    repo: 'owner/repo',
    commentId: 12345,
    issueNumber: 42,
    issueType: 'issue',
    eventType: 'issue_comment',
    botLogin: 'fro-bot[bot]',
    ...overrides,
  }
}

describe('addEyesReaction', () => {
  let mockLogger: Logger
  let mockOctokit: Octokit

  beforeEach(() => {
    mockLogger = createMockLogger()
    mockOctokit = createMockOctokit()
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('adds eyes reaction to comment via Octokit API', async () => {
    // #given
    const ctx = createMockReactionContext({commentId: 99999})

    // #when
    const result = await addEyesReaction(mockOctokit, ctx, mockLogger)

    // #then
    expect(result).toBe(true)
    expect(mockOctokit.rest.reactions.createForIssueComment).toHaveBeenCalledWith({
      owner: 'owner',
      repo: 'repo',
      comment_id: 99999,
      content: 'eyes',
    })
  })

  it('returns false when commentId is null', async () => {
    // #given
    const ctx = createMockReactionContext({commentId: null})

    // #when
    const result = await addEyesReaction(mockOctokit, ctx, mockLogger)

    // #then
    expect(result).toBe(false)
    expect(mockOctokit.rest.reactions.createForIssueComment).not.toHaveBeenCalled()
    expect(mockLogger.debug).toHaveBeenCalledWith('No comment ID, skipping eyes reaction')
  })

  it('returns false on API failure', async () => {
    // #given
    vi.mocked(mockOctokit.rest.reactions.createForIssueComment).mockRejectedValue(new Error('API error'))
    const ctx = createMockReactionContext()

    // #when
    const result = await addEyesReaction(mockOctokit, ctx, mockLogger)

    // #then
    expect(result).toBe(false)
  })
})

describe('addWorkingLabel', () => {
  let mockLogger: Logger
  let mockOctokit: Octokit

  beforeEach(() => {
    mockLogger = createMockLogger()
    mockOctokit = createMockOctokit()
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('creates label and adds it to issue', async () => {
    // #given
    const ctx = createMockReactionContext({issueNumber: 123, issueType: 'issue'})

    // #when
    const result = await addWorkingLabel(mockOctokit, ctx, mockLogger)

    // #then
    expect(result).toBe(true)
    expect(mockOctokit.rest.issues.createLabel).toHaveBeenCalledWith({
      owner: 'owner',
      repo: 'repo',
      name: 'agent: working',
      color: 'fcf2e1',
      description: 'Agent is currently working on this',
    })
    expect(mockOctokit.rest.issues.addLabels).toHaveBeenCalledWith({
      owner: 'owner',
      repo: 'repo',
      issue_number: 123,
      labels: ['agent: working'],
    })
  })

  it('returns false when issueNumber is null', async () => {
    // #given
    const ctx = createMockReactionContext({issueNumber: null})

    // #when
    const result = await addWorkingLabel(mockOctokit, ctx, mockLogger)

    // #then
    expect(result).toBe(false)
    expect(mockOctokit.rest.issues.createLabel).not.toHaveBeenCalled()
  })

  it('returns false on failure', async () => {
    // #given
    vi.mocked(mockOctokit.rest.issues.createLabel).mockRejectedValue(new Error('Permission denied'))
    const ctx = createMockReactionContext()

    // #when
    const result = await addWorkingLabel(mockOctokit, ctx, mockLogger)

    // #then
    expect(result).toBe(false)
  })
})

describe('acknowledgeReceipt', () => {
  let mockLogger: Logger
  let mockOctokit: Octokit

  beforeEach(() => {
    mockLogger = createMockLogger()
    mockOctokit = createMockOctokit()
    vi.clearAllMocks()
  })

  it('runs both reaction and label operations in parallel', async () => {
    // #given
    const ctx = createMockReactionContext()

    // #when
    await acknowledgeReceipt(mockOctokit, ctx, mockLogger)

    // #then
    expect(mockOctokit.rest.reactions.createForIssueComment).toHaveBeenCalled()
    expect(mockOctokit.rest.issues.createLabel).toHaveBeenCalled()
    expect(mockOctokit.rest.issues.addLabels).toHaveBeenCalled()
  })
})

describe('removeWorkingLabel', () => {
  let mockLogger: Logger
  let mockOctokit: Octokit

  beforeEach(() => {
    mockLogger = createMockLogger()
    mockOctokit = createMockOctokit()
    vi.clearAllMocks()
  })

  it('removes working label from issue', async () => {
    // #given
    const ctx = createMockReactionContext({issueNumber: 42, issueType: 'issue'})

    // #when
    await removeWorkingLabel(mockOctokit, ctx, mockLogger)

    // #then
    expect(mockOctokit.rest.issues.removeLabel).toHaveBeenCalledWith({
      owner: 'owner',
      repo: 'repo',
      issue_number: 42,
      name: 'agent: working',
    })
  })

  it('skips when issueNumber is null', async () => {
    // #given
    const ctx = createMockReactionContext({issueNumber: null})

    // #when
    await removeWorkingLabel(mockOctokit, ctx, mockLogger)

    // #then
    expect(mockOctokit.rest.issues.removeLabel).not.toHaveBeenCalled()
    expect(mockLogger.debug).toHaveBeenCalledWith('No issue number, skipping label removal')
  })
})

describe('updateReactionOnSuccess', () => {
  let mockLogger: Logger
  let mockOctokit: Octokit

  beforeEach(() => {
    mockLogger = createMockLogger()
    mockOctokit = createMockOctokit()
    vi.clearAllMocks()
  })

  it('removes eyes reaction and adds hooray reaction', async () => {
    // #given
    vi.mocked(mockOctokit.rest.reactions.listForIssueComment).mockResolvedValue({
      data: [{id: 777, content: 'eyes', user: {login: 'fro-bot[bot]'}}],
    } as never)
    const ctx = createMockReactionContext({commentId: 123, botLogin: 'fro-bot[bot]'})

    // #when
    await updateReactionOnSuccess(mockOctokit, ctx, mockLogger)

    // #then
    expect(mockOctokit.rest.reactions.listForIssueComment).toHaveBeenCalled()
    expect(mockOctokit.rest.reactions.deleteForIssueComment).toHaveBeenCalledWith({
      owner: 'owner',
      repo: 'repo',
      comment_id: 123,
      reaction_id: 777,
    })
    expect(mockOctokit.rest.reactions.createForIssueComment).toHaveBeenCalledWith({
      owner: 'owner',
      repo: 'repo',
      comment_id: 123,
      content: 'hooray',
    })
  })

  it('skips when commentId or botLogin is null', async () => {
    // #given
    const ctx = createMockReactionContext({commentId: null, botLogin: 'bot'})

    // #when
    await updateReactionOnSuccess(mockOctokit, ctx, mockLogger)

    // #then
    expect(mockOctokit.rest.reactions.listForIssueComment).not.toHaveBeenCalled()
    expect(mockLogger.debug).toHaveBeenCalled()
  })
})

describe('updateReactionOnFailure', () => {
  let mockLogger: Logger
  let mockOctokit: Octokit

  beforeEach(() => {
    mockLogger = createMockLogger()
    mockOctokit = createMockOctokit()
    vi.clearAllMocks()
  })

  it('removes eyes reaction and adds confused reaction', async () => {
    // #given
    vi.mocked(mockOctokit.rest.reactions.listForIssueComment).mockResolvedValue({
      data: [{id: 888, content: 'eyes', user: {login: 'fro-bot[bot]'}}],
    } as never)
    const ctx = createMockReactionContext({commentId: 456, botLogin: 'fro-bot[bot]'})

    // #when
    await updateReactionOnFailure(mockOctokit, ctx, mockLogger)

    // #then
    expect(mockOctokit.rest.reactions.createForIssueComment).toHaveBeenCalledWith({
      owner: 'owner',
      repo: 'repo',
      comment_id: 456,
      content: 'confused',
    })
  })
})

describe('updateReactionOnIncomplete', () => {
  let mockLogger: Logger
  let mockOctokit: Octokit

  beforeEach(() => {
    mockLogger = createMockLogger()
    mockOctokit = createMockOctokit()
    vi.clearAllMocks()
  })

  it('removes eyes reaction and adds no terminal reaction', async () => {
    // #given an eyes reaction from acknowledgment
    vi.mocked(mockOctokit.rest.reactions.listForIssueComment).mockResolvedValue({
      data: [{id: 999, content: 'eyes', user: {login: 'fro-bot[bot]'}}],
    } as never)
    const ctx = createMockReactionContext({commentId: 789, botLogin: 'fro-bot[bot]'})

    // #when
    await updateReactionOnIncomplete(mockOctokit, ctx, mockLogger)

    // #then eyes is removed, but neither hooray nor confused is added -- this invocation
    // cannot certify completion, so neither an endorsement nor a failure report is honest
    expect(mockOctokit.rest.reactions.deleteForIssueComment).toHaveBeenCalledWith({
      owner: 'owner',
      repo: 'repo',
      comment_id: 789,
      reaction_id: 999,
    })
    expect(mockOctokit.rest.reactions.createForIssueComment).not.toHaveBeenCalled()
  })

  it('skips when commentId or botLogin is null', async () => {
    // #given
    const ctx = createMockReactionContext({commentId: null, botLogin: 'bot'})

    // #when
    await updateReactionOnIncomplete(mockOctokit, ctx, mockLogger)

    // #then
    expect(mockOctokit.rest.reactions.listForIssueComment).not.toHaveBeenCalled()
    expect(mockLogger.debug).toHaveBeenCalled()
  })
})

describe('applyTerminalReaction', () => {
  let mockLogger: Logger
  let mockOctokit: Octokit

  beforeEach(() => {
    mockLogger = createMockLogger()
    mockOctokit = createMockOctokit()
    vi.clearAllMocks()
    vi.mocked(mockOctokit.rest.reactions.listForIssueComment).mockResolvedValue({data: []} as never)
  })

  it.each([
    ['succeeded', 'hooray'],
    ['failed', 'confused'],
  ] as const)('projects %s onto the %s reaction', async (outcome, content) => {
    // #given
    const ctx = createMockReactionContext()

    // #when
    await applyTerminalReaction(mockOctokit, ctx, outcome, mockLogger)

    // #then
    expect(mockOctokit.rest.reactions.createForIssueComment).toHaveBeenCalledWith(expect.objectContaining({content}))
  })

  it("projects incomplete onto no terminal reaction (only the transient 'eyes' is removed)", async () => {
    // #given
    const ctx = createMockReactionContext()

    // #when
    await applyTerminalReaction(mockOctokit, ctx, 'incomplete', mockLogger)

    // #then
    expect(mockOctokit.rest.reactions.createForIssueComment).not.toHaveBeenCalled()
  })
})

describe('completeAcknowledgment', () => {
  let mockLogger: Logger
  let mockOctokit: Octokit

  beforeEach(() => {
    mockLogger = createMockLogger()
    mockOctokit = createMockOctokit()
    vi.clearAllMocks()
  })

  it('updates reaction to success and removes label on success', async () => {
    // #given
    vi.mocked(mockOctokit.rest.reactions.listForIssueComment).mockResolvedValue({data: []} as never)
    const ctx = createMockReactionContext()

    // #when
    await completeAcknowledgment(mockOctokit, ctx, true, mockLogger)

    // #then
    expect(mockOctokit.rest.reactions.createForIssueComment).toHaveBeenCalled()
    expect(mockOctokit.rest.issues.removeLabel).toHaveBeenCalled()
  })

  it('updates reaction to failure and removes label on failure', async () => {
    // #given
    vi.mocked(mockOctokit.rest.reactions.listForIssueComment).mockResolvedValue({data: []} as never)
    const ctx = createMockReactionContext()

    // #when
    await completeAcknowledgment(mockOctokit, ctx, false, mockLogger)

    // #then
    expect(mockOctokit.rest.reactions.createForIssueComment).toHaveBeenCalled()
    expect(mockOctokit.rest.issues.removeLabel).toHaveBeenCalled()
  })
})

describe('acknowledgement routing by event type', () => {
  let mockLogger: Logger
  let mockOctokit: Octokit

  beforeEach(() => {
    mockLogger = createMockLogger()
    mockOctokit = createMockOctokit()
    vi.clearAllMocks()
  })

  function expectNoIssueEndpointCalls(): void {
    expect(mockOctokit.rest.reactions.createForIssueComment).not.toHaveBeenCalled()
    expect(mockOctokit.rest.reactions.listForIssueComment).not.toHaveBeenCalled()
    expect(mockOctokit.rest.reactions.deleteForIssueComment).not.toHaveBeenCalled()
    expect(mockOctokit.rest.issues.createLabel).not.toHaveBeenCalled()
    expect(mockOctokit.rest.issues.addLabels).not.toHaveBeenCalled()
    expect(mockOctokit.rest.issues.removeLabel).not.toHaveBeenCalled()
  }

  describe('pull_request_review_comment', () => {
    const reviewCtx = {eventType: 'pull_request_review_comment', issueType: 'pr', issueNumber: 7} as const

    it('adds the eyes reaction through the pull request review comment endpoint', async () => {
      // #given
      const ctx = createMockReactionContext({...reviewCtx, commentId: 555})

      // #when
      const result = await addEyesReaction(mockOctokit, ctx, mockLogger)

      // #then
      expect(result).toBe(true)
      expect(mockOctokit.rest.reactions.createForPullRequestReviewComment).toHaveBeenCalledWith({
        owner: 'owner',
        repo: 'repo',
        comment_id: 555,
        content: 'eyes',
      })
      expect(mockOctokit.rest.reactions.createForIssueComment).not.toHaveBeenCalled()
    })

    it('removes the eyes reaction and adds the terminal reaction through the pull request endpoints', async () => {
      // #given
      vi.mocked(mockOctokit.rest.reactions.listForPullRequestReviewComment).mockResolvedValue({
        data: [{id: 321, content: 'eyes', user: {login: 'fro-bot[bot]'}}],
      } as never)
      const ctx = createMockReactionContext({...reviewCtx, commentId: 555})

      // #when
      await updateReactionOnSuccess(mockOctokit, ctx, mockLogger)

      // #then
      expect(mockOctokit.rest.reactions.listForPullRequestReviewComment).toHaveBeenCalledWith(
        expect.objectContaining({owner: 'owner', repo: 'repo', comment_id: 555}),
      )
      expect(mockOctokit.rest.reactions.deleteForPullRequestComment).toHaveBeenCalledWith({
        owner: 'owner',
        repo: 'repo',
        comment_id: 555,
        reaction_id: 321,
      })
      expect(mockOctokit.rest.reactions.createForPullRequestReviewComment).toHaveBeenCalledWith({
        owner: 'owner',
        repo: 'repo',
        comment_id: 555,
        content: 'hooray',
      })
      expect(mockOctokit.rest.reactions.listForIssueComment).not.toHaveBeenCalled()
      expect(mockOctokit.rest.reactions.deleteForIssueComment).not.toHaveBeenCalled()
      expect(mockOctokit.rest.reactions.createForIssueComment).not.toHaveBeenCalled()
    })

    it('labels the pull request through the issue label endpoints with the pull request number', async () => {
      // #given
      const ctx = createMockReactionContext({...reviewCtx})

      // #when
      await addWorkingLabel(mockOctokit, ctx, mockLogger)

      // #then
      expect(mockOctokit.rest.issues.addLabels).toHaveBeenCalledWith(expect.objectContaining({issue_number: 7}))
    })
  })

  describe('discussion_comment', () => {
    const discussionCtx = {eventType: 'discussion_comment', issueType: null, issueNumber: 12, commentId: 12} as const

    it('makes no reaction or label calls on acknowledgement', async () => {
      // #given
      const ctx = createMockReactionContext({...discussionCtx})

      // #when
      await acknowledgeReceipt(mockOctokit, ctx, mockLogger)

      // #then
      expectNoIssueEndpointCalls()
      expect(mockOctokit.rest.reactions.createForPullRequestReviewComment).not.toHaveBeenCalled()
      expect(mockLogger.debug).toHaveBeenCalledWith(expect.stringContaining('GraphQL'), expect.anything())
    })

    it('makes no reaction or label calls on completion and does not report success', async () => {
      // #given
      const ctx = createMockReactionContext({...discussionCtx})

      // #when
      await completeAcknowledgment(mockOctokit, ctx, true, mockLogger)
      await applyTerminalReaction(mockOctokit, ctx, 'failed', mockLogger)
      await applyTerminalReaction(mockOctokit, ctx, 'incomplete', mockLogger)

      // #then
      expectNoIssueEndpointCalls()
      expect(mockOctokit.rest.reactions.createForPullRequestReviewComment).not.toHaveBeenCalled()
      expect(mockOctokit.rest.reactions.deleteForPullRequestComment).not.toHaveBeenCalled()
      expect(mockLogger.info).not.toHaveBeenCalled()
    })
  })

  describe('issue_comment', () => {
    it('keeps using the issue comment endpoints and the issue number', async () => {
      // #given
      const ctx = createMockReactionContext({commentId: 99, issueNumber: 42})

      // #when
      await acknowledgeReceipt(mockOctokit, ctx, mockLogger)

      // #then
      expect(mockOctokit.rest.reactions.createForIssueComment).toHaveBeenCalledWith({
        owner: 'owner',
        repo: 'repo',
        comment_id: 99,
        content: 'eyes',
      })
      expect(mockOctokit.rest.issues.addLabels).toHaveBeenCalledWith(expect.objectContaining({issue_number: 42}))
      expect(mockOctokit.rest.reactions.createForPullRequestReviewComment).not.toHaveBeenCalled()
    })
  })

  describe('success logging', () => {
    it('does not log a success indicator when the terminal reaction failed to post', async () => {
      // #given
      vi.mocked(mockOctokit.rest.reactions.createForIssueComment).mockRejectedValue(new Error('boom'))
      const ctx = createMockReactionContext()

      // #when
      await updateReactionOnSuccess(mockOctokit, ctx, mockLogger)

      // #then
      expect(mockLogger.info).not.toHaveBeenCalledWith('Updated reaction to success indicator', expect.anything())
    })

    it('does not log label removal when the label was not present', async () => {
      // #given
      vi.mocked(mockOctokit.rest.issues.removeLabel).mockRejectedValue(Object.assign(new Error('nf'), {status: 404}))
      const ctx = createMockReactionContext()

      // #when
      await removeWorkingLabel(mockOctokit, ctx, mockLogger)

      // #then
      expect(mockLogger.info).not.toHaveBeenCalledWith('Removed working label', expect.anything())
    })
  })
})
