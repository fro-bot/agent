import type {
  DiscussionCommentEvent,
  IssueCommentEvent,
  IssuesEvent,
  PullRequestEvent,
  PullRequestReviewCommentEvent,
  WorkflowDispatchEvent,
} from '@octokit/webhooks-types'
import type {Logger} from '../../shared/logger.js'
import type {CommentTarget, EventType, GitHubContext, NormalizedEvent} from './types.js'
import * as github from '@actions/github'

/**
 * Classify event name into simplified type.
 */
export function classifyEventType(eventName: string): EventType {
  switch (eventName) {
    case 'issue_comment':
      return 'issue_comment'
    case 'discussion_comment':
      return 'discussion_comment'
    case 'workflow_dispatch':
      return 'workflow_dispatch'
    case 'issues':
      return 'issues'
    case 'pull_request':
      return 'pull_request'
    case 'pull_request_review_comment':
      return 'pull_request_review_comment'
    case 'schedule':
      return 'schedule'
    default:
      return 'unsupported'
  }
}

/**
 * `head.repo.full_name`, or null when the head repository is deleted, absent or malformed. A null is an unknown, never
 * a default: callers deciding trust treat it as untrusted (fork-or-unknown).
 */
function readHeadRepoFullName(head: unknown): string | null {
  if (typeof head !== 'object' || head === null) return null
  const repo: unknown = (head as {readonly repo?: unknown}).repo
  if (typeof repo !== 'object' || repo === null) return null
  const fullName: unknown = (repo as {readonly full_name?: unknown}).full_name
  return typeof fullName === 'string' && fullName.length > 0 ? fullName : null
}

/** `pull_request.user.login` as a non-empty string, or null when the payload omits or malforms it. */
function readAuthorLogin(user: unknown): string | null {
  if (typeof user !== 'object' || user === null) return null
  const login: unknown = (user as {readonly login?: unknown}).login
  return typeof login === 'string' && login.length > 0 ? login : null
}

export function normalizeEvent(eventType: EventType, payload: unknown): NormalizedEvent {
  switch (eventType) {
    case 'issue_comment': {
      const p = payload as IssueCommentEvent
      return {
        type: 'issue_comment',
        action: p.action,
        issue: {
          number: p.issue.number,
          title: p.issue.title,
          body: p.issue.body ?? null,
          locked: p.issue.locked ?? false,
          isPullRequest: p.issue.pull_request != null,
        },
        comment: {
          id: p.comment.id,
          body: p.comment.body,
          author: p.comment.user.login,
          authorAssociation: p.comment.author_association ?? 'NONE',
        },
      }
    }

    case 'discussion_comment': {
      const p = payload as DiscussionCommentEvent
      return {
        type: 'discussion_comment',
        action: p.action,
        discussion: {
          number: p.discussion.number,
          title: p.discussion.title,
          body: p.discussion.body ?? null,
          locked: p.discussion.locked ?? false,
        },
        comment: {
          id: p.comment.id,
          body: p.comment.body ?? null,
          author: p.comment.user.login,
          authorAssociation: p.comment.author_association ?? 'NONE',
        },
      }
    }

    case 'issues': {
      const p = payload as IssuesEvent
      return {
        type: 'issues',
        action: p.action,
        issue: {
          number: p.issue.number,
          title: p.issue.title,
          body: p.issue.body ?? null,
          locked: p.issue.locked ?? false,
          authorAssociation: p.issue.author_association ?? 'NONE',
        },
        sender: {
          login: p.sender.login,
        },
      }
    }

    case 'pull_request': {
      const p = payload as PullRequestEvent
      const rawRequestedReviewers = p.pull_request.requested_reviewers ?? []
      const requestedReviewer =
        'requested_reviewer' in p && p.requested_reviewer != null
          ? {
              login: p.requested_reviewer.login,
              type: p.requested_reviewer.type,
            }
          : null
      const requestedTeam =
        'requested_team' in p && p.requested_team != null
          ? {
              name: p.requested_team.name,
              slug: p.requested_team.slug,
            }
          : null
      const requestedReviewers = rawRequestedReviewers.flatMap(reviewer =>
        'login' in reviewer && 'type' in reviewer
          ? [
              {
                login: reviewer.login,
                type: reviewer.type,
              },
            ]
          : [],
      )
      const labels = (p.pull_request.labels ?? []).flatMap(label =>
        typeof label.name === 'string' && label.name !== '' ? [label.name] : [],
      )
      return {
        type: 'pull_request',
        action: p.action,
        requestedReviewer,
        requestedTeam,
        pullRequest: {
          number: p.pull_request.number,
          title: p.pull_request.title,
          body: p.pull_request.body ?? null,
          locked: p.pull_request.locked ?? false,
          draft: p.pull_request.draft ?? false,
          headSha: p.pull_request.head.sha,
          beforeSha: p.action === 'synchronize' && typeof p.before === 'string' ? p.before : null,
          headRepoFullName: readHeadRepoFullName(p.pull_request.head),
          authorLogin: readAuthorLogin(p.pull_request.user),
          authorAssociation: p.pull_request.author_association ?? 'NONE',
          requestedReviewers,
          labels,
        },
        sender: {
          login: p.sender.login,
        },
      }
    }

    case 'pull_request_review_comment': {
      const p = payload as PullRequestReviewCommentEvent
      return {
        type: 'pull_request_review_comment',
        action: p.action,
        pullRequest: {
          number: p.pull_request.number,
          title: p.pull_request.title,
          locked: p.pull_request.locked ?? false,
        },
        comment: {
          id: p.comment.id,
          body: p.comment.body,
          author: p.comment.user.login,
          authorAssociation: p.comment.author_association,
          path: p.comment.path,
          line: p.comment.line ?? null,
          diffHunk: p.comment.diff_hunk,
          commitId: p.comment.commit_id,
        },
      }
    }

    case 'workflow_dispatch': {
      const p = payload as WorkflowDispatchEvent
      return {
        type: 'workflow_dispatch',
        inputs: {
          prompt: (p.inputs?.prompt as string | undefined) ?? undefined,
        },
      }
    }

    case 'schedule': {
      const p = payload as {schedule?: string}
      return {
        type: 'schedule',
        schedule: p.schedule ?? undefined,
      }
    }

    case 'unsupported':
      return {
        type: 'unsupported',
      }
  }
}

/**
 * Parse GitHub Actions context into typed structure.
 */
export function parseGitHubContext(logger: Logger): GitHubContext {
  const ctx = github.context

  const eventType = classifyEventType(ctx.eventName)
  const event = normalizeEvent(eventType, ctx.payload)

  logger.debug('Parsed GitHub context', {
    eventName: ctx.eventName,
    eventType,
    repo: `${ctx.repo.owner}/${ctx.repo.repo}`,
  })

  return {
    eventName: ctx.eventName,
    eventType,
    repo: ctx.repo,
    ref: ctx.ref,
    sha: ctx.sha,
    runId: ctx.runId,
    serverUrl: ctx.serverUrl,
    actor: ctx.actor,
    payload: ctx.payload,
    event,
  }
}

/**
 * Determine if the issue_comment is on a PR or issue.
 */
export function isPullRequest(event: NormalizedEvent): boolean {
  return event.type === 'issue_comment' && event.issue.isPullRequest
}

/**
 * Extract comment target from payload.
 */
export function getCommentTarget(context: GitHubContext): CommentTarget | null {
  const {event, repo} = context

  if (event.type === 'issue_comment') {
    return {
      type: event.issue.isPullRequest ? 'pr' : 'issue',
      number: event.issue.number,
      owner: repo.owner,
      repo: repo.repo,
    }
  }

  if (event.type === 'discussion_comment') {
    return {
      type: 'discussion',
      number: event.discussion.number,
      owner: repo.owner,
      repo: repo.repo,
    }
  }

  return null
}
