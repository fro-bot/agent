import type {NormalizedEvent} from '../../services/github/types.js'
import {beforeEach, describe, expect, it, vi} from 'vitest'
import {createMockLogger} from '../../shared/test-helpers.js'
import {decideMentionCredential, resolveMentionCredential} from './mention-credential.js'

// The only mock is the GitHub boundary: the context the Action runs in, and the client `getOctokit` builds. Everything
// between them (`parseGitHubContext`, `createClient`, the bounded head lookup, the decision) is the real code.
const github = vi.hoisted(() => ({
  context: {
    eventName: 'issue_comment',
    payload: {},
    repo: {owner: 'fro-bot', repo: 'agent'},
    ref: 'refs/heads/main',
    sha: 'a'.repeat(40),
    runId: 1,
    actor: 'maintainer',
    serverUrl: 'https://github.com',
  },
  pullsGet: vi.fn(),
}))

vi.mock('@actions/github', () => ({
  context: github.context,
  getOctokit: vi.fn(() => ({rest: {pulls: {get: github.pullsGet}}})),
}))

const REPO = {owner: 'fro-bot', repo: 'agent'}

const issueComment = (isPullRequest: boolean): NormalizedEvent => ({
  type: 'issue_comment',
  action: 'created',
  issue: {number: 7, title: 'T', body: null, locked: false, isPullRequest},
  comment: {id: 1, body: '@fro-bot hi', author: 'maintainer', authorAssociation: 'MEMBER'},
})

const reviewComment: NormalizedEvent = {
  type: 'pull_request_review_comment',
  action: 'created',
  pullRequest: {number: 9, title: 'T', locked: false},
  comment: {
    id: 1,
    body: '@fro-bot hi',
    author: 'maintainer',
    authorAssociation: 'MEMBER',
    path: 'src/a.ts',
    line: 3,
    diffHunk: '',
    commitId: 'abc',
  },
}

const discussionComment: NormalizedEvent = {
  type: 'discussion_comment',
  action: 'created',
  discussion: {number: 3, title: 'T', body: null, locked: false},
  comment: {id: 1, body: '@fro-bot hi', author: 'maintainer', authorAssociation: 'MEMBER'},
}

const issuesEvent: NormalizedEvent = {
  type: 'issues',
  action: 'opened',
  issue: {number: 5, title: 'T', body: null, locked: false, authorAssociation: 'MEMBER'},
} as unknown as NormalizedEvent

async function decide(event: NormalizedEvent, headRepo: string | null) {
  const logger = createMockLogger()
  const lookupPullRequestHeadRepo = vi.fn(async () => headRepo)
  const credential = await decideMentionCredential({event, repo: REPO, lookupPullRequestHeadRepo, logger})
  return {credential, lookupPullRequestHeadRepo, logger}
}

describe('decideMentionCredential', () => {
  it('provisions an issue_comment on a same-repository pull request', async () => {
    // #given a listed issue_comment on a PR whose head is in this repository
    const {credential, lookupPullRequestHeadRepo, logger} = await decide(issueComment(true), 'fro-bot/agent')

    // #then the credential is kept, the PR number is what was looked up, and nothing is logged as a withhold
    expect(credential).toBe('provision')
    expect(lookupPullRequestHeadRepo).toHaveBeenCalledWith(7)
    expect(logger.info).not.toHaveBeenCalled()
  })

  it('compares the repository names case-insensitively, as GitHub does', async () => {
    const {credential} = await decide(issueComment(true), 'Fro-Bot/Agent')

    expect(credential).toBe('provision')
  })

  it('withholds an issue_comment on a fork pull request, and logs the reason once', async () => {
    // #given a PR whose head repository is another repository
    const {credential, logger} = await decide(issueComment(true), 'attacker/agent')

    // #then
    expect(credential).toBe('withhold')
    expect(logger.info).toHaveBeenCalledTimes(1)
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining('head is a fork'),
      expect.objectContaining({reason: 'fork-pull-request', headRepo: 'attacker/agent', pullNumber: 7}),
    )
  })

  it('withholds when the head lookup fails or the head repository no longer exists', async () => {
    // #given the lookup resolved nothing (an API error, a timeout, or a deleted fork all come back as null)
    const {credential, logger} = await decide(issueComment(true), null)

    // #then the run fails closed: no credential, one info line naming why
    expect(credential).toBe('withhold')
    expect(logger.info).toHaveBeenCalledTimes(1)
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining('could not be resolved'),
      expect.objectContaining({reason: 'head-repository-unknown'}),
    )
  })

  it('withholds a pull_request_review_comment on a fork pull request', async () => {
    const {credential, lookupPullRequestHeadRepo} = await decide(reviewComment, 'attacker/agent')

    expect(credential).toBe('withhold')
    expect(lookupPullRequestHeadRepo).toHaveBeenCalledWith(9)
  })

  it('provisions a pull_request_review_comment on a same-repository pull request', async () => {
    const {credential} = await decide(reviewComment, 'fro-bot/agent')

    expect(credential).toBe('provision')
  })

  it('withholds a pull_request_review_comment whose head cannot be resolved', async () => {
    const {credential} = await decide(reviewComment, null)

    expect(credential).toBe('withhold')
  })

  it.each([
    ['a comment on a plain issue', issueComment(false)],
    ['a discussion comment', discussionComment],
    ['an issues event', issuesEvent],
  ])('provisions %s without any pull request lookup', async (_label, event) => {
    // #given a target that has no head, with a lookup that would withhold if it were asked
    const {credential, lookupPullRequestHeadRepo, logger} = await decide(event, 'attacker/agent')

    // #then
    expect(credential).toBe('provision')
    expect(lookupPullRequestHeadRepo).not.toHaveBeenCalled()
    expect(logger.info).not.toHaveBeenCalled()
  })
})

describe('resolveMentionCredential (the real wiring, mocked only at the GitHub client)', () => {
  beforeEach(() => {
    github.pullsGet.mockReset()
    // A comment by a maintainer on pull request 7 (`issue.pull_request` present), as GitHub delivers it
    github.context.eventName = 'issue_comment'
    github.context.payload = {
      action: 'created',
      issue: {number: 7, title: 'T', body: null, locked: false, pull_request: {url: 'https://api.github.com/pulls/7'}},
      comment: {id: 1, body: '@fro-bot hi', user: {login: 'maintainer'}, author_association: 'MEMBER'},
    }
  })

  it('withholds when the pulls.get lookup fails', async () => {
    // #given a pull request read that errors, as an API outage or a rate limit does
    github.pullsGet.mockRejectedValue(new Error('HTTP 502'))
    const logger = createMockLogger()

    // #when the credential is resolved
    const credential = await resolveMentionCredential({githubToken: 'ghp_test', logger})

    // #then the run fails closed, and it asked about pull request 7 of this repository
    expect(credential).toBe('withhold')
    expect(github.pullsGet).toHaveBeenCalledTimes(1)
    expect(github.pullsGet).toHaveBeenCalledWith(
      expect.objectContaining({owner: 'fro-bot', repo: 'agent', pull_number: 7}),
    )
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining('could not be resolved'),
      expect.objectContaining({reason: 'head-repository-unknown'}),
    )
  })

  it('withholds when the pull request has no head repository (a deleted fork)', async () => {
    github.pullsGet.mockResolvedValue({data: {head: {repo: null}}})

    expect(await resolveMentionCredential({githubToken: 'ghp_test', logger: createMockLogger()})).toBe('withhold')
  })

  it('provisions when the head is in this repository', async () => {
    // #given a pull request whose head repository is this one
    github.pullsGet.mockResolvedValue({data: {head: {repo: {full_name: 'fro-bot/agent'}}}})
    const logger = createMockLogger()

    // #when
    const credential = await resolveMentionCredential({githubToken: 'ghp_test', logger})

    // #then
    expect(credential).toBe('provision')
    expect(github.pullsGet).toHaveBeenCalledWith(expect.objectContaining({pull_number: 7}))
    expect(logger.info).not.toHaveBeenCalled()
  })

  it('withholds when the head is another repository', async () => {
    github.pullsGet.mockResolvedValue({data: {head: {repo: {full_name: 'attacker/agent'}}}})

    expect(await resolveMentionCredential({githubToken: 'ghp_test', logger: createMockLogger()})).toBe('withhold')
  })

  it('provisions a comment on a plain issue without reading any pull request', async () => {
    // #given the same event without `issue.pull_request`
    github.context.payload = {
      action: 'created',
      issue: {number: 7, title: 'T', body: null, locked: false},
      comment: {id: 1, body: '@fro-bot hi', user: {login: 'maintainer'}, author_association: 'MEMBER'},
    }

    // #then
    expect(await resolveMentionCredential({githubToken: 'ghp_test', logger: createMockLogger()})).toBe('provision')
    expect(github.pullsGet).not.toHaveBeenCalled()
  })
})
