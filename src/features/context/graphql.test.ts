import type {Logger} from '../../shared/logger.js'
import {beforeEach, describe, expect, it} from 'vitest'
import {
  DISCUSSION_QUERY,
  executeDiscussionQuery,
  executeIssueQuery,
  executePullRequestQuery,
  ISSUE_QUERY,
  PULL_REQUEST_QUERY,
} from './graphql.js'
import {createFailingMockOctokit, createMockLogger, createMockOctokit} from './test-helpers.js'

describe('ISSUE_QUERY', () => {
  it('is a valid GraphQL query string', () => {
    // #then
    expect(ISSUE_QUERY).toContain('query')
    expect(ISSUE_QUERY).toContain('repository')
    expect(ISSUE_QUERY).toContain('issue')
    expect(ISSUE_QUERY).toContain('comments')
    expect(ISSUE_QUERY).toContain('id')
    expect(ISSUE_QUERY).toContain('isMinimized')
    expect(ISSUE_QUERY).toContain('labels')
    expect(ISSUE_QUERY).toContain('assignees')
  })

  it('requests the newest comments while preserving chronological order', () => {
    // #given
    // #when
    // #then
    expect(ISSUE_QUERY).toContain('comments(last: $maxComments)')
    expect(ISSUE_QUERY).not.toContain('comments(first: $maxComments)')
  })
})

describe('DISCUSSION_QUERY', () => {
  it('reads the discussion body, author and the newest comments with their total', () => {
    // #then
    expect(DISCUSSION_QUERY).toContain('discussion(number: $number)')
    expect(DISCUSSION_QUERY).toContain('body')
    expect(DISCUSSION_QUERY).toContain('author { login }')
    expect(DISCUSSION_QUERY).toContain('comments(last: $maxComments)')
    expect(DISCUSSION_QUERY).toContain('totalCount')
    expect(DISCUSSION_QUERY).not.toContain('comments(first:')
    expect(DISCUSSION_QUERY).not.toContain('pageInfo')
  })
})

describe('PULL_REQUEST_QUERY', () => {
  it('is a valid GraphQL query string', () => {
    // #then
    expect(PULL_REQUEST_QUERY).toContain('query')
    expect(PULL_REQUEST_QUERY).toContain('repository')
    expect(PULL_REQUEST_QUERY).toContain('pullRequest')
    expect(PULL_REQUEST_QUERY).toContain('headRefOid')
    expect(PULL_REQUEST_QUERY).toContain('commits')
    expect(PULL_REQUEST_QUERY).toContain('files')
    expect(PULL_REQUEST_QUERY).toContain('reviews')
    expect(PULL_REQUEST_QUERY).toContain('isMinimized')
    expect(PULL_REQUEST_QUERY).toContain('baseRepository')
    expect(PULL_REQUEST_QUERY).toContain('headRepository')
  })

  it('requests newest comments, commits, and reviews without changing file selection', () => {
    // #given
    // #when
    // #then
    expect(PULL_REQUEST_QUERY).toContain('comments(last: $maxComments)')
    expect(PULL_REQUEST_QUERY).toContain('commits(last: $maxCommits)')
    expect(PULL_REQUEST_QUERY).toContain('reviews(last: $maxReviews)')
    expect(PULL_REQUEST_QUERY).toMatch(/reviews\(last: \$maxReviews\)[\s\S]*?commit \{ oid \}[\s\S]*?authorAssociation/)
    expect(PULL_REQUEST_QUERY).not.toContain('comments(first: $maxComments)')
    expect(PULL_REQUEST_QUERY).not.toContain('commits(first: $maxCommits)')
    expect(PULL_REQUEST_QUERY).not.toContain('reviews(first: $maxReviews)')
    expect(PULL_REQUEST_QUERY).toContain('files(first: $maxFiles)')
    expect(PULL_REQUEST_QUERY).not.toContain('files(last: $maxFiles)')
  })
})

describe('executeIssueQuery', () => {
  let logger: Logger

  beforeEach(() => {
    logger = createMockLogger()
  })

  it('returns issue data on success', async () => {
    // #given
    const mockResponse = {
      repository: {
        issue: {
          number: 123,
          title: 'Test Issue',
          body: 'Issue body',
          state: 'OPEN',
          createdAt: '2024-01-01T00:00:00Z',
          author: {login: 'testuser'},
          labels: {nodes: [{name: 'bug', color: 'ff0000'}]},
          assignees: {nodes: [{login: 'dev'}]},
          comments: {
            totalCount: 1,
            nodes: [
              {
                id: 'comment-1',
                body: 'Comment',
                createdAt: '2024-01-01T01:00:00Z',
                author: {login: 'commenter'},
                authorAssociation: 'MEMBER',
                isMinimized: false,
              },
            ],
          },
        },
      },
    }
    const octokit = createMockOctokit(mockResponse)

    // #when
    const result = await executeIssueQuery(octokit, 'owner', 'repo', 123, 50, logger)

    // #then
    expect(result).not.toBeNull()
    expect(result?.repository.issue?.number).toBe(123)
    expect(result?.repository.issue?.title).toBe('Test Issue')
  })

  it('returns null on GraphQL error', async () => {
    // #given
    const octokit = createFailingMockOctokit(new Error('GraphQL failed'))

    // #when
    const result = await executeIssueQuery(octokit, 'owner', 'repo', 123, 50, logger)

    // #then
    expect(result).toBeNull()
    expect(logger.warning).toHaveBeenCalled()
  })

  it('returns null when issue not found', async () => {
    // #given
    const mockResponse = {
      repository: {
        issue: null,
      },
    }
    const octokit = createMockOctokit(mockResponse)

    // #when
    const result = await executeIssueQuery(octokit, 'owner', 'repo', 999, 50, logger)

    // #then
    expect(result).not.toBeNull()
    expect(result?.repository.issue).toBeNull()
  })
})

describe('executePullRequestQuery', () => {
  let logger: Logger

  beforeEach(() => {
    logger = createMockLogger()
  })

  it('returns pull request data on success', async () => {
    // #given
    const mockResponse = {
      repository: {
        pullRequest: {
          number: 456,
          title: 'Test PR',
          body: 'PR body',
          state: 'OPEN',
          createdAt: '2024-01-01T00:00:00Z',
          author: {login: 'prauthor'},
          baseRefName: 'main',
          headRefName: 'feature',
          baseRepository: {owner: {login: 'owner'}},
          headRepository: {owner: {login: 'owner'}},
          labels: {nodes: []},
          assignees: {nodes: []},
          comments: {totalCount: 0, nodes: []},
          commits: {totalCount: 1, nodes: [{commit: {oid: 'abc123', message: 'Initial', author: {name: 'Dev'}}}]},
          files: {totalCount: 1, nodes: [{path: 'src/test.ts', additions: 10, deletions: 5}]},
          reviews: {totalCount: 0, nodes: []},
        },
      },
    }
    const octokit = createMockOctokit(mockResponse)

    // #when
    const result = await executePullRequestQuery(octokit, 'owner', 'repo', 456, 50, 100, 100, 100, logger)

    // #then
    expect(result).not.toBeNull()
    expect(result?.repository.pullRequest?.number).toBe(456)
    expect(result?.repository.pullRequest?.title).toBe('Test PR')
  })

  it('returns null on GraphQL error', async () => {
    // #given
    const octokit = createFailingMockOctokit(new Error('GraphQL failed'))

    // #when
    const result = await executePullRequestQuery(octokit, 'owner', 'repo', 456, 50, 100, 100, 100, logger)

    // #then
    expect(result).toBeNull()
    expect(logger.warning).toHaveBeenCalled()
  })

  it('detects fork PR from different repository owners', async () => {
    // #given
    const mockResponse = {
      repository: {
        pullRequest: {
          number: 789,
          title: 'Fork PR',
          body: 'From fork',
          state: 'OPEN',
          createdAt: '2024-01-01T00:00:00Z',
          author: {login: 'external'},
          baseRefName: 'main',
          headRefName: 'patch-1',
          baseRepository: {owner: {login: 'upstream-owner'}},
          headRepository: {owner: {login: 'fork-owner'}},
          labels: {nodes: []},
          assignees: {nodes: []},
          comments: {totalCount: 0, nodes: []},
          commits: {totalCount: 0, nodes: []},
          files: {totalCount: 0, nodes: []},
          reviews: {totalCount: 0, nodes: []},
        },
      },
    }
    const octokit = createMockOctokit(mockResponse)

    // #when
    const result = await executePullRequestQuery(octokit, 'upstream-owner', 'repo', 789, 50, 100, 100, 100, logger)

    // #then
    expect(result).not.toBeNull()
    const pr = result?.repository.pullRequest
    expect(pr?.baseRepository?.owner.login).toBe('upstream-owner')
    expect(pr?.headRepository?.owner.login).toBe('fork-owner')
  })
})

describe('executeDiscussionQuery', () => {
  let logger: Logger

  beforeEach(() => {
    logger = createMockLogger()
  })

  it('returns discussion data on success', async () => {
    // #given
    const mockResponse = {
      repository: {
        discussion: {
          number: 9,
          title: 'Question',
          body: 'Body',
          author: {login: 'asker'},
          comments: {totalCount: 0, nodes: []},
        },
      },
    }
    const octokit = createMockOctokit(mockResponse)

    // #when
    const result = await executeDiscussionQuery(octokit, 'owner', 'repo', 9, 50, logger)

    // #then
    expect(result).toEqual(mockResponse)
    expect(octokit.graphql).toHaveBeenCalledWith(
      DISCUSSION_QUERY,
      expect.objectContaining({owner: 'owner', repo: 'repo', number: 9, maxComments: 50}),
    )
  })

  it('returns null and logs a warning when the query fails', async () => {
    // #given
    const octokit = createFailingMockOctokit(new Error('Resource not accessible by integration'))

    // #when
    const result = await executeDiscussionQuery(octokit, 'owner', 'repo', 9, 50, logger)

    // #then
    expect(result).toBeNull()
    expect(logger.warning).toHaveBeenCalledWith(
      'GraphQL discussion query failed',
      expect.objectContaining({number: 9, error: 'Resource not accessible by integration'}),
    )
  })
})
