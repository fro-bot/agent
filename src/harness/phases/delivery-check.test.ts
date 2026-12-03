import type {Octokit} from '../../services/github/types.js'
import type {DeliveryCheckParams} from './delivery-check.js'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {createMockLogger} from '../../shared/test-helpers.js'
import {DELIVERY_CHECK_TIMEOUT_MS, runDeliveryCheck} from './delivery-check.js'

const REPOSITORY = 'fro-bot/agent'
const BASE = `https://github.com/${REPOSITORY}`
const VIEWER = 'fro-bot'
// The run started 500 ms into this second, so the boundary is the whole second.
const START = Date.UTC(2026, 11, 3, 4, 11, 37, 500)
const IN_START_SECOND = '2026-12-03T04:11:37Z'
const A_SECOND_EARLIER = '2026-12-03T04:11:36Z'
const DURING_RUN = '2026-12-03T04:11:50Z'

interface Comment {
  readonly user: {readonly login: string} | null
  readonly created_at: string
}

function comment(login: string | null, createdAt: string): Comment {
  return {user: login === null ? null : {login}, created_at: createdAt}
}

interface EditNode {
  readonly editedAt: string
  readonly editor: {readonly login: string} | null
}

interface IssueFixture {
  readonly author?: string
  readonly createdAt?: string
  readonly edits?: readonly (EditNode | null)[]
}

function edit(login: string | null, editedAt: string): EditNode {
  return {editedAt, editor: login === null ? null : {login}}
}

function httpError(status: number): Error {
  return Object.assign(new Error(`HTTP ${status}`), {status})
}

function notFoundGraphqlError(): Error {
  return Object.assign(new Error('Could not resolve to an Issue'), {
    errors: [{type: 'NOT_FOUND', path: ['repository', 'issue']}],
  })
}

/** A stubbed client. `issues` maps an issue number to its GraphQL evidence; a number it lacks is not an issue. */
function createClient(
  options: {
    readonly viewer?: string | Error
    readonly issues?: Readonly<Record<number, IssueFixture>>
    readonly comments?: (page: number, issueNumber: number) => readonly Comment[] | Error
  } = {},
) {
  const {viewer = VIEWER, issues = {}} = options
  const graphql = vi.fn(async (query: string, variables?: {number?: number}) => {
    if (!query.includes('repository')) {
      if (viewer instanceof Error) throw viewer
      return {viewer: {login: viewer}}
    }
    const fixture = issues[variables?.number ?? -1]
    if (fixture === undefined) throw notFoundGraphqlError()
    return {
      repository: {
        issue: {
          author: {login: fixture.author ?? 'someone-else'},
          createdAt: fixture.createdAt ?? A_SECOND_EARLIER,
          userContentEdits: {nodes: fixture.edits ?? []},
        },
      },
    }
  })
  const listComments = vi.fn(async (request: {page: number; issue_number: number}) => {
    const result = options.comments?.(request.page, request.issue_number) ?? []
    if (result instanceof Error) throw result
    return {data: result}
  })
  const getComment = vi.fn()
  const getIssue = vi.fn(async () => ({data: {}}))
  const getReviewComment = vi.fn()
  const getPull = vi.fn()
  const octokit = {
    graphql,
    rest: {issues: {listComments, getComment, get: getIssue}, pulls: {getReviewComment, get: getPull}},
  } as unknown as Octokit
  return {octokit, graphql, listComments, getComment, getIssue, getReviewComment, getPull}
}

let dir: string
let receiptPath: string

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fro-bot-delivery-check-'))
  receiptPath = path.join(dir, 'nonce.receipt.json')
})

afterEach(async () => {
  vi.useRealTimers()
  await fs.rm(dir, {recursive: true, force: true})
})

async function check(
  client: ReturnType<typeof createClient>,
  expectation: DeliveryCheckParams['expectation'],
  overrides: Partial<DeliveryCheckParams> = {},
) {
  return runDeliveryCheck({
    octokit: client.octokit,
    repository: REPOSITORY,
    serverUrl: 'https://github.com',
    expectation,
    receiptPath: expectation.kind === 'infer' ? receiptPath : null,
    startTime: START,
    logger: createMockLogger(),
    ...overrides,
  })
}

async function writeReceipt(urls: readonly string[]): Promise<void> {
  await fs.writeFile(receiptPath, JSON.stringify(urls))
}

function expectNoApiCalls(client: ReturnType<typeof createClient>): void {
  expect(client.graphql).not.toHaveBeenCalled()
  expect(client.listComments).not.toHaveBeenCalled()
  expect(client.getComment).not.toHaveBeenCalled()
  expect(client.getReviewComment).not.toHaveBeenCalled()
  expect(client.getPull).not.toHaveBeenCalled()
}

describe('comment:<n>', () => {
  it('passes when the identity commented on the target after the run started', async () => {
    // #given a comment by the viewer in the run
    const client = createClient({comments: () => [comment('someone', DURING_RUN), comment(VIEWER, DURING_RUN)]})

    // #when
    const result = await check(client, {kind: 'comment', number: 12})

    // #then it verifies, reading #12 of the run's own repository
    expect(result).toEqual({passed: true, targets: [{kind: 'comment', result: 'verified'}]})
    expect(client.listComments).toHaveBeenCalledWith(
      expect.objectContaining({owner: 'fro-bot', repo: 'agent', issue_number: 12}),
    )
  })

  it('counts a comment made in the start second, and not one a second earlier', async () => {
    const inSecond = await check(createClient({comments: () => [comment(VIEWER, IN_START_SECOND)]}), {
      kind: 'comment',
      number: 1,
    })
    const earlier = await check(createClient({comments: () => [comment(VIEWER, A_SECOND_EARLIER)]}), {
      kind: 'comment',
      number: 1,
    })

    expect(inSecond.passed).toBe(true)
    expect(earlier).toMatchObject({passed: false, reason: 'not-delivered'})
  })

  it('lists only comments updated since the run start, and ignores an older comment edited during the run', async () => {
    // #given the API returns a comment created before the run but updated during it (that is what `since` admits)
    const client = createClient({comments: () => [comment(VIEWER, A_SECOND_EARLIER)]})

    // #when
    const result = await check(client, {kind: 'comment', number: 12})

    // #then `since` is the start second, and the creation time still decides
    expect(client.listComments).toHaveBeenCalledWith(expect.objectContaining({since: '2026-12-03T04:11:37.000Z'}))
    expect(result).toMatchObject({passed: false, reason: 'not-delivered'})
  })

  it('finds a qualifying comment on page 3', async () => {
    const filler = Array.from({length: 100}, () => comment('someone', DURING_RUN))
    const client = createClient({comments: page => (page < 3 ? filler : [comment(VIEWER, DURING_RUN)])})

    const result = await check(client, {kind: 'comment', number: 5})

    expect(result.passed).toBe(true)
    expect(client.listComments).toHaveBeenCalledTimes(3)
  })

  it('is not-delivered when only other logins commented (AE1)', async () => {
    const result = await check(
      createClient({comments: () => [comment('someone', DURING_RUN), comment(null, DURING_RUN)]}),
      {
        kind: 'comment',
        number: 12,
      },
    )

    expect(result).toEqual({
      passed: false,
      reason: 'not-delivered',
      targets: [{kind: 'comment', result: 'not-delivered'}],
    })
  })

  it('is unverifiable when a read fails with a server error', async () => {
    const result = await check(createClient({comments: () => httpError(500)}), {kind: 'comment', number: 12})

    expect(result).toMatchObject({passed: false, reason: 'unverifiable'})
  })

  it('is unverifiable, never not-delivered, when the identity cannot be resolved (AE6)', async () => {
    // #given a token whose viewer lookup fails, and a comment that would otherwise match
    const client = createClient({viewer: httpError(403), comments: () => [comment(VIEWER, DURING_RUN)]})

    // #when
    const result = await check(client, {kind: 'comment', number: 12})

    // #then nothing is guessed and no comment is read
    expect(result).toEqual({
      passed: false,
      reason: 'unverifiable',
      targets: [{kind: 'comment', result: 'unverifiable'}],
    })
    expect(client.listComments).not.toHaveBeenCalled()
  })

  it('is unverifiable for an empty viewer login', async () => {
    const result = await check(createClient({viewer: ''}), {kind: 'comment', number: 12})

    expect(result).toMatchObject({passed: false, reason: 'unverifiable'})
  })
})

describe('update:<n>', () => {
  it('passes on a body edit by the identity after the run started', async () => {
    const client = createClient({issues: {4: {edits: [edit(VIEWER, DURING_RUN)]}}})

    const result = await check(client, {kind: 'update', number: 4})

    expect(result).toEqual({passed: true, targets: [{kind: 'update', result: 'verified'}]})
    expect(client.listComments).not.toHaveBeenCalled()
  })

  it('still passes when a later edit by another login overwrote the latest-editor fields', async () => {
    // #given the viewer's edit in the run, followed by another login's edit
    const client = createClient({
      issues: {4: {edits: [edit('github-actions', '2026-12-03T04:11:55Z'), edit(VIEWER, DURING_RUN)]}},
    })

    // #when / #then userContentEdits still shows it
    expect((await check(client, {kind: 'update', number: 4})).passed).toBe(true)
  })

  it('fails as not-delivered on a never-edited issue with no matching comment', async () => {
    const result = await check(createClient({issues: {4: {}}}), {kind: 'update', number: 4})

    expect(result).toMatchObject({passed: false, reason: 'not-delivered'})
  })

  it('fails as not-delivered on a title-only edit, which leaves no edit node', async () => {
    // #given an issue whose only change in the run was a retitle: it has no new edit node
    const result = await check(createClient({issues: {4: {edits: [edit(VIEWER, A_SECOND_EARLIER)]}}}), {
      kind: 'update',
      number: 4,
    })

    expect(result).toMatchObject({passed: false, reason: 'not-delivered'})
  })

  it('passes on a never-edited issue when the identity commented on it', async () => {
    const client = createClient({issues: {4: {}}, comments: () => [comment(VIEWER, DURING_RUN)]})

    expect((await check(client, {kind: 'update', number: 4})).passed).toBe(true)
  })

  it.each([
    ['another login', edit('someone', DURING_RUN)],
    ['before the run', edit(VIEWER, A_SECOND_EARLIER)],
    ['an unknown editor', edit(null, DURING_RUN)],
    ['an empty node', null],
  ])('does not count an edit by %s', async (_label, node) => {
    const result = await check(createClient({issues: {4: {edits: [node]}}}), {kind: 'update', number: 4})

    expect(result).toMatchObject({passed: false, reason: 'not-delivered'})
  })

  it('does not let the issue creation entry in the edit history satisfy update:<n>', async () => {
    // #given an issue the identity created in the run: GitHub lists its creation as a node whose editedAt is createdAt
    const client = createClient({
      issues: {4: {author: VIEWER, createdAt: DURING_RUN, edits: [edit(VIEWER, DURING_RUN)]}},
    })

    // #when / #then no edit happened, so nothing is delivered
    expect(await check(client, {kind: 'update', number: 4})).toMatchObject({passed: false, reason: 'not-delivered'})
  })

  it('still counts a real edit made in the same second as the creation', async () => {
    const client = createClient({
      issues: {4: {author: VIEWER, createdAt: DURING_RUN, edits: [edit(VIEWER, DURING_RUN), edit(VIEWER, DURING_RUN)]}},
    })

    expect((await check(client, {kind: 'update', number: 4})).passed).toBe(true)
  })

  it('counts a later edit by the identity next to the creation entry', async () => {
    const client = createClient({
      issues: {
        4: {
          author: VIEWER,
          createdAt: A_SECOND_EARLIER,
          edits: [edit(VIEWER, DURING_RUN), edit(VIEWER, A_SECOND_EARLIER)],
        },
      },
    })

    expect((await check(client, {kind: 'update', number: 4})).passed).toBe(true)
  })

  it('counts an edit made in the start second', async () => {
    const result = await check(createClient({issues: {4: {edits: [edit(VIEWER, IN_START_SECOND)]}}}), {
      kind: 'update',
      number: 4,
    })

    expect(result.passed).toBe(true)
  })

  it('does not let a comment on a PR satisfy update:<n>', async () => {
    // #given #4 is a PR: the issue query cannot resolve it, and the viewer commented on it
    const client = createClient({issues: {}, comments: () => [comment(VIEWER, DURING_RUN)]})

    const result = await check(client, {kind: 'update', number: 4})

    expect(result).toMatchObject({passed: false, reason: 'not-delivered'})
    expect(client.listComments).not.toHaveBeenCalled()
  })

  it('passes on a matching comment even when the edit history cannot be read', async () => {
    const client = createClient({comments: () => [comment(VIEWER, DURING_RUN)]})
    client.graphql.mockImplementation(async (query: string) => {
      if (!query.includes('repository')) return {viewer: {login: VIEWER}}
      throw httpError(502)
    })

    expect((await check(client, {kind: 'update', number: 4})).passed).toBe(true)
  })

  it('does not let a comment on a PR pass update:<n> when the edit history cannot be read', async () => {
    // #given PR #42: the GraphQL read fails with a 502, REST says it is a PR, and the bot commented on it
    const client = createClient({comments: () => [comment(VIEWER, DURING_RUN)]})
    client.getIssue.mockResolvedValue({
      data: {pull_request: {url: 'https://api.github.com/repos/fro-bot/agent/pulls/42'}},
    })
    client.graphql.mockImplementation(async (query: string) => {
      if (!query.includes('repository')) return {viewer: {login: VIEWER}}
      throw httpError(502)
    })

    // #when
    const result = await check(client, {kind: 'update', number: 42})

    // #then it does not pass, and the comments were never consulted
    expect(result.passed).toBe(false)
    expect(client.getIssue).toHaveBeenCalledWith(expect.objectContaining({issue_number: 42}))
    expect(client.listComments).not.toHaveBeenCalled()
  })

  it('is unverifiable when the edit history cannot be read and the parent kind cannot be established', async () => {
    const client = createClient({comments: () => [comment(VIEWER, DURING_RUN)]})
    client.getIssue.mockRejectedValue(httpError(500))
    client.graphql.mockImplementation(async (query: string) => {
      if (!query.includes('repository')) return {viewer: {login: VIEWER}}
      throw httpError(502)
    })

    expect(await check(client, {kind: 'update', number: 42})).toMatchObject({passed: false, reason: 'unverifiable'})
    expect(client.listComments).not.toHaveBeenCalled()
  })

  it('is unverifiable, not not-delivered, when the repository itself is NOT_FOUND', async () => {
    // #given a repository-level NOT_FOUND (an unreadable repository says nothing about issue #4), and no comments
    const client = createClient()
    client.graphql.mockImplementation(async (query: string) => {
      if (!query.includes('repository')) return {viewer: {login: VIEWER}}
      throw Object.assign(new Error('Could not resolve to a Repository'), {
        errors: [{type: 'NOT_FOUND', path: ['repository']}],
      })
    })

    // #when
    const result = await check(client, {kind: 'update', number: 4})

    // #then
    expect(result).toMatchObject({passed: false, reason: 'unverifiable'})
    expect(client.getIssue).toHaveBeenCalled()
  })

  it('is unverifiable when a NOT_FOUND carries no path, and still falls back to a matching comment', async () => {
    const ambiguous = (): Error => Object.assign(new Error('nope'), {errors: [{type: 'NOT_FOUND'}]})
    const client = createClient({comments: () => [comment(VIEWER, DURING_RUN)]})
    client.graphql.mockImplementation(async (query: string) => {
      if (!query.includes('repository')) return {viewer: {login: VIEWER}}
      throw ambiguous()
    })

    expect((await check(client, {kind: 'update', number: 4})).passed).toBe(true)
  })

  it('is unverifiable when a nested issue field is NOT_FOUND, and still falls back to a matching comment', async () => {
    // #given a NOT_FOUND on a field under the issue, and a bot comment on issue 4 made during the run
    const nested = (): Error =>
      Object.assign(new Error('nope'), {
        errors: [{type: 'NOT_FOUND', path: ['repository', 'issue', 'userContentEdits']}],
      })
    const client = createClient({comments: () => [comment(VIEWER, DURING_RUN)]})
    client.graphql.mockImplementation(async (query: string) => {
      if (!query.includes('repository')) return {viewer: {login: VIEWER}}
      throw nested()
    })

    // #when
    const result = await check(client, {kind: 'update', number: 4})

    // #then the comment independently proves delivery
    expect(result.passed).toBe(true)
    expect(client.listComments).toHaveBeenCalled()
  })

  it('is unverifiable when the edit history cannot be read and no comment matches', async () => {
    const client = createClient()
    client.graphql.mockImplementation(async (query: string) => {
      if (!query.includes('repository')) return {viewer: {login: VIEWER}}
      throw httpError(502)
    })

    expect(await check(client, {kind: 'update', number: 4})).toMatchObject({passed: false, reason: 'unverifiable'})
  })
})

describe('infer', () => {
  it('passes with two valid items', async () => {
    await writeReceipt([`${BASE}/issues/12#issuecomment-345`, `${BASE}/pull/7#discussion_r987`])
    const client = createClient()
    client.getComment.mockResolvedValue({
      data: {
        issue_url: `https://api.github.com/repos/${REPOSITORY}/issues/12`,
        html_url: `${BASE}/issues/12#issuecomment-345`,
        ...comment(VIEWER, DURING_RUN),
      },
    })
    client.getReviewComment.mockResolvedValue({
      data: {pull_request_url: `https://api.github.com/repos/${REPOSITORY}/pulls/7`, ...comment(VIEWER, DURING_RUN)},
    })

    const result = await check(client, {kind: 'infer'})

    expect(result).toEqual({
      passed: true,
      targets: [
        {kind: 'issue-comment', result: 'verified'},
        {kind: 'review-comment', result: 'verified'},
      ],
    })
    expect(client.getComment).toHaveBeenCalledWith(
      expect.objectContaining({owner: 'fro-bot', repo: 'agent', comment_id: 345}),
    )
    expect(client.getReviewComment).toHaveBeenCalledWith(expect.objectContaining({comment_id: 987}))
  })

  it('reads an item listed twice once', async () => {
    await writeReceipt([`${BASE}/issues/12#issuecomment-345`, `${BASE}/issues/12#issuecomment-345`])
    const client = createClient()
    client.getComment.mockResolvedValue({
      data: {
        issue_url: `https://api.github.com/repos/${REPOSITORY}/issues/12`,
        html_url: `${BASE}/issues/12#issuecomment-345`,
        ...comment(VIEWER, DURING_RUN),
      },
    })

    const result = await check(client, {kind: 'infer'})

    expect(result).toEqual({passed: true, targets: [{kind: 'issue-comment', result: 'verified'}]})
    expect(client.getComment).toHaveBeenCalledTimes(1)
  })

  it('passes for an existing issue whose body the identity edited after the start (AE4)', async () => {
    await writeReceipt([`${BASE}/issues/9`])
    const client = createClient({
      issues: {9: {author: 'someone', createdAt: '2026-11-01T00:00:00Z', edits: [edit(VIEWER, DURING_RUN)]}},
    })

    expect((await check(client, {kind: 'infer'})).passed).toBe(true)
  })

  it('passes for an issue the identity created in the run', async () => {
    await writeReceipt([`${BASE}/issues/9`])
    const client = createClient({
      issues: {9: {author: VIEWER, createdAt: DURING_RUN, edits: [edit(VIEWER, DURING_RUN)]}},
    })

    expect((await check(client, {kind: 'infer'})).passed).toBe(true)
  })

  it('passes a bare issue URL on creation alone, with no edit in the history', async () => {
    await writeReceipt([`${BASE}/issues/9`])
    const client = createClient({issues: {9: {author: VIEWER, createdAt: DURING_RUN}}})

    expect(await check(client, {kind: 'infer'})).toEqual({
      passed: true,
      targets: [{kind: 'issue', result: 'verified'}],
    })
  })

  it('is unverifiable, not not-delivered, for a bare issue URL when the repository is NOT_FOUND', async () => {
    await writeReceipt([`${BASE}/issues/9`])
    const client = createClient()
    client.graphql.mockImplementation(async (query: string) => {
      if (!query.includes('repository')) return {viewer: {login: VIEWER}}
      throw Object.assign(new Error('Could not resolve to a Repository'), {
        errors: [{type: 'NOT_FOUND', path: ['repository']}],
      })
    })

    expect(await check(client, {kind: 'infer'})).toMatchObject({passed: false, reason: 'unverifiable'})
  })

  it('is unverifiable, not not-delivered, for a bare issue URL when a nested issue field is NOT_FOUND', async () => {
    // #given a NOT_FOUND on a field under the issue, which does not prove the issue is missing
    await writeReceipt([`${BASE}/issues/9`])
    const client = createClient()
    client.graphql.mockImplementation(async (query: string) => {
      if (!query.includes('repository')) return {viewer: {login: VIEWER}}
      throw Object.assign(new Error('Could not resolve to a UserContentEdit'), {
        errors: [{type: 'NOT_FOUND', path: ['repository', 'issue', 'userContentEdits']}],
      })
    })

    // #when
    const result = await check(client, {kind: 'infer'})

    // #then
    expect(result).toMatchObject({passed: false, reason: 'unverifiable'})
  })

  it('fails an old issue that was only labelled or commented on in the run (AE5)', async () => {
    // #given the bot's issue from last week, listed by its bare URL, with a fresh comment by the identity
    await writeReceipt([`${BASE}/issues/9`])
    const client = createClient({
      issues: {9: {author: VIEWER, createdAt: '2026-11-26T00:00:00Z', edits: [edit(VIEWER, '2026-11-26T00:00:00Z')]}},
      comments: () => [comment(VIEWER, DURING_RUN)],
    })

    // #when
    const result = await check(client, {kind: 'infer'})

    // #then the comment fallback does not apply to a receipt URL
    expect(result).toMatchObject({passed: false, reason: 'not-delivered'})
    expect(client.listComments).not.toHaveBeenCalled()
  })

  it('passes a newly created PR, and fails an older PR whose body was edited in the run', async () => {
    await writeReceipt([`${BASE}/pull/20`])
    const fresh = createClient()
    fresh.getPull.mockResolvedValue({data: {user: {login: VIEWER}, created_at: DURING_RUN}})
    const old = createClient()
    old.getPull.mockResolvedValue({data: {user: {login: VIEWER}, created_at: '2026-11-01T00:00:00Z'}})

    expect((await check(fresh, {kind: 'infer'})).passed).toBe(true)
    expect(await check(old, {kind: 'infer'})).toMatchObject({passed: false, reason: 'not-delivered'})
    expect(old.graphql).toHaveBeenCalledTimes(1) // the viewer lookup only: PR edit history is never read
  })

  it('fails a same-repository comment whose parent differs from the URL number', async () => {
    await writeReceipt([`${BASE}/issues/12#issuecomment-345`])
    const client = createClient()
    client.getComment.mockResolvedValue({
      data: {
        issue_url: `https://api.github.com/repos/${REPOSITORY}/issues/99`,
        html_url: `${BASE}/issues/99#issuecomment-345`,
        ...comment(VIEWER, DURING_RUN),
      },
    })

    expect(await check(client, {kind: 'infer'})).toMatchObject({passed: false, reason: 'not-delivered'})
  })

  it('fails a /pull/<n> comment URL when the comment sits on an issue with that number', async () => {
    await writeReceipt([`${BASE}/pull/12#issuecomment-345`])
    const client = createClient()
    client.getComment.mockResolvedValue({
      data: {
        issue_url: `https://api.github.com/repos/${REPOSITORY}/issues/12`,
        html_url: `${BASE}/issues/12#issuecomment-345`,
        ...comment(VIEWER, DURING_RUN),
      },
    })

    expect(await check(client, {kind: 'infer'})).toMatchObject({passed: false, reason: 'not-delivered'})
  })

  it('fails an /issues/<n> comment URL when the comment sits on a PR with that number', async () => {
    await writeReceipt([`${BASE}/issues/12#issuecomment-345`])
    const client = createClient()
    client.getComment.mockResolvedValue({
      data: {
        issue_url: `https://api.github.com/repos/${REPOSITORY}/issues/12`,
        html_url: `${BASE}/pull/12#issuecomment-345`,
        ...comment(VIEWER, DURING_RUN),
      },
    })

    expect(await check(client, {kind: 'infer'})).toMatchObject({passed: false, reason: 'not-delivered'})
  })

  it('passes a /pull/<n> comment URL for a comment on that PR', async () => {
    await writeReceipt([`${BASE}/pull/12#issuecomment-345`])
    const client = createClient()
    client.getComment.mockResolvedValue({
      data: {
        issue_url: `https://api.github.com/repos/${REPOSITORY}/issues/12`,
        html_url: `${BASE}/pull/12#issuecomment-345`,
        ...comment(VIEWER, DURING_RUN),
      },
    })

    expect((await check(client, {kind: 'infer'})).passed).toBe(true)
  })

  it('does not let the correct URL mask the wrong one for the same comment id', async () => {
    // #given the comment is on issue #12; the receipt lists it under both path kinds
    await writeReceipt([`${BASE}/issues/12#issuecomment-345`, `${BASE}/pull/12#issuecomment-345`])
    const client = createClient()
    client.getComment.mockResolvedValue({
      data: {
        issue_url: `https://api.github.com/repos/${REPOSITORY}/issues/12`,
        html_url: `${BASE}/issues/12#issuecomment-345`,
        ...comment(VIEWER, DURING_RUN),
      },
    })

    // #when
    const result = await check(client, {kind: 'infer'})

    // #then both claims are read, and the wrong one fails the run
    expect(result).toEqual({
      passed: false,
      reason: 'not-delivered',
      targets: [
        {kind: 'issue-comment', result: 'verified'},
        {kind: 'issue-comment', result: 'not-delivered'},
      ],
    })
    expect(client.getComment).toHaveBeenCalledTimes(2)
  })

  it('fails a review comment whose PR differs from the URL number', async () => {
    await writeReceipt([`${BASE}/pull/7#discussion_r987`])
    const client = createClient()
    client.getReviewComment.mockResolvedValue({
      data: {pull_request_url: `https://api.github.com/repos/${REPOSITORY}/pulls/8`, ...comment(VIEWER, DURING_RUN)},
    })

    expect(await check(client, {kind: 'infer'})).toMatchObject({passed: false, reason: 'not-delivered'})
  })

  it.each([
    ['another login', comment('someone', DURING_RUN)],
    ['before the run', comment(VIEWER, A_SECOND_EARLIER)],
  ])('fails a listed comment written by %s', async (_label, written) => {
    await writeReceipt([`${BASE}/issues/12#issuecomment-345`])
    const client = createClient()
    client.getComment.mockResolvedValue({
      data: {
        issue_url: `https://api.github.com/repos/${REPOSITORY}/issues/12`,
        html_url: `${BASE}/issues/12#issuecomment-345`,
        ...written,
      },
    })

    expect(await check(client, {kind: 'infer'})).toMatchObject({passed: false, reason: 'not-delivered'})
  })

  it('treats a missing comment (404) as not-delivered', async () => {
    await writeReceipt([`${BASE}/issues/12#issuecomment-345`])
    const client = createClient()
    client.getComment.mockRejectedValue(httpError(404))

    expect(await check(client, {kind: 'infer'})).toMatchObject({passed: false, reason: 'not-delivered'})
  })

  it('treats one failed read as unverifiable for that target, and ranks it above not-delivered', async () => {
    await writeReceipt([`${BASE}/issues/12#issuecomment-345`, `${BASE}/pull/7#discussion_r987`, `${BASE}/pull/20`])
    const client = createClient()
    client.getComment.mockRejectedValue(httpError(500))
    client.getReviewComment.mockResolvedValue({
      data: {pull_request_url: `https://api.github.com/repos/${REPOSITORY}/pulls/7`, ...comment('someone', DURING_RUN)},
    })
    client.getPull.mockResolvedValue({data: {user: {login: VIEWER}, created_at: DURING_RUN}})

    const result = await check(client, {kind: 'infer'})

    expect(result).toEqual({
      passed: false,
      reason: 'unverifiable',
      targets: [
        {kind: 'issue-comment', result: 'unverifiable'},
        {kind: 'review-comment', result: 'not-delivered'},
        {kind: 'pull', result: 'verified'},
      ],
    })
  })

  it('fails every target as unverifiable when the identity cannot be resolved', async () => {
    await writeReceipt([`${BASE}/issues/12#issuecomment-345`, `${BASE}/issues/9`])
    const client = createClient({viewer: httpError(403)})

    const result = await check(client, {kind: 'infer'})

    expect(result).toMatchObject({passed: false, reason: 'unverifiable'})
    expect(result.targets.map(target => target.result)).toEqual(['unverifiable', 'unverifiable'])
    expect(client.getComment).not.toHaveBeenCalled()
  })
})

describe('an invalid receipt', () => {
  it.each([
    ['is missing', async (): Promise<void> => undefined, 'not-delivered'],
    ['is empty', async () => fs.writeFile(receiptPath, '[]'), 'not-delivered'],
    ['is not JSON', async () => fs.writeFile(receiptPath, 'oops'), 'not-delivered'],
    [
      'lists another repository (AE3)',
      async () => writeReceipt([`${BASE}/issues/1#issuecomment-2`, 'https://github.com/fro-bot/other/issues/1']),
      'wrong-target',
    ],
    ['lists a query string', async () => writeReceipt([`${BASE}/issues/1?x=1`]), 'wrong-target'],
  ] as const)('makes zero API calls, viewer included, when it %s', async (_label, arrange, reason) => {
    // #given
    await arrange()
    const client = createClient({viewer: VIEWER})

    // #when
    const result = await check(client, {kind: 'infer'})

    // #then
    expect(result).toMatchObject({passed: false, reason})
    expectNoApiCalls(client)
  })

  it('is not-delivered, with no API call, when the run has no receipt path', async () => {
    const client = createClient()

    const result = await check(client, {kind: 'infer'}, {receiptPath: null})

    expect(result).toMatchObject({passed: false, reason: 'not-delivered'})
    expectNoApiCalls(client)
  })
})

describe('the shared deadline', () => {
  it('is unverifiable, not not-delivered, when it expires while paging', async () => {
    // #given a target with endless full pages, each taking longer than the budget allows
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']})
    const filler = Array.from({length: 100}, () => comment('someone', DURING_RUN))
    const client = createClient()
    client.listComments.mockImplementation(
      async () => new Promise(resolve => setTimeout(() => resolve({data: filler}), 4_000)),
    )

    // #when
    const pending = check(client, {kind: 'comment', number: 3})
    await vi.advanceTimersByTimeAsync(DELIVERY_CHECK_TIMEOUT_MS + 1_000)
    const result = await pending

    // #then paging stopped at the budget and the answer is unproven
    expect(result).toMatchObject({passed: false, reason: 'unverifiable'})
    expect(client.listComments.mock.calls.length).toBeLessThanOrEqual(4)
  })

  it('does not reset after the identity resolves: later reads report unverifiable', async () => {
    // #given the identity lookup and each read take 6 s, none over the 15 s budget alone
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']})
    await writeReceipt([
      `${BASE}/issues/1#issuecomment-1`,
      `${BASE}/issues/2#issuecomment-2`,
      `${BASE}/issues/3#issuecomment-3`,
    ])
    const client = createClient()
    client.graphql.mockImplementation(
      async () => new Promise(resolve => setTimeout(() => resolve({viewer: {login: VIEWER}}), 6_000)),
    )
    client.getComment.mockImplementation(
      async (request: {comment_id: number}) =>
        new Promise(resolve =>
          setTimeout(
            () =>
              resolve({
                data: {
                  issue_url: `https://api.github.com/repos/${REPOSITORY}/issues/${request.comment_id}`,
                  html_url: `${BASE}/issues/${request.comment_id}#issuecomment-${request.comment_id}`,
                  ...comment(VIEWER, DURING_RUN),
                },
              }),
            6_000,
          ),
        ),
    )

    // #when
    const pending = check(client, {kind: 'infer'})
    // The receipt is read from disk first; the deadline starts once the identity lookup does.
    while (client.graphql.mock.calls.length === 0) await new Promise(resolve => setImmediate(resolve))
    await vi.advanceTimersByTimeAsync(40_000)
    const result = await pending

    // #then the first read (done at 12 s) verifies; the second hits the one deadline at 15 s; the third never starts
    expect(result).toEqual({
      passed: false,
      reason: 'unverifiable',
      targets: [
        {kind: 'issue-comment', result: 'verified'},
        {kind: 'issue-comment', result: 'unverifiable'},
        {kind: 'issue-comment', result: 'unverifiable'},
      ],
    })
    expect(client.getComment).toHaveBeenCalledTimes(2)
  })
})
