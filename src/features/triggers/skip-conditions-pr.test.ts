import type {Logger} from '../../shared/logger.js'
import type {TriggerConfig, TriggerContext} from './types.js'
import {beforeEach, describe, expect, it} from 'vitest'
import {createMockLogger} from '../../shared/test-helpers.js'
import {routeEvent} from './router.js'
import {checkPullRequestSkipConditions} from './skip-conditions-pr.js'
import {createMockGitHubContext} from './test-helpers.js'
import {DEFAULT_TRIGGER_CONFIG} from './types.js'

describe('pull_request ready_for_review routing', () => {
  let logger: Logger

  beforeEach(() => {
    logger = createMockLogger()
  })

  it('routes pull_request.ready_for_review event', () => {
    // #given a pull_request.ready_for_review event from an authorized author
    const payload = {
      action: 'ready_for_review',
      pull_request: {
        head: {sha: 'event-head-sha'},
        number: 99,
        title: 'feat: finish implementation',
        body: 'This PR is now ready for review',
        locked: false,
        draft: false,
        author_association: 'MEMBER',
        requested_reviewers: [{login: 'fro-bot[bot]', type: 'Bot'}],
        requested_teams: [],
      },
      sender: {login: 'contributor'},
    }
    const ghContext = createMockGitHubContext('pull_request', payload)

    // #when routing the event
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot'})

    // #then it should process
    expect(result.shouldProcess).toBe(true)
    expect(result.context.eventType).toBe('pull_request')
    expect(result.context.action).toBe('ready_for_review')
  })

  it('skips pull_request.ready_for_review event when bot is not requested reviewer', () => {
    // #given a pull_request.ready_for_review event where bot is not in requested reviewers
    const payload = {
      action: 'ready_for_review',
      pull_request: {
        head: {sha: 'event-head-sha'},
        number: 100,
        title: 'feat: ready but reviewer is someone else',
        body: 'Ready for review',
        locked: false,
        draft: false,
        author_association: 'MEMBER',
        requested_reviewers: [{login: 'someone-else', type: 'User'}],
        requested_teams: [],
      },
      sender: {login: 'contributor'},
    }
    const ghContext = createMockGitHubContext('pull_request', payload)

    // #when routing the event
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot'})

    // #then it should skip
    expect(result.shouldProcess).toBe(false)
    expect(result.shouldProcess === false && result.skipReason).toBe('bot_not_requested')
  })

  it('routes pull_request.review_requested event when bot is requested', () => {
    // #given a pull_request.review_requested event where bot is requested reviewer
    const payload = {
      action: 'review_requested',
      requested_reviewer: {login: 'fro-bot[bot]', type: 'Bot'},
      pull_request: {
        head: {sha: 'event-head-sha'},
        number: 101,
        title: 'feat: request bot review',
        body: 'Please review',
        locked: false,
        draft: false,
        author_association: 'MEMBER',
        requested_reviewers: [{login: 'fro-bot[bot]', type: 'Bot'}],
        requested_teams: [],
      },
      sender: {login: 'contributor'},
    }
    const ghContext = createMockGitHubContext('pull_request', payload)

    // #when routing the event
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot'})

    // #then it should process
    expect(result.shouldProcess).toBe(true)
    expect(result.context.action).toBe('review_requested')
    expect(result.context.isBotReviewRequested).toBe(true)
    expect(result.context.target?.requestedReviewerLogin).toBe('fro-bot[bot]')
  })

  it('skips pull_request.review_requested event when different reviewer is requested', () => {
    // #given a pull_request.review_requested event for another reviewer
    const payload = {
      action: 'review_requested',
      requested_reviewer: {login: 'other-user', type: 'User'},
      pull_request: {
        head: {sha: 'event-head-sha'},
        number: 102,
        title: 'feat: request another review',
        body: 'Please review',
        locked: false,
        draft: false,
        author_association: 'MEMBER',
        requested_reviewers: [{login: 'other-user', type: 'User'}],
        requested_teams: [],
      },
      sender: {login: 'contributor'},
    }
    const ghContext = createMockGitHubContext('pull_request', payload)

    // #when routing the event
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot'})

    // #then it should skip
    expect(result.shouldProcess).toBe(false)
    expect(result.shouldProcess === false && result.skipReason).toBe('bot_not_requested')
  })

  it('routes pull_request.review_requested event when botLogin is null', () => {
    // #given a pull_request.review_requested event and bot login not configured
    const payload = {
      action: 'review_requested',
      requested_reviewer: {login: 'other-user', type: 'User'},
      pull_request: {
        head: {sha: 'event-head-sha'},
        number: 103,
        title: 'feat: generic review request',
        body: 'Please review',
        locked: false,
        draft: false,
        author_association: 'MEMBER',
        requested_reviewers: [{login: 'other-user', type: 'User'}],
        requested_teams: [],
      },
      sender: {login: 'contributor'},
    }
    const ghContext = createMockGitHubContext('pull_request', payload)

    // #when routing the event
    const result = routeEvent(ghContext, logger, {botLogin: null})

    // #then it should process (assignment gating disabled)
    expect(result.shouldProcess).toBe(true)
  })

  it('skips pull_request.review_requested event when a team is requested (not an individual)', () => {
    // #given a pull_request.review_requested event where a team (not individual) is the reviewer
    const payload = {
      action: 'review_requested',
      requested_team: {name: 'Platform Team', slug: 'platform-team'},
      pull_request: {
        head: {sha: 'event-head-sha'},
        number: 105,
        title: 'feat: team review',
        body: 'Please review',
        locked: false,
        draft: false,
        author_association: 'MEMBER',
        requested_reviewers: [],
        requested_teams: [{name: 'Platform Team', slug: 'platform-team'}],
      },
      sender: {login: 'contributor'},
    }
    const ghContext = createMockGitHubContext('pull_request', payload)

    // #when routing the event
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot'})

    // #then it should skip because a team was requested, not the bot individually
    expect(result.shouldProcess).toBe(false)
    expect(result.shouldProcess === false && result.skipReason).toBe('bot_not_requested')
  })

  it('routes pull_request.review_requested when authorized sender triggers review for bot-authored PR', () => {
    // #given a review request from a maintainer (resolved via API) for a bot-authored PR
    const payload = {
      action: 'review_requested',
      requested_reviewer: {login: 'fro-bot[bot]', type: 'Bot'},
      pull_request: {
        head: {sha: 'event-head-sha'},
        number: 106,
        title: 'chore: renovate dependency updates',
        body: 'Automated dependency update',
        locked: false,
        draft: false,
        author_association: 'NONE',
        requested_reviewers: [{login: 'fro-bot[bot]', type: 'Bot'}],
        requested_teams: [],
      },
      sender: {login: 'repo-maintainer'},
    }
    const ghContext = createMockGitHubContext('pull_request', payload)

    // #when routing with resolved sender association (Rule 2)
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot', senderAssociation: 'MEMBER'})

    // #then it should process — sender's MEMBER association overrides PR author's NONE
    expect(result.shouldProcess).toBe(true)
    expect(result.context.action).toBe('review_requested')
    expect(result.context.isBotReviewRequested).toBe(true)
  })

  it('processes review_requested from bot sender when PR author is authorized', () => {
    // #given a review request triggered by a bot (auto-assign action)
    // on a PR authored by an authorized user (MEMBER)
    const payload = {
      action: 'review_requested',
      requested_reviewer: {login: 'fro-bot[bot]', type: 'Bot'},
      pull_request: {
        head: {sha: 'event-head-sha'},
        number: 107,
        title: 'feat: request from bot account',
        body: 'Please review',
        locked: false,
        draft: false,
        author_association: 'MEMBER',
        requested_reviewers: [{login: 'fro-bot[bot]', type: 'Bot'}],
        requested_teams: [],
      },
      sender: {login: 'bfra-me[bot]'},
    }
    const ghContext = createMockGitHubContext('pull_request', payload)

    // #when routing the event
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot'})

    // #then it should process — bot sender check is skipped for review_requested
    // and the PR author's MEMBER association is authorized
    expect(result.shouldProcess).toBe(true)
    expect(result.context.action).toBe('review_requested')
  })

  it('blocks review_requested from bot sender when PR author is unauthorized and no senderAssociation', () => {
    // #given a review request triggered by a bot on a PR with unauthorized author
    // and no sender association resolved (API failure or bot sender)
    const payload = {
      action: 'review_requested',
      requested_reviewer: {login: 'fro-bot[bot]', type: 'Bot'},
      pull_request: {
        head: {sha: 'event-head-sha'},
        number: 108,
        title: 'chore: automated update',
        body: 'Bot-created PR',
        locked: false,
        draft: false,
        author_association: 'NONE',
        requested_reviewers: [{login: 'fro-bot[bot]', type: 'Bot'}],
        requested_teams: [],
      },
      sender: {login: 'some-bot[bot]'},
    }
    const ghContext = createMockGitHubContext('pull_request', payload)

    // #when routing the event
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot'})

    // #then it should block — no permissive fallback, unauthorized author blocks
    expect(result.shouldProcess).toBe(false)
    expect(result.shouldProcess === false && result.skipReason).toBe('unauthorized_author')
  })

  it('still blocks bot sender for non-review actions (opened)', () => {
    // #given a PR opened by a bot
    const payload = {
      action: 'opened',
      pull_request: {
        head: {sha: 'event-head-sha'},
        number: 109,
        title: 'chore: automated PR',
        body: 'Bot-created',
        locked: false,
        draft: false,
        author_association: 'MEMBER',
        requested_reviewers: [],
        requested_teams: [],
      },
      sender: {login: 'dependabot[bot]'},
    }
    const ghContext = createMockGitHubContext('pull_request', payload)

    // #when routing the event
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot'})

    // #then it should skip — bot sender check still applies for opened
    expect(result.shouldProcess).toBe(false)
    expect(result.shouldProcess === false && result.skipReason).toBe('self_comment')
  })

  it('blocks review_requested when PR author is unauthorized and no senderAssociation override', () => {
    // #given a review_requested event where the PR author has NONE association
    // and no senderAssociation was resolved (API failure)
    const payload = {
      action: 'review_requested',
      requested_reviewer: {login: 'fro-bot[bot]', type: 'Bot'},
      pull_request: {
        head: {sha: 'event-head-sha'},
        number: 108,
        title: 'chore: dependency update',
        body: 'Automated update',
        locked: false,
        draft: false,
        author_association: 'NONE',
        requested_reviewers: [{login: 'fro-bot[bot]', type: 'Bot'}],
        requested_teams: [],
      },
      sender: {login: 'trusted-maintainer'},
    }
    const ghContext = createMockGitHubContext('pull_request', payload)

    // #when routing without senderAssociation (API lookup failed)
    const result = routeEvent(ghContext, logger, {
      botLogin: 'fro-bot',
      allowedAssociations: ['OWNER', 'MEMBER', 'COLLABORATOR'],
    })

    // #then it should block — association gating applies to all actions
    expect(result.shouldProcess).toBe(false)
    expect(result.shouldProcess === false && result.skipReason).toBe('unauthorized_author')
  })

  it('processes ready_for_review from bot sender when PR author is authorized', () => {
    // #given a ready_for_review event triggered by a bot (auto-assign action)
    // on a PR authored by an authorized user (MEMBER)
    const payload = {
      action: 'ready_for_review',
      pull_request: {
        head: {sha: 'event-head-sha'},
        number: 110,
        title: 'feat: bot marks PR ready',
        body: 'Ready for review',
        locked: false,
        draft: false,
        author_association: 'MEMBER',
        requested_reviewers: [{login: 'fro-bot[bot]', type: 'Bot'}],
        requested_teams: [],
      },
      sender: {login: 'bfra-me[bot]'},
    }
    const ghContext = createMockGitHubContext('pull_request', payload)

    // #when routing the event
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot'})

    // #then it should process — bot sender check skipped for ready_for_review
    // and the PR author's MEMBER association is authorized (Rule 1)
    expect(result.shouldProcess).toBe(true)
    expect(result.context.action).toBe('ready_for_review')
  })

  it('blocks ready_for_review on bot-authored PR when senderAssociation is not resolved', () => {
    // #given a ready_for_review event on a Copilot-authored PR (CONTRIBUTOR)
    // without sender association resolution (API failure scenario)
    const payload = {
      action: 'ready_for_review',
      pull_request: {
        head: {sha: 'event-head-sha'},
        number: 22,
        title: 'fix: SPA routing on GitHub Pages',
        body: 'Automated fix',
        locked: false,
        draft: false,
        author_association: 'CONTRIBUTOR',
        requested_reviewers: [{login: 'fro-bot', type: 'User'}],
        requested_teams: [],
      },
      sender: {login: 'marcusrbrown'},
    }
    const ghContext = createMockGitHubContext('pull_request', payload)

    // #when routing without sender association (API failed)
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot'})

    // #then it should block — association gating applies to all actions,
    // no permissive fallback for any action
    expect(result.shouldProcess).toBe(false)
    expect(result.shouldProcess === false && result.skipReason).toBe('unauthorized_author')
  })

  it('processes ready_for_review on bot-authored PR with senderAssociation override', () => {
    // #given a ready_for_review event where the sender's association was resolved via API
    const payload = {
      action: 'ready_for_review',
      pull_request: {
        head: {sha: 'event-head-sha'},
        number: 22,
        title: 'fix: SPA routing on GitHub Pages',
        body: 'Automated fix',
        locked: false,
        draft: false,
        author_association: 'CONTRIBUTOR',
        requested_reviewers: [{login: 'fro-bot', type: 'User'}],
        requested_teams: [],
      },
      sender: {login: 'marcusrbrown'},
    }
    const ghContext = createMockGitHubContext('pull_request', payload)

    // #when routing with resolved sender association
    const result = routeEvent(ghContext, logger, {
      botLogin: 'fro-bot',
      senderAssociation: 'OWNER',
    })

    // #then it should process and the author association should be overridden
    expect(result.shouldProcess).toBe(true)
    expect(result.context.author?.association).toBe('OWNER')
  })
})

function readyPayload(options: {
  readonly action?: string
  readonly prAuthor: string
  readonly sender: string
  readonly draft?: boolean
  readonly locked?: boolean
  readonly requestedReviewers?: readonly {login: string; type: string}[]
}): Record<string, unknown> {
  return {
    action: options.action ?? 'ready_for_review',
    pull_request: {
      head: {sha: 'event-head-sha'},
      number: 2499,
      title: 'feat: drafted by the bot',
      body: 'Ready for review',
      locked: options.locked ?? false,
      draft: options.draft ?? false,
      user: {login: options.prAuthor},
      author_association: 'MEMBER',
      requested_reviewers: options.requestedReviewers ?? [],
      requested_teams: [],
    },
    sender: {login: options.sender},
  }
}

describe('self-authored PR marked ready for review', () => {
  let logger: Logger

  beforeEach(() => {
    logger = createMockLogger()
  })

  // A PAT for the fro-bot User resolves botLogin 'fro-bot' via GET /user; routing marks it verified.
  const verifiedPat = {botLogin: 'fro-bot', botLoginVerified: true, senderAssociation: 'OWNER'} as const

  it('processes ready_for_review on a PR authored by the verified bot account (PAT User)', () => {
    // #given a PR the bot's User account opened as a draft, marked ready by a maintainer (the bot cannot request itself)
    const ghContext = createMockGitHubContext(
      'pull_request',
      readyPayload({prAuthor: 'fro-bot', sender: 'marcusrbrown'}),
    )

    // #when routing the event
    const result = routeEvent(ghContext, logger, verifiedPat)

    // #then the bot_not_requested gate is waived and the PR is reviewed
    expect(result.shouldProcess).toBe(true)
    expect(result.context.target?.authorLogin).toBe('fro-bot')
  })

  it('processes ready_for_review when a verified App bot login authored the PR', () => {
    // #given an App installation whose resolved bot login and the PR author are both '<app>[bot]'
    const ghContext = createMockGitHubContext(
      'pull_request',
      readyPayload({prAuthor: 'release-helper[bot]', sender: 'marcusrbrown'}),
    )

    // #when routing the event
    const result = routeEvent(ghContext, logger, {...verifiedPat, botLogin: 'release-helper[bot]'})

    // #then the full-login match waives the gate
    expect(result.shouldProcess).toBe(true)
  })

  it('matches the full bot login case-insensitively', () => {
    // #given the PR author differs from the verified bot login by case only
    const ghContext = createMockGitHubContext(
      'pull_request',
      readyPayload({prAuthor: 'Fro-Bot', sender: 'marcusrbrown'}),
    )

    // #when routing the event
    const result = routeEvent(ghContext, logger, verifiedPat)

    // #then it is still the bot's own PR
    expect(result.shouldProcess).toBe(true)
  })

  it('does not treat a User and an App that share a login stem as the same account', () => {
    // #given the verified bot is the 'release-helper' User and an App named 'release-helper[bot]' authored the PR
    const userBot = {...verifiedPat, botLogin: 'release-helper'}
    const appAuthored = createMockGitHubContext(
      'pull_request',
      readyPayload({prAuthor: 'release-helper[bot]', sender: 'marcusrbrown'}),
    )
    // #and the verified bot is the App while the User 'release-helper' authored the PR
    const appBot = {...verifiedPat, botLogin: 'release-helper[bot]'}
    const userAuthored = createMockGitHubContext(
      'pull_request',
      readyPayload({prAuthor: 'release-helper', sender: 'marcusrbrown'}),
    )

    // #when routing both events
    const first = routeEvent(appAuthored, logger, userBot)
    const second = routeEvent(userAuthored, logger, appBot)

    // #then neither waives the gate
    expect(first.shouldProcess === false && first.skipReason).toBe('bot_not_requested')
    expect(second.shouldProcess === false && second.skipReason).toBe('bot_not_requested')
  })

  it('keeps requiring a review request when the bot identity was not resolved', () => {
    // #given GET /user failed, so botLogin is the fallback default and is not verified
    const ghContext = createMockGitHubContext(
      'pull_request',
      readyPayload({prAuthor: 'fro-bot[bot]', sender: 'marcusrbrown'}),
    )

    // #when routing with the unverified fallback login that equals the PR author
    const result = routeEvent(ghContext, logger, {
      botLogin: 'fro-bot[bot]',
      botLoginVerified: false,
      senderAssociation: 'OWNER',
    })

    // #then the waiver does not apply
    expect(result.shouldProcess === false && result.skipReason).toBe('bot_not_requested')
  })

  it("still skips when the bot marks another user's PR ready without a request", () => {
    // #given the bot is the sender but a human authored the PR
    const ghContext = createMockGitHubContext(
      'pull_request',
      readyPayload({prAuthor: 'contributor', sender: 'fro-bot'}),
    )

    // #when routing the event
    const result = routeEvent(ghContext, logger, verifiedPat)

    // #then the sender identity does not waive the gate
    expect(result.shouldProcess === false && result.skipReason).toBe('bot_not_requested')
  })

  it('still skips ready_for_review on a human-authored PR with no review request', () => {
    // #given a human-authored PR marked ready by its author
    const ghContext = createMockGitHubContext(
      'pull_request',
      readyPayload({prAuthor: 'contributor', sender: 'contributor'}),
    )

    // #when routing the event
    const result = routeEvent(ghContext, logger, verifiedPat)

    // #then it is skipped
    expect(result.shouldProcess === false && result.skipReason).toBe('bot_not_requested')
  })

  it('still skips review_requested on a bot-authored PR when the bot is not the requested reviewer', () => {
    // #given a review request for another user on a bot-authored PR
    const payload = {
      ...readyPayload({action: 'review_requested', prAuthor: 'fro-bot', sender: 'marcusrbrown'}),
      requested_reviewer: {login: 'someone-else', type: 'User'},
    }
    const ghContext = createMockGitHubContext('pull_request', payload)

    // #when routing the event
    const result = routeEvent(ghContext, logger, verifiedPat)

    // #then the waiver does not apply to review_requested
    expect(result.shouldProcess === false && result.skipReason).toBe('bot_not_requested')
  })

  it('still skips a bot-authored ready PR that is a draft', () => {
    // #given a bot-authored PR payload that still reports draft: true
    const ghContext = createMockGitHubContext(
      'pull_request',
      readyPayload({prAuthor: 'fro-bot', sender: 'marcusrbrown', draft: true}),
    )

    // #when routing the event
    const result = routeEvent(ghContext, logger, verifiedPat)

    // #then the draft gate still applies
    expect(result.shouldProcess === false && result.skipReason).toBe('draft_pr')
  })

  it('still skips a bot-authored ready PR that is locked', () => {
    // #given a locked bot-authored PR
    const ghContext = createMockGitHubContext(
      'pull_request',
      readyPayload({prAuthor: 'fro-bot', sender: 'marcusrbrown', locked: true}),
    )

    // #when routing the event
    const result = routeEvent(ghContext, logger, verifiedPat)

    // #then the lock gate still applies
    expect(result.shouldProcess === false && result.skipReason).toBe('issue_locked')
  })

  it('keeps the opt-out label and authorization gates on a bot-authored ready PR', () => {
    // #given a bot-authored PR that carries the opt-out label
    const payload = readyPayload({prAuthor: 'fro-bot', sender: 'marcusrbrown'})
    const labeled = {
      ...payload,
      pull_request: {...(payload.pull_request as Record<string, unknown>), labels: [{name: 'no-review'}]},
    }
    const ghContext = createMockGitHubContext('pull_request', labeled)

    // #when routing with an unauthorized sender association
    const unauthorized = routeEvent(ghContext, logger, {...verifiedPat, senderAssociation: 'NONE'})
    // #and with an authorized sender but the opt-out label configured
    const optedOut = routeEvent(ghContext, logger, {...verifiedPat, reviewSkipLabel: 'no-review'})

    // #then authorization and the opt-out label still skip it
    expect(unauthorized.shouldProcess === false && unauthorized.skipReason).toBe('unauthorized_author')
    expect(optedOut.shouldProcess === false && optedOut.skipReason).toBe('review_skip_label')
  })
})

function labeledPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: 'synchronize',
    pull_request: {
      head: {sha: 'event-head-sha'},
      number: 200,
      title: 'feat: work in progress',
      body: 'WIP, do not review yet',
      locked: false,
      draft: false,
      author_association: 'MEMBER',
      requested_reviewers: [],
      requested_teams: [],
      labels: [{name: 'skip-agent-review'}],
    },
    sender: {login: 'contributor'},
    ...overrides,
  }
}

describe('pull_request review-skip-label routing', () => {
  let logger: Logger

  beforeEach(() => {
    logger = createMockLogger()
  })

  it('skips a labeled PR on synchronize', () => {
    // #given a PR carrying the configured opt-out label
    const ghContext = createMockGitHubContext('pull_request', labeledPayload())

    // #when routing with the label configured
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot', reviewSkipLabel: 'skip-agent-review'})

    // #then it should skip with the review_skip_label reason
    expect(result.shouldProcess).toBe(false)
    expect(result.shouldProcess === false && result.skipReason).toBe('review_skip_label')
  })

  it('matches the label case-insensitively', () => {
    // #given a PR labeled 'skip-agent-review' and a config value with different casing
    const ghContext = createMockGitHubContext('pull_request', labeledPayload())

    // #when routing with a mixed-case config value
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot', reviewSkipLabel: 'Skip-Agent-Review'})

    // #then it should still skip
    expect(result.shouldProcess).toBe(false)
    expect(result.shouldProcess === false && result.skipReason).toBe('review_skip_label')
  })

  it('does not skip when the feature is disabled even if the label is present', () => {
    // #given a labeled PR but reviewSkipLabel disabled (null)
    const ghContext = createMockGitHubContext('pull_request', labeledPayload())

    // #when routing with the feature disabled
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot', reviewSkipLabel: null})

    // #then it should process normally
    expect(result.shouldProcess).toBe(true)
  })

  it('does not skip an unlabeled PR', () => {
    // #given a PR with no labels
    const payload = labeledPayload({
      pull_request: {
        ...(labeledPayload().pull_request as Record<string, unknown>),
        labels: [],
      },
    })
    const ghContext = createMockGitHubContext('pull_request', payload)

    // #when routing with the label configured
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot', reviewSkipLabel: 'skip-agent-review'})

    // #then it should process — behavior identical to pre-feature routing
    expect(result.shouldProcess).toBe(true)
  })

  it('does not skip when labels are empty or undefined on the target', () => {
    // #given a PR payload with no labels array at all
    const payload = labeledPayload({
      pull_request: {
        ...(labeledPayload().pull_request as Record<string, unknown>),
        labels: undefined,
      },
    })
    const ghContext = createMockGitHubContext('pull_request', payload)

    // #when routing with the label configured
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot', reviewSkipLabel: 'skip-agent-review'})

    // #then it should process — no match on missing labels
    expect(result.shouldProcess).toBe(true)
  })

  it('overrides the skip when the PR body mentions the bot', () => {
    // #given a labeled PR whose body mentions the bot (authorized mention)
    const payload = labeledPayload({
      pull_request: {
        ...(labeledPayload().pull_request as Record<string, unknown>),
        body: '@fro-bot please review anyway',
      },
    })
    const ghContext = createMockGitHubContext('pull_request', payload)

    // #when routing with the label configured
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot', reviewSkipLabel: 'skip-agent-review'})

    // #then the mention overrides the label skip
    expect(result.shouldProcess).toBe(true)
  })

  it('overrides the skip when review_requested names the bot', () => {
    // #given a labeled PR with a live review_requested action naming the bot
    const payload = labeledPayload({
      action: 'review_requested',
      requested_reviewer: {login: 'fro-bot[bot]', type: 'Bot'},
      pull_request: {
        ...(labeledPayload().pull_request as Record<string, unknown>),
        requested_reviewers: [{login: 'fro-bot[bot]', type: 'Bot'}],
      },
    })
    const ghContext = createMockGitHubContext('pull_request', payload)

    // #when routing with the label configured
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot', reviewSkipLabel: 'skip-agent-review'})

    // #then the live review request overrides the label skip
    expect(result.shouldProcess).toBe(true)
  })

  it('does not override the skip for ready_for_review even when the PR body mentions the bot', () => {
    // #given a labeled PR marked ready_for_review whose body mentions the bot and
    // whose bot review request is already satisfied (isBotReviewRequested true).
    // ready_for_review substitutes the sender's association into context.author,
    // so the body mention's authorship was never validated — it must not override.
    const payload = labeledPayload({
      action: 'ready_for_review',
      pull_request: {
        ...(labeledPayload().pull_request as Record<string, unknown>),
        body: '@fro-bot please review anyway',
        requested_reviewers: [{login: 'fro-bot[bot]', type: 'Bot'}],
      },
    })
    const ghContext = createMockGitHubContext('pull_request', payload)

    // #when routing with the label configured
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot', reviewSkipLabel: 'skip-agent-review'})

    // #then the mention does not override — the label skip still applies
    expect(result.shouldProcess).toBe(false)
    expect(result.shouldProcess === false && result.skipReason).toBe('review_skip_label')
  })

  it('still overrides the skip on synchronize when the PR body mentions the bot', () => {
    // #given a labeled PR on synchronize whose body mentions the bot — the
    // association here is the PR author's own, genuinely validated
    const payload = labeledPayload({
      action: 'synchronize',
      pull_request: {
        ...(labeledPayload().pull_request as Record<string, unknown>),
        body: '@fro-bot please review anyway',
      },
    })
    const ghContext = createMockGitHubContext('pull_request', payload)

    // #when routing with the label configured
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot', reviewSkipLabel: 'skip-agent-review'})

    // #then the mention overrides the label skip
    expect(result.shouldProcess).toBe(true)
  })

  it('does not override the skip for ready_for_review with a stale bot assignment', () => {
    // #given a labeled PR marked ready_for_review where the bot is already a
    // requested reviewer from an earlier event (stale assignment, not a live request)
    const payload = labeledPayload({
      action: 'ready_for_review',
      pull_request: {
        ...(labeledPayload().pull_request as Record<string, unknown>),
        requested_reviewers: [{login: 'fro-bot[bot]', type: 'Bot'}],
      },
    })
    const ghContext = createMockGitHubContext('pull_request', payload)

    // #when routing with the label configured
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot', reviewSkipLabel: 'skip-agent-review'})

    // #then ready_for_review is never an override — the label skip still applies
    expect(result.shouldProcess).toBe(false)
    expect(result.shouldProcess === false && result.skipReason).toBe('review_skip_label')
  })

  it('re-evaluates per event: label removed on a later synchronize runs normally', () => {
    // #given a later synchronize event where the label has since been removed
    const payload = labeledPayload({
      pull_request: {
        ...(labeledPayload().pull_request as Record<string, unknown>),
        labels: [],
      },
    })
    const ghContext = createMockGitHubContext('pull_request', payload)

    // #when routing the new event with the label configured
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot', reviewSkipLabel: 'skip-agent-review'})

    // #then it processes normally — no memory of the earlier skip
    expect(result.shouldProcess).toBe(true)
  })

  it('reports draft_pr before review_skip_label for a labeled draft PR', () => {
    // #given a labeled PR that is also a draft
    const payload = labeledPayload({
      action: 'opened',
      pull_request: {
        ...(labeledPayload().pull_request as Record<string, unknown>),
        draft: true,
      },
    })
    const ghContext = createMockGitHubContext('pull_request', payload)

    // #when routing with the label configured
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot', reviewSkipLabel: 'skip-agent-review'})

    // #then draft_pr takes precedence over review_skip_label
    expect(result.shouldProcess).toBe(false)
    expect(result.shouldProcess === false && result.skipReason).toBe('draft_pr')
  })

  it('reports issue_locked before review_skip_label for a labeled locked PR', () => {
    // #given a labeled PR that is also locked
    const payload = labeledPayload({
      pull_request: {
        ...(labeledPayload().pull_request as Record<string, unknown>),
        locked: true,
      },
    })
    const ghContext = createMockGitHubContext('pull_request', payload)

    // #when routing with the label configured
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot', reviewSkipLabel: 'skip-agent-review'})

    // #then issue_locked takes precedence over review_skip_label
    expect(result.shouldProcess).toBe(false)
    expect(result.shouldProcess === false && result.skipReason).toBe('issue_locked')
  })

  it('matches the label case-insensitively in the reverse direction', () => {
    // #given a config label in lowercase-hyphen form and a payload label with mixed casing
    const payload = labeledPayload({
      pull_request: {
        ...(labeledPayload().pull_request as Record<string, unknown>),
        labels: [{name: 'Skip-Agent-Review'}],
      },
    })
    const ghContext = createMockGitHubContext('pull_request', payload)

    // #when routing with a lowercase-hyphen config value
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot', reviewSkipLabel: 'skip-agent-review'})

    // #then it should still skip
    expect(result.shouldProcess).toBe(false)
    expect(result.shouldProcess === false && result.skipReason).toBe('review_skip_label')
  })

  it('skips when only one of several labels matches the configured opt-out label', () => {
    // #given a PR with multiple labels, only one of which is the opt-out label
    const payload = labeledPayload({
      pull_request: {
        ...(labeledPayload().pull_request as Record<string, unknown>),
        labels: [{name: 'needs-human-review'}, {name: 'skip-agent-review'}],
      },
    })
    const ghContext = createMockGitHubContext('pull_request', payload)

    // #when routing with the label configured
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot', reviewSkipLabel: 'skip-agent-review'})

    // #then it should skip
    expect(result.shouldProcess).toBe(false)
    expect(result.shouldProcess === false && result.skipReason).toBe('review_skip_label')
  })

  it('re-evaluates per event via routeEvent: labeled then unlabeled runs proves no skip memory', () => {
    // #given the same PR routed twice — first with the opt-out label present
    const firstPayload = labeledPayload()
    const firstContext = createMockGitHubContext('pull_request', firstPayload)

    // #when routing the first (labeled) event
    const firstResult = routeEvent(firstContext, logger, {botLogin: 'fro-bot', reviewSkipLabel: 'skip-agent-review'})

    // #then it should skip
    expect(firstResult.shouldProcess).toBe(false)
    expect(firstResult.shouldProcess === false && firstResult.skipReason).toBe('review_skip_label')

    // #given the same PR routed again with the label removed
    const secondPayload = labeledPayload({
      pull_request: {
        ...(labeledPayload().pull_request as Record<string, unknown>),
        labels: [],
      },
    })
    const secondContext = createMockGitHubContext('pull_request', secondPayload)

    // #when routing the second (unlabeled) event through the real router
    const secondResult = routeEvent(secondContext, logger, {botLogin: 'fro-bot', reviewSkipLabel: 'skip-agent-review'})

    // #then it should process — no memory of the earlier skip
    expect(secondResult.shouldProcess).toBe(true)
  })

  it('does not skip when target.labels is undefined on a direct call', () => {
    // #given a TriggerContext whose target has no labels field at all
    const context: TriggerContext = {
      eventType: 'pull_request',
      eventName: 'pull_request',
      repo: {owner: 'owner', repo: 'repo'},
      ref: 'refs/heads/main',
      sha: 'abc123',
      runId: 1,
      actor: 'contributor',
      author: {login: 'contributor', association: 'MEMBER', isBot: false},
      target: {kind: 'pr', number: 300, title: 'Test', body: 'WIP', locked: false, isDraft: false},
      commentBody: null,
      commentId: null,
      hasMention: false,
      command: null,
      isBotReviewRequested: false,
      action: 'synchronize',
      raw: {},
    }
    const config: TriggerConfig = {...DEFAULT_TRIGGER_CONFIG, reviewSkipLabel: 'skip-agent-review'}

    // #when checking skip conditions directly
    const result = checkPullRequestSkipConditions(context, config)

    // #then it should not skip — no match on missing labels
    expect(result.shouldSkip).toBe(false)
  })

  it('does not skip when reviewSkipLabel is whitespace-only and a label is named the empty string', () => {
    // #given a whitespace-only config value and a target label with an empty-string name
    const context: TriggerContext = {
      eventType: 'pull_request',
      eventName: 'pull_request',
      repo: {owner: 'owner', repo: 'repo'},
      ref: 'refs/heads/main',
      sha: 'abc123',
      runId: 1,
      actor: 'contributor',
      author: {login: 'contributor', association: 'MEMBER', isBot: false},
      target: {kind: 'pr', number: 301, title: 'Test', body: 'WIP', locked: false, isDraft: false, labels: ['']},
      commentBody: null,
      commentId: null,
      hasMention: false,
      command: null,
      isBotReviewRequested: false,
      action: 'synchronize',
      raw: {},
    }
    const config: TriggerConfig = {...DEFAULT_TRIGGER_CONFIG, reviewSkipLabel: '   '}

    // #when checking skip conditions directly
    const result = checkPullRequestSkipConditions(context, config)

    // #then the feature should be treated as disabled — no skip
    expect(result.shouldSkip).toBe(false)
  })

  it('skips on a custom trimmed label with internal whitespace', () => {
    // #given a PR labeled with a custom multi-word opt-out label
    const payload = labeledPayload({
      pull_request: {
        ...(labeledPayload().pull_request as Record<string, unknown>),
        labels: [{name: 'no bot review'}],
      },
    })
    const ghContext = createMockGitHubContext('pull_request', payload)

    // #when routing with the same custom label configured
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot', reviewSkipLabel: 'no bot review'})

    // #then it should skip
    expect(result.shouldProcess).toBe(false)
    expect(result.shouldProcess === false && result.skipReason).toBe('review_skip_label')
  })

  it('reports unauthorized_author before review_skip_label for a labeled PR from an unauthorized author', () => {
    // #given a labeled PR authored by an unauthorized user
    const payload = labeledPayload({
      pull_request: {
        ...(labeledPayload().pull_request as Record<string, unknown>),
        author_association: 'NONE',
      },
    })
    const ghContext = createMockGitHubContext('pull_request', payload)

    // #when routing with the label configured
    const result = routeEvent(ghContext, logger, {botLogin: 'fro-bot', reviewSkipLabel: 'skip-agent-review'})

    // #then unauthorized_author takes precedence over review_skip_label
    expect(result.shouldProcess).toBe(false)
    expect(result.shouldProcess === false && result.skipReason).toBe('unauthorized_author')
  })
})
