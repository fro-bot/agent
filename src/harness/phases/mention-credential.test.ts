import type {NormalizedEvent} from '../../services/github/types.js'
import {describe, expect, it, vi} from 'vitest'
import {createMockLogger} from '../../shared/test-helpers.js'
import {decideMentionCredential} from './mention-credential.js'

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
