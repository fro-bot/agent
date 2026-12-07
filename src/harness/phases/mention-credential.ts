import type {CredentialDisposition} from '@fro-bot/runtime'
import type {NormalizedEvent} from '../../services/github/types.js'
import type {Logger} from '../../shared/logger.js'
import {isSameRepository, needsPullRequestHeadLookup} from '../../features/agent/repo-skills-trust.js'
import {createClient, parseGitHubContext} from '../../services/github/index.js'
import {createRepoSkillsLookups} from './repo-skills.js'

/**
 * The pull request a mention event is about, or null when its target is not a pull request (a plain issue, an issue event
 * or a discussion): those need no lookup. A `pull_request_review_comment` always sits on a pull request; an
 * `issue_comment` does when `issue.pull_request` is present.
 */
function pullRequestNumberOf(event: NormalizedEvent): number | null {
  if (event.type === 'pull_request_review_comment') return event.pullRequest.number
  if (needsPullRequestHeadLookup(event) && event.type === 'issue_comment') return event.issue.number
  return null
}

export interface MentionCredentialInput {
  /** The trusted, normalized event the run was started for. */
  readonly event: NormalizedEvent
  readonly repo: {readonly owner: string; readonly repo: string}
  /** The head repository's `full_name` of pull request `number`, or null when it cannot be resolved. Never throws. */
  readonly lookupPullRequestHeadRepo: (number: number) => Promise<string | null>
  readonly logger: Logger
}

/**
 * Whether a mention event the operator listed in `credential-events` may keep the credential. It keeps it unless the event
 * is about a pull request whose head repository is not this repository, or cannot be resolved (an API error, or a head
 * repository that no longer exists): a fork's code and text are not the operator's, so the model reading them does not
 * also hold the token. The run still happens and still gets its reply; only the credential is withheld. Issue and
 * discussion targets have no head and need no lookup.
 */
export async function decideMentionCredential(input: MentionCredentialInput): Promise<CredentialDisposition> {
  const {event, repo, lookupPullRequestHeadRepo, logger} = input
  const pullNumber = pullRequestNumberOf(event)
  if (pullNumber == null) return 'provision'

  const repository = `${repo.owner}/${repo.repo}`
  const headRepo = await lookupPullRequestHeadRepo(pullNumber)
  if (headRepo == null) {
    logger.info('Credential withheld: the head repository of the pull request could not be resolved', {
      pullNumber,
      reason: 'head-repository-unknown',
    })
    return 'withhold'
  }
  if (!isSameRepository(headRepo, repository)) {
    logger.info('Credential withheld: the pull request head is a fork', {
      pullNumber,
      reason: 'fork-pull-request',
      headRepo,
      repository,
    })
    return 'withhold'
  }
  return 'provision'
}

/**
 * Wires `decideMentionCredential` to the run: the trusted event from `parseGitHubContext` and the head lookup the
 * repo-skills trust decision already uses (bounded, a failure is a warning and a null), on a client built from the
 * `github-token` input.
 */
export async function resolveMentionCredential(options: {
  readonly githubToken: string
  readonly logger: Logger
}): Promise<CredentialDisposition> {
  const {githubToken, logger} = options
  const githubContext = parseGitHubContext(logger)
  const client = createClient({token: githubToken, logger})
  return decideMentionCredential({
    event: githubContext.event,
    repo: githubContext.repo,
    lookupPullRequestHeadRepo: createRepoSkillsLookups(client, githubContext.repo, logger).lookupPullRequestHeadRepo,
    logger,
  })
}
