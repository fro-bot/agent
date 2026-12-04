import type {GitHubContext} from './types.js'
import {describe, expect, it, vi} from 'vitest'
import {createIssueCommentCreatedEvent} from '../../features/triggers/__fixtures__/payloads.js'
import {createMockLogger} from '../../shared/test-helpers.js'
import {classifyEventType, getCommentTarget, isPullRequest, normalizeEvent, parseGitHubContext} from './context.js'

vi.mock('@actions/github', () => ({
  context: {
    eventName: 'issue_comment',
    repo: {owner: 'test-owner', repo: 'test-repo'},
    ref: 'refs/heads/main',
    sha: 'abc123',
    runId: 12345,
    serverUrl: 'https://ghe.example.com',
    actor: 'test-actor',
    payload: {
      action: 'created',
      issue: {
        number: 1,
        title: 'Test issue',
        body: 'Test body',
        locked: false,
      },
      comment: {
        id: 1,
        body: 'Test comment',
        user: {login: 'test-user'},
        author_association: 'MEMBER',
      },
      repository: {owner: {login: 'test-owner'}, name: 'test-repo'},
      sender: {login: 'test-user'},
    },
  },
}))

describe('classifyEventType', () => {
  it('classifies issue_comment as issue_comment', () => {
    // #given an issue_comment event
    // #when classifying the event type
    const result = classifyEventType('issue_comment')

    // #then it should return issue_comment
    expect(result).toBe('issue_comment')
  })

  it('classifies discussion as unsupported', () => {
    // #given a discussion event (its payload has no comment to read)
    // #when classifying the event type
    const result = classifyEventType('discussion')

    // #then it should return unsupported
    expect(result).toBe('unsupported')
  })

  it('classifies discussion_comment as discussion_comment', () => {
    // #given a discussion_comment event
    // #when classifying the event type
    const result = classifyEventType('discussion_comment')

    // #then it should return discussion_comment
    expect(result).toBe('discussion_comment')
  })

  it('classifies workflow_dispatch as workflow_dispatch', () => {
    // #given a workflow_dispatch event
    // #when classifying the event type
    const result = classifyEventType('workflow_dispatch')

    // #then it should return workflow_dispatch
    expect(result).toBe('workflow_dispatch')
  })

  it('classifies unknown events as unsupported', () => {
    // #given an unknown event
    // #when classifying the event type
    const result = classifyEventType('push')

    // #then it should return unsupported
    expect(result).toBe('unsupported')
  })

  it('classifies pull_request as pull_request', () => {
    // #given a pull_request event
    // #when classifying the event type
    const result = classifyEventType('pull_request')

    // #then it should return pull_request
    expect(result).toBe('pull_request')
  })

  it('classifies issues as issues', () => {
    // #given an issues event
    // #when classifying the event type
    const result = classifyEventType('issues')

    // #then it should return issues
    expect(result).toBe('issues')
  })

  it('classifies pull_request_review_comment as pull_request_review_comment', () => {
    // #given a pull_request_review_comment event
    // #when classifying the event type
    const result = classifyEventType('pull_request_review_comment')

    // #then it should return pull_request_review_comment
    expect(result).toBe('pull_request_review_comment')
  })

  it('classifies schedule as schedule', () => {
    // #given a schedule event
    // #when classifying the trigger
    const result = classifyEventType('schedule')

    // #then it should return schedule
    expect(result).toBe('schedule')
  })
})

describe('parseGitHubContext', () => {
  it('parses GitHub Actions context into typed structure', () => {
    const logger = createMockLogger()
    const ctx = parseGitHubContext(logger)

    expect(ctx.eventName).toBe('issue_comment')
    expect(ctx.eventType).toBe('issue_comment')
    expect(ctx.repo).toEqual({owner: 'test-owner', repo: 'test-repo'})
    expect(ctx.ref).toBe('refs/heads/main')
    expect(ctx.sha).toBe('abc123')
    expect(ctx.runId).toBe(12345)
    expect(ctx.serverUrl).toBe('https://ghe.example.com')
    expect(ctx.actor).toBe('test-actor')
    expect(ctx.event.type).toBe('issue_comment')
  })

  it('logs debug message with context info', () => {
    const logger = createMockLogger()
    parseGitHubContext(logger)

    expect(logger.debug).toHaveBeenCalledWith('Parsed GitHub context', {
      eventName: 'issue_comment',
      eventType: 'issue_comment',
      repo: 'test-owner/test-repo',
    })
  })
})

describe('normalizeEvent for pull_request reviewer fields', () => {
  it('normalizes requested reviewer and requested reviewers for review_requested action', () => {
    // #given a pull_request.review_requested payload with requested reviewer fields
    const payload = {
      action: 'review_requested',
      requested_reviewer: {login: 'fro-bot[bot]', type: 'Bot'},
      pull_request: {
        head: {sha: 'event-head-sha'},
        number: 123,
        title: 'feat: add reviewer trigger',
        body: 'Please review this PR',
        locked: false,
        draft: false,
        author_association: 'MEMBER',
        requested_reviewers: [{login: 'fro-bot[bot]', type: 'Bot'}],
      },
      sender: {login: 'contributor'},
    }

    // #when normalizing the event
    const event = normalizeEvent('pull_request', payload)

    // #then it should map singular and plural reviewer fields
    expect(event.type).toBe('pull_request')
    if (event.type !== 'pull_request') {
      throw new Error('Expected pull_request event')
    }
    expect(event.pullRequest.headSha).toBe('event-head-sha')
    expect(event.requestedReviewer).toEqual({login: 'fro-bot[bot]', type: 'Bot'})
    expect(event.pullRequest.requestedReviewers).toEqual([{login: 'fro-bot[bot]', type: 'Bot'}])
  })

  it('normalizes requested team and filters non-user entries from requested reviewers', () => {
    // #given a pull_request.review_requested payload for a team
    const payload = {
      action: 'review_requested',
      requested_team: {name: 'Platform Team', slug: 'platform-team'},
      pull_request: {
        head: {sha: 'event-head-sha'},
        number: 124,
        title: 'feat: team review request',
        body: 'Team review requested',
        locked: false,
        draft: false,
        author_association: 'MEMBER',
        requested_reviewers: [
          {name: 'Platform Team', slug: 'platform-team'},
          {login: 'alice', type: 'User'},
        ],
      },
      sender: {login: 'contributor'},
    }

    // #when normalizing the event
    const event = normalizeEvent('pull_request', payload)

    // #then it should map requested team and keep only reviewer logins
    expect(event.type).toBe('pull_request')
    if (event.type !== 'pull_request') {
      throw new Error('Expected pull_request event')
    }
    expect(event.requestedTeam).toEqual({name: 'Platform Team', slug: 'platform-team'})
    expect(event.requestedReviewer).toBeNull()
    expect(event.pullRequest.requestedReviewers).toEqual([{login: 'alice', type: 'User'}])
  })
})

describe('normalizeEvent for pull_request before SHA', () => {
  const pullRequest = {
    head: {sha: 'event-head-sha'},
    number: 125,
    title: 'feat: push',
    body: 'body',
    locked: false,
    draft: false,
    author_association: 'MEMBER',
    requested_reviewers: [],
  }

  it('carries `before` for synchronize and null for other actions', () => {
    // #given a synchronize payload with `before` and an opened payload without it
    const synchronize = {action: 'synchronize', before: 'old-sha', after: 'event-head-sha', pull_request: pullRequest}
    const opened = {action: 'opened', pull_request: pullRequest, sender: {login: 'contributor'}}

    // #when normalizing both
    const syncEvent = normalizeEvent('pull_request', {...synchronize, sender: {login: 'contributor'}})
    const openedEvent = normalizeEvent('pull_request', opened)

    // #then only synchronize has a before SHA
    if (syncEvent.type !== 'pull_request' || openedEvent.type !== 'pull_request') {
      throw new Error('Expected pull_request events')
    }
    expect(syncEvent.pullRequest.beforeSha).toBe('old-sha')
    expect(openedEvent.pullRequest.beforeSha).toBeNull()
  })

  it('normalizes a missing or non-string `before` on synchronize to null', () => {
    // #given synchronize payloads with no `before` and a non-string `before`
    const missing = {action: 'synchronize', pull_request: pullRequest, sender: {login: 'contributor'}}
    const malformed = {...missing, before: 42}

    // #when normalizing both
    const missingEvent = normalizeEvent('pull_request', missing)
    const malformedEvent = normalizeEvent('pull_request', malformed)

    // #then both become null
    if (missingEvent.type !== 'pull_request' || malformedEvent.type !== 'pull_request') {
      throw new Error('Expected pull_request events')
    }
    expect(missingEvent.pullRequest.beforeSha).toBeNull()
    expect(malformedEvent.pullRequest.beforeSha).toBeNull()
  })
})

describe('normalizeEvent for pull_request labels', () => {
  it('normalizes two labels to names in order', () => {
    // #given a pull_request payload with two labels
    const payload = {
      action: 'synchronize',
      pull_request: {
        head: {sha: 'event-head-sha'},
        number: 200,
        title: 'feat: add labels support',
        body: 'body',
        locked: false,
        draft: false,
        author_association: 'MEMBER',
        requested_reviewers: [],
        labels: [
          {id: 1, name: 'skip-agent-review', color: 'ededed', description: null},
          {id: 2, name: 'needs-triage', color: 'ff0000', description: null},
        ],
      },
      sender: {login: 'contributor'},
    }

    // #when normalizing the event
    const event = normalizeEvent('pull_request', payload)

    // #then it should carry both label names in order
    expect(event.type).toBe('pull_request')
    if (event.type !== 'pull_request') {
      throw new Error('Expected pull_request event')
    }
    expect(event.pullRequest.labels).toEqual(['skip-agent-review', 'needs-triage'])
  })

  it('normalizes absent labels to an empty array', () => {
    // #given a pull_request payload with no labels field
    const payload = {
      action: 'synchronize',
      pull_request: {
        head: {sha: 'event-head-sha'},
        number: 201,
        title: 'feat: no labels field',
        body: 'body',
        locked: false,
        draft: false,
        author_association: 'MEMBER',
        requested_reviewers: [],
      },
      sender: {login: 'contributor'},
    }

    // #when normalizing the event
    const event = normalizeEvent('pull_request', payload)

    // #then labels should default to an empty array
    expect(event.type).toBe('pull_request')
    if (event.type !== 'pull_request') {
      throw new Error('Expected pull_request event')
    }
    expect(event.pullRequest.labels).toEqual([])
  })

  it('normalizes empty labels array to an empty array', () => {
    // #given a pull_request payload with an empty labels array
    const payload = {
      action: 'synchronize',
      pull_request: {
        head: {sha: 'event-head-sha'},
        number: 202,
        title: 'feat: empty labels',
        body: 'body',
        locked: false,
        draft: false,
        author_association: 'MEMBER',
        requested_reviewers: [],
        labels: [],
      },
      sender: {login: 'contributor'},
    }

    // #when normalizing the event
    const event = normalizeEvent('pull_request', payload)

    // #then labels should be an empty array
    expect(event.type).toBe('pull_request')
    if (event.type !== 'pull_request') {
      throw new Error('Expected pull_request event')
    }
    expect(event.pullRequest.labels).toEqual([])
  })

  it('drops labels with an empty-string name', () => {
    // #given a pull_request payload with one real label and one empty-string-named label
    const payload = {
      action: 'synchronize',
      pull_request: {
        head: {sha: 'event-head-sha'},
        number: 203,
        title: 'feat: label with empty name',
        body: 'body',
        locked: false,
        draft: false,
        author_association: 'MEMBER',
        requested_reviewers: [],
        labels: [
          {id: 1, name: 'skip-agent-review', color: 'ededed', description: null},
          {id: 2, name: '', color: 'ff0000', description: null},
        ],
      },
      sender: {login: 'contributor'},
    }

    // #when normalizing the event
    const event = normalizeEvent('pull_request', payload)

    // #then the empty-string-named label should be dropped
    expect(event.type).toBe('pull_request')
    if (event.type !== 'pull_request') {
      throw new Error('Expected pull_request event')
    }
    expect(event.pullRequest.labels).toEqual(['skip-agent-review'])
  })
})

describe('isPullRequest', () => {
  it('returns true when pull_request field exists', () => {
    const event: GitHubContext['event'] = {
      type: 'issue_comment',
      action: 'created',
      issue: {
        number: 1,
        title: 'Test',
        body: null,
        locked: false,
        isPullRequest: true,
      },
      comment: {
        id: 1,
        body: 'test',
        author: 'user',
        authorAssociation: 'MEMBER',
      },
    }
    expect(isPullRequest(event)).toBe(true)
  })

  it('returns false for regular issues', () => {
    const event: GitHubContext['event'] = {
      type: 'issue_comment',
      action: 'created',
      issue: {
        number: 1,
        title: 'Test',
        body: null,
        locked: false,
        isPullRequest: false,
      },
      comment: {
        id: 1,
        body: 'test',
        author: 'user',
        authorAssociation: 'MEMBER',
      },
    }
    expect(isPullRequest(event)).toBe(false)
  })
})

describe('getCommentTarget', () => {
  it('returns issue target for issue_comment on issue', () => {
    const payload = createIssueCommentCreatedEvent({issueNumber: 42})
    const context: GitHubContext = {
      eventName: 'issue_comment',
      eventType: 'issue_comment',
      repo: {owner: 'test-owner', repo: 'test-repo'},
      ref: 'refs/heads/main',
      sha: 'abc123',
      runId: 12345,
      actor: 'test-actor',
      payload,
      event: normalizeEvent('issue_comment', payload),
    }

    const target = getCommentTarget(context)

    expect(target).toEqual({
      type: 'issue',
      number: 42,
      owner: 'test-owner',
      repo: 'test-repo',
    })
  })

  it('returns pr target for issue_comment on PR', () => {
    const payload = createIssueCommentCreatedEvent({issueNumber: 42, isPullRequest: true})
    const context: GitHubContext = {
      eventName: 'issue_comment',
      eventType: 'issue_comment',
      repo: {owner: 'test-owner', repo: 'test-repo'},
      ref: 'refs/heads/main',
      sha: 'abc123',
      runId: 12345,
      actor: 'test-actor',
      payload,
      event: normalizeEvent('issue_comment', payload),
    }

    const target = getCommentTarget(context)

    expect(target).toEqual({
      type: 'pr',
      number: 42,
      owner: 'test-owner',
      repo: 'test-repo',
    })
  })

  it('returns discussion target for discussion_comment events', () => {
    const payload = {
      action: 'created',
      discussion: {
        number: 99,
        title: 'Test Discussion',
        body: null,
        locked: false,
      },
      comment: {
        id: 1,
        body: 'test',
        user: {login: 'user'},
        author_association: 'MEMBER',
      },
    }
    const context: GitHubContext = {
      eventName: 'discussion',
      eventType: 'discussion_comment',
      repo: {owner: 'test-owner', repo: 'test-repo'},
      ref: 'refs/heads/main',
      sha: 'abc123',
      runId: 12345,
      actor: 'test-actor',
      payload,
      event: normalizeEvent('discussion_comment', payload),
    }

    const target = getCommentTarget(context)

    expect(target).toEqual({
      type: 'discussion',
      number: 99,
      owner: 'test-owner',
      repo: 'test-repo',
    })
  })

  it('returns null for unknown events', () => {
    const context: GitHubContext = {
      eventName: 'push',
      eventType: 'unsupported',
      repo: {owner: 'test-owner', repo: 'test-repo'},
      ref: 'refs/heads/main',
      sha: 'abc123',
      runId: 12345,
      actor: 'test-actor',
      payload: {},
      event: normalizeEvent('unsupported', {}),
    }

    const target = getCommentTarget(context)

    expect(target).toBeNull()
  })
})

function pullRequestPayload(head: Record<string, unknown>): Record<string, unknown> {
  return {
    action: 'opened',
    pull_request: {
      head: {sha: 'event-head-sha', ...head},
      number: 7,
      title: 'feat: head repo',
      body: null,
      locked: false,
      draft: false,
      author_association: 'MEMBER',
      requested_reviewers: [],
      labels: [],
    },
    sender: {login: 'contributor'},
  }
}

function normalizeHeadRepoFullName(head: Record<string, unknown>): string | null {
  const event = normalizeEvent('pull_request', pullRequestPayload(head))
  if (event.type !== 'pull_request') {
    throw new Error('Expected pull_request event')
  }
  return event.pullRequest.headRepoFullName
}

describe('normalizeEvent for pull_request head repository', () => {
  it('carries the head repository full name for a same-repository pull request', () => {
    // #given a pull_request payload whose head repo is the base repo
    // #when normalizing the event
    // #then the head repository full name is exposed on the normalized event
    expect(normalizeHeadRepoFullName({repo: {full_name: 'fro-bot/agent'}})).toBe('fro-bot/agent')
  })

  it('carries the head repository full name for a fork pull request', () => {
    // #given a pull_request payload whose head repo is a fork
    // #when normalizing the event
    // #then the fork's full name is exposed, never the base repo's
    expect(normalizeHeadRepoFullName({repo: {full_name: 'contributor/agent'}})).toBe('contributor/agent')
  })

  it('reports null when the head repository is deleted', () => {
    // #given a pull_request payload whose head repo is null (deleted fork)
    // #when normalizing the event
    // #then the fact is unknown, not defaulted
    expect(normalizeHeadRepoFullName({repo: null})).toBeNull()
  })

  it('reports null when the head carries no repository at all', () => {
    // #given a pull_request payload with no head.repo key
    // #when normalizing the event
    // #then the fact is unknown
    expect(normalizeHeadRepoFullName({})).toBeNull()
  })

  it('reports null when full_name is not a string', () => {
    // #given a malformed head.repo
    // #when normalizing the event
    // #then the fact is unknown
    expect(normalizeHeadRepoFullName({repo: {full_name: 42}})).toBeNull()
  })
})

describe('normalizeEvent for pull_request author', () => {
  it('carries the PR author login separately from the event sender', () => {
    // #given a pull_request payload authored by the bot but sent by a maintainer
    const payload = pullRequestPayload({})
    const event = normalizeEvent('pull_request', {
      ...payload,
      pull_request: {...(payload.pull_request as Record<string, unknown>), user: {login: 'fro-bot[bot]'}},
      sender: {login: 'marcusrbrown'},
    })

    // #when reading the normalized event
    if (event.type !== 'pull_request') {
      throw new Error('Expected pull_request event')
    }

    // #then the author and the sender stay distinct
    expect(event.pullRequest.authorLogin).toBe('fro-bot[bot]')
    expect(event.sender.login).toBe('marcusrbrown')
  })

  it.each([[42], [null], [''], [{}]])('reports a null author when pull_request.user.login is %j', login => {
    // #given a pull_request payload whose user.login is not a usable string
    const payload = pullRequestPayload({})
    const event = normalizeEvent('pull_request', {
      ...payload,
      pull_request: {...(payload.pull_request as Record<string, unknown>), user: {login}},
    })

    // #when reading the normalized event
    if (event.type !== 'pull_request') {
      throw new Error('Expected pull_request event')
    }

    // #then the author is unknown instead of a non-string reaching login comparison
    expect(event.pullRequest.authorLogin).toBeNull()
  })

  it('reports a null author when the payload has no pull_request.user', () => {
    // #given a pull_request payload without a user
    const event = normalizeEvent('pull_request', pullRequestPayload({}))

    // #when reading the normalized event
    if (event.type !== 'pull_request') {
      throw new Error('Expected pull_request event')
    }

    // #then the author is unknown rather than defaulted to the sender
    expect(event.pullRequest.authorLogin).toBeNull()
  })
})
