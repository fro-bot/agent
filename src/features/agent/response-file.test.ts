import type {AgentContext, ResponseSurface, TriggerContext} from '@fro-bot/runtime'
import type {Octokit} from '../../services/github/types.js'
import type {TriggerResultProcess} from '../triggers/types.js'
import {mkdir, mkdtemp, rm, symlink, writeFile} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {createMockLogger} from '../../shared/test-helpers.js'
import {inspectResponseFile, resolveResponseSurface} from './response-file.js'
import {runResponsePost} from './response-post.js'

// GitHub, the head and the guard all say yes, so what delivery refuses here it refuses for what is in the file.
vi.mock('../comments/writer.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../comments/writer.js')>()),
  postComment: vi.fn(async () => ({commentId: 1, created: true, updated: false, url: ''})),
}))
vi.mock('../reviews/review-guards.js', () => ({
  checkForkOrSelfGuard: vi.fn(async () => ({allowed: true, selfAuthored: false})),
  submitReviewWithHeadGuard: vi.fn(async () => ({submitted: true})),
}))
vi.mock('../reviews/reviewed-head.js', () => ({resolveReviewedHeadSha: vi.fn(() => 'head-sha')}))

function makeAgentContext(issueType: AgentContext['issueType']): Pick<AgentContext, 'issueType'> {
  return {issueType}
}

type TriggerAuthor = NonNullable<TriggerContext['author']>

function makeTriggerContext(
  eventType: TriggerContext['eventType'],
  options: {
    readonly author?: Partial<TriggerAuthor> & {readonly association?: TriggerAuthor['association'] | undefined}
    readonly hasMention?: TriggerContext['hasMention'] | undefined
  } = {},
): Pick<TriggerContext, 'eventType'> & typeof options {
  return {eventType, ...options}
}

describe('resolveResponseSurface', () => {
  it('keeps pull_request triggers on the review-required surface', () => {
    // #given a pull request trigger for a pull request
    // #when the response surface is resolved
    const surface = resolveResponseSurface(makeAgentContext('pr'), makeTriggerContext('pull_request'))

    // #then the existing required-review behavior is unchanged
    expect(surface).toBe('pr-review')
  })

  it('uses the review-permitted surface for an authorized issue_comment mention on a pull request', () => {
    // #given an issue_comment trigger from a non-bot member targeting a pull request
    const triggerContext = makeTriggerContext('issue_comment', {
      author: {login: 'member', association: 'MEMBER', isBot: false},
      hasMention: true,
    })

    // #when the response surface is resolved
    const surface = resolveResponseSurface(makeAgentContext('pr'), triggerContext)

    // #then a verdict is permitted without making it mandatory
    expect(surface).toBe('pr-review-permitted')
  })

  it('keeps contributor comments on the comment surface', () => {
    // #given an issue_comment mention from an unauthorized contributor
    const triggerContext = makeTriggerContext('issue_comment', {
      author: {login: 'contributor', association: 'CONTRIBUTOR', isBot: false},
      hasMention: true,
    })

    // #when the response surface is resolved
    const surface = resolveResponseSurface(makeAgentContext('pr'), triggerContext)

    // #then review authority is not granted
    expect(surface).toBe('pr-comment')
  })

  it('keeps bot-authored mentions on the comment surface', () => {
    // #given an issue_comment mention from a bot with an allowed association
    const triggerContext = makeTriggerContext('issue_comment', {
      author: {login: 'automation[bot]', association: 'MEMBER', isBot: true},
      hasMention: true,
    })

    // #when the response surface is resolved
    const surface = resolveResponseSurface(makeAgentContext('pr'), triggerContext)

    // #then review authority is not granted
    expect(surface).toBe('pr-comment')
  })

  it('keeps non-mention comments on the comment surface', () => {
    // #given an authorized non-bot author whose comment does not mention the bot
    const triggerContext = makeTriggerContext('issue_comment', {
      author: {login: 'member', association: 'MEMBER', isBot: false},
      hasMention: false,
    })

    // #when the response surface is resolved
    const surface = resolveResponseSurface(makeAgentContext('pr'), triggerContext)

    // #then review authority is not granted
    expect(surface).toBe('pr-comment')
  })

  it('fails closed when the comment author association is missing or undefined', () => {
    // #given an authorized-looking non-bot mention without an association
    const missingAssociation = makeTriggerContext('issue_comment', {
      author: {login: 'member', isBot: false},
      hasMention: true,
    })
    const undefinedAssociation = makeTriggerContext('issue_comment', {
      author: {login: 'member', association: undefined, isBot: false},
      hasMention: true,
    })

    // #when the response surface is resolved for either malformed context
    const missingSurface = resolveResponseSurface(makeAgentContext('pr'), missingAssociation)
    const undefinedSurface = resolveResponseSurface(makeAgentContext('pr'), undefinedAssociation)

    // #then neither context grants review authority
    expect(missingSurface).toBe('pr-comment')
    expect(undefinedSurface).toBe('pr-comment')
  })

  it('fails closed when the mention field is missing or undefined', () => {
    // #given an authorized non-bot comment with no usable mention signal
    const missingMention = makeTriggerContext('issue_comment', {
      author: {login: 'member', association: 'MEMBER', isBot: false},
    })
    const undefinedMention = makeTriggerContext('issue_comment', {
      author: {login: 'member', association: 'MEMBER', isBot: false},
      hasMention: undefined,
    })

    // #when the response surface is resolved for either malformed context
    const missingSurface = resolveResponseSurface(makeAgentContext('pr'), missingMention)
    const undefinedSurface = resolveResponseSurface(makeAgentContext('pr'), undefinedMention)

    // #then neither context grants review authority
    expect(missingSurface).toBe('pr-comment')
    expect(undefinedSurface).toBe('pr-comment')
  })

  it('keeps issue_comment triggers on issues as comment-only', () => {
    // #given an issue_comment trigger targeting an issue
    // #when the response surface is resolved
    const surface = resolveResponseSurface(makeAgentContext('issue'), makeTriggerContext('issue_comment'))

    // #then the response remains a comment
    expect(surface).toBe('issue-comment')
  })

  it('does not promote pull_request_review_comment triggers to reviews', () => {
    // #given an inline review comment trigger on a pull request
    // #when the response surface is resolved
    const surface = resolveResponseSurface(makeAgentContext('pr'), makeTriggerContext('pull_request_review_comment'))

    // #then inline review comments remain comment-only
    expect(surface).toBe('pr-comment')
  })

  it('selects the discussion surface for discussion_comment triggers, whatever the issue type', () => {
    // #given a discussion comment trigger, whose agent context carries no issue type
    // #when the response surface is resolved
    const surface = resolveResponseSurface(makeAgentContext(null), makeTriggerContext('discussion_comment'))

    // #then the reply is routed to the discussion, not to an issue
    expect(surface).toBe('discussion-comment')
  })

  it('keeps an authorized discussion mention on the comment-only discussion surface', () => {
    // #given an authorized, non-bot discussion mention
    const triggerContext = makeTriggerContext('discussion_comment', {
      author: {login: 'member', association: 'MEMBER', isBot: false},
      hasMention: true,
    })

    // #when the response surface is resolved
    const surface = resolveResponseSurface(makeAgentContext(null), triggerContext)

    // #then no review authority is granted
    expect(surface).toBe('discussion-comment')
  })
})

/** The routing context each surface comes from, so delivery derives the surface the gate is given. */
const ROUTES: Record<'pr-comment' | 'pr-review' | 'pr-review-permitted', Parameters<typeof makeTriggerContext>> = {
  'pr-comment': ['issue_comment', {hasMention: false}],
  'pr-review': ['pull_request', {}],
  'pr-review-permitted': [
    'issue_comment',
    {author: {login: 'member', association: 'MEMBER', isBot: false}, hasMention: true},
  ],
}

const answer = (verdict: string): string => `---\nverdict: ${verdict}\n---\nLooks good.\n`

/** What is on disk when the attempt ends: file contents, or a link that no-follow reads refuse. */
type OnDisk = string | {readonly linkTo: 'valid' | 'outsideDirectory'} | undefined

const NONCE = 'run-nonce-1f0c'

describe('the overflow gate and delivery judge a response file the same way', () => {
  let root: string
  let primary: string
  let workspace: string

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'response-gate-'))
    workspace = path.join(root, 'workspace')
    primary = path.join(root, 'runner', `${NONCE}.md`)
    await mkdir(path.join(root, 'runner'), {recursive: true})
    await mkdir(path.join(root, 'outside'), {recursive: true})
    await mkdir(path.join(workspace, 'fallback'), {recursive: true})
    await writeFile(path.join(root, 'outside', `${NONCE}.md`), 'Planted.\n')
    vi.stubEnv('GITHUB_WORKSPACE', workspace)
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await rm(root, {recursive: true, force: true})
  })

  async function place(file: string, content: OnDisk): Promise<void> {
    if (content === undefined) return
    if (typeof content === 'string') {
      await writeFile(file, content)
    } else if (content.linkTo === 'valid') {
      await symlink(path.join(root, 'outside', `${NONCE}.md`), file)
    } else {
      // The directory holding the file is a link that leads out of the workspace.
      await rm(path.dirname(file), {recursive: true, force: true})
      await symlink(path.join(root, 'outside'), path.dirname(file))
    }
  }

  it.each<{
    readonly name: string
    readonly surface: keyof typeof ROUTES
    readonly primary?: OnDisk
    readonly fallback?: OnDisk
    readonly gate: 'present' | 'absent' | 'unknown'
    readonly delivery: 'posts' | 'file-read-failed' | 'parse-failed' | 'missing-verdict'
  }>([
    {
      name: 'a review with its verdict',
      surface: 'pr-review',
      primary: answer('approve'),
      gate: 'present',
      delivery: 'posts',
    },
    {
      name: 'prose alone where a verdict is optional',
      surface: 'pr-review-permitted',
      primary: 'Looks good.\n',
      gate: 'present',
      delivery: 'posts',
    },
    {
      name: 'prose alone where a verdict is required',
      surface: 'pr-review',
      primary: 'Looks good.\n',
      gate: 'absent',
      delivery: 'missing-verdict',
    },
    {
      name: 'prose alone at a fallback path, verdict required',
      surface: 'pr-review',
      fallback: 'Looks good.\n',
      gate: 'absent',
      delivery: 'missing-verdict',
    },
    {
      name: 'a verdict on a comment surface',
      surface: 'pr-comment',
      primary: answer('approve'),
      gate: 'present',
      delivery: 'posts',
    },
    {
      name: 'a verdict that is not one, where optional',
      surface: 'pr-review-permitted',
      primary: answer('maybe'),
      gate: 'present',
      delivery: 'posts',
    },
    {
      name: 'a response only at a fallback path',
      surface: 'pr-comment',
      fallback: 'Looks good.\n',
      gate: 'present',
      delivery: 'posts',
    },
    {
      name: 'a malformed verdict on a comment surface',
      surface: 'pr-comment',
      primary: answer('maybe'),
      gate: 'absent',
      delivery: 'parse-failed',
    },
    {
      name: 'a malformed verdict where one is required',
      surface: 'pr-review',
      primary: answer('maybe'),
      gate: 'absent',
      delivery: 'parse-failed',
    },
    {name: 'an empty file', surface: 'pr-comment', primary: '', gate: 'absent', delivery: 'parse-failed'},
    {name: 'no file anywhere', surface: 'pr-comment', gate: 'absent', delivery: 'file-read-failed'},
    {
      name: 'an unreadable primary file, with a good fallback',
      surface: 'pr-comment',
      primary: {linkTo: 'valid'},
      fallback: 'Looks good.\n',
      gate: 'unknown',
      delivery: 'file-read-failed',
    },
    {
      name: 'an unreadable fallback',
      surface: 'pr-comment',
      fallback: {linkTo: 'valid'},
      gate: 'unknown',
      delivery: 'file-read-failed',
    },
    {
      name: 'a fallback path that leads outside the workspace',
      surface: 'pr-comment',
      fallback: {linkTo: 'outsideDirectory'},
      gate: 'unknown',
      delivery: 'file-read-failed',
    },
  ])('$name', async row => {
    // #given
    const fallbackPath = path.join(workspace, 'fallback', `${NONCE}.md`)
    await place(primary, row.primary)
    await place(fallbackPath, row.fallback)
    const candidates = {expectedPath: primary, fallbackPaths: [fallbackPath]}
    const context = makeTriggerContext(...ROUTES[row.surface])
    const agentContext = makeAgentContext('pr') as AgentContext
    const surface: ResponseSurface = resolveResponseSurface(agentContext, context)
    expect(surface).toBe(row.surface)

    // #when
    const gateLogger = createMockLogger()
    const gate = await inspectResponseFile(primary, surface, gateLogger, candidates)
    const delivery = await runResponsePost(
      {
        octokit: {} as Octokit,
        agentContext: {...agentContext, repo: 'owner/repo', issueNumber: 7},
        triggerResult: {shouldProcess: true, context} as TriggerResultProcess,
        botLogin: 'fro-bot',
        responseFilePath: primary,
        responseFilePathCandidates: candidates,
      },
      createMockLogger(),
    )

    // #then, with no warning of the gate's naming the run's file
    expect(JSON.stringify(vi.mocked(gateLogger.warning).mock.calls)).not.toContain(NONCE)
    expect({gate, delivery: delivery.delivered ? 'posts' : delivery.reason}).toEqual({
      gate: row.gate,
      delivery: row.delivery,
    })
  })
})
