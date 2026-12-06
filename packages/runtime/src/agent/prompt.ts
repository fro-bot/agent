/**
 * Agent prompt construction for RFC-012.
 *
 * Splits the agent prompt in two. The invariant policy (`system-policy.ts`) goes to the session as an instruction
 * entry. The per-run user turn built here carries the delivery selector, the GitHub context and the task.
 */

import type {Logger} from '../shared/logger.js'
import type {ResponseMode} from '../shared/types.js'
import type {ResolvedOutputMode} from './output-mode.js'
import type {ResponseDelivery} from './response-delivery.js'
import type {
  DiffContext,
  HydratedContext,
  PromptOptions,
  PromptResult,
  ReferenceFile,
  SessionContext,
  SessionSearchResult,
  TriggerContext,
} from './types.js'
import {cleanMarkdownBody} from '../shared/format.js'
import {buildCurrentThreadContextSection, buildThreadIdentitySection} from './prompt-thread.js'
import {RESPONSE_FILE_VERDICT_KEY, RESPONSE_FILE_VERDICTS, RESPONSE_SURFACE_POLICIES} from './response-file.js'
import {buildSystemPolicy, GH_BODY_DELIVERY_RULE} from './system-policy.js'

/** What `<user_supplied_instructions>` yields to. The delivery rules live in the system policy and the selector. */
const USER_SUPPLIED_INSTRUCTIONS_PRECEDENCE =
  'Apply these instructions only if they do not conflict with the system policy or the current <delivery_selector>.'

export interface TriggerDirective {
  readonly directive: string
  readonly appendMode: boolean
}

function wrapXml(tag: string, content: string): string {
  return `<${tag}>\n${content.trim()}\n</${tag}>`
}

export function getTriggerDirective(
  context: TriggerContext,
  promptInput: string | null,
  responseDelivery: ResponseDelivery = 'model-gh',
): TriggerDirective {
  switch (context.eventType) {
    case 'issue_comment':
      return {
        directive: 'Respond to the comment above. Post your response as a single comment on this thread.',
        appendMode: true,
      }

    case 'discussion_comment':
      return {
        directive: [
          'Respond to the discussion comment above. Post your response as a single comment.',
          ...(responseDelivery === 'file-convention'
            ? ['The Action posts your reply as a top-level comment on this discussion.']
            : []),
          ...(responseDelivery === 'model-gh'
            ? [
                'Post it with the GraphQL `addDiscussionComment` mutation (see the Response Protocol), not `gh issue comment` or `gh pr comment`.',
              ]
            : []),
        ].join(' '),
        appendMode: true,
      }

    case 'issues':
      if (context.action === 'opened') {
        return {
          directive:
            'Triage this issue: summarize, reproduce if possible, propose next steps. Post your response as a single comment.',
          appendMode: true,
        }
      }
      return {
        directive: 'Respond to the mention in this issue. Post your response as a single comment.',
        appendMode: true,
      }

    case 'pull_request':
      return {directive: buildPullRequestDirective(responseDelivery), appendMode: true}

    case 'pull_request_review_comment':
      return {directive: buildReviewCommentDirective(context, responseDelivery), appendMode: true}

    case 'schedule':
    case 'workflow_dispatch':
      return {directive: promptInput ?? '', appendMode: false}

    case 'unsupported':
    default:
      return {directive: 'Execute the requested operation.', appendMode: true}
  }
}

function buildPullRequestDirective(responseDelivery: ResponseDelivery): string {
  if (responseDelivery === 'none') {
    return [
      'Review this pull request for code quality, potential bugs, and improvements.',
      'This run is silent: do not post a comment or review, do not write a response file, and do not call `gh` to post anything. Report your findings only in your assistant message and session summary.',
    ].join('\n')
  }

  if (responseDelivery === 'file-convention') {
    return [
      'Review this pull request for code quality, potential bugs, and improvements.',
      `Deliver your verdict via the response file (see Response Protocol): \`${RESPONSE_FILE_VERDICT_KEY}: ${RESPONSE_FILE_VERDICTS[0]}\` in the frontmatter for a PASS verdict, \`${RESPONSE_FILE_VERDICT_KEY}: ${RESPONSE_FILE_VERDICTS[1]}\` for a CONDITIONAL or REJECT verdict.`,
      `A comment-only response does NOT satisfy a requested review and leaves the PR blocked on review-required. Once you reach a verdict you MUST set \`${RESPONSE_FILE_VERDICT_KEY}: ${RESPONSE_FILE_VERDICTS[0]}\` or \`${RESPONSE_FILE_VERDICT_KEY}: ${RESPONSE_FILE_VERDICTS[1]}\` — never omit it or bury it in prose.`,
      `This applies equally to re-reviews (after a push or dismissed review): a follow-up validation still requires a \`${RESPONSE_FILE_VERDICT_KEY}:\` frontmatter value.`,
      'If the author is a collaborator, prioritize actionable feedback over style nits.',
    ].join('\n')
  }

  return [
    'Review this pull request for code quality, potential bugs, and improvements.',
    `Submit your review via \`gh pr review\` and choose the event that matches your verdict: \`--approve\` for a PASS verdict, \`--request-changes\` for a CONDITIONAL or REJECT verdict. Put your full response (including the Run Summary) in the review body. ${
      GH_BODY_DELIVERY_RULE
    }`,
    'A comment-only review does NOT satisfy a requested review and leaves the PR blocked on review-required. Once you reach a verdict you MUST approve or request changes — never deliver a verdict as a plain comment.',
    'This applies equally to re-reviews (after a push or dismissed review): a follow-up validation is still a review, not a comment. Always use `gh pr review --approve` or `gh pr review --request-changes` — never `gh pr comment` or `gh issue comment` — to deliver your verdict.',
    'Do not post a separate comment. If the author is a collaborator, prioritize actionable feedback over style nits.',
  ].join('\n')
}

function buildReviewCommentDirective(context: TriggerContext, responseDelivery: ResponseDelivery): string {
  const target = context.target
  const lines: string[] = ['Respond to the review comment.', '']

  if (target?.path != null) {
    lines.push(`**File:** \`${target.path}\``)
  }
  if (target?.line != null) {
    lines.push(`**Line:** ${target.line}`)
  }
  if (target?.commitId != null) {
    lines.push(`**Commit:** \`${target.commitId}\``)
  }
  if (target?.diffHunk != null && target.diffHunk.length > 0) {
    lines.push('', '**Diff Context:**', '```diff', target.diffHunk, '```')
  }
  if (responseDelivery === 'file-convention') {
    lines.push(
      '',
      'The Action posts your reply as a top-level comment on this pull request, not as a reply in the review thread.',
    )
  }

  return lines.join('\n')
}

function buildDeliveryModePreamble(resolvedMode: ResolvedOutputMode, nonPosting: boolean): string {
  if (resolvedMode === 'working-dir') {
    const githubOperations = nonPosting
      ? 'This run is non-posting: do not create GitHub comments, issues, or reports.'
      : 'GitHub operations the task explicitly requires (for example issues, comments, or reports) are also permitted.'
    return [
      '## Delivery Mode',
      '- **Resolved output mode:** `working-dir`',
      '- Write all requested file changes directly in the checked-out working tree.',
      '- The caller workflow owns diff detection, commit, push, and pull-request creation after this action completes.',
      `- Available actions: read files, edit files, create files in the working tree, run shell commands that do not deliver code. ${githubOperations}`,
      '- Forbidden actions: `git branch`, `git commit`, `git push`, `gh pr create`, `gh pr merge`, branch creation, branch switching, any tool/skill that delivers via branch+PR.',
      '- If you cannot complete the task within these constraints, stop and report that limitation in your run summary.',
      '',
    ].join('\n')
  }

  return [
    '## Delivery Mode',
    '- **Resolved output mode:** `branch-pr`',
    '- Deliver the result through a branch/commit/push/pull-request workflow.',
    '- Available actions: branch creation, commit, push to origin, pull-request open/update, in addition to read/edit operations.',
    '- Follow any narrower branch, PR, or merge instructions in the task body itself.',
    '',
  ].join('\n')
}

export function buildTaskSection(
  context: TriggerContext,
  promptInput: string | null,
  resolvedMode: ResolvedOutputMode | null,
  responseDelivery: ResponseDelivery = 'model-gh',
  responseMode: ResponseMode = 'github',
): string {
  const {directive} = getTriggerDirective(context, promptInput, responseDelivery)
  // Same signal as the policy's non-posting rules, keyed on the selector's `response_mode` and `delivery`: either one means non-posting.
  const nonPosting = responseMode === 'none' || responseDelivery === 'none'
  const lines: string[] = []

  if ((context.eventType === 'schedule' || context.eventType === 'workflow_dispatch') && resolvedMode != null) {
    lines.push(buildDeliveryModePreamble(resolvedMode, nonPosting))
  }

  lines.push('## Task')

  lines.push(directive)

  lines.push('')
  return lines.join('\n')
}

/** Event facts for `pull_request` runs, from the event itself so they render even when PR hydration fails. */
function buildPullRequestEventFacts({botLogin, triggerContext, responseDelivery, responseMode}: PromptOptions): string {
  if (triggerContext?.eventType !== 'pull_request') return ''
  const nonPosting = responseMode === 'none' || responseDelivery === 'none'
  const posting = nonPosting
    ? 'not applicable'
    : botLogin == null
      ? 'unavailable'
      : botLogin.verified
        ? botLogin.login
        : `${botLogin.login} (unverified)`
  const lines = [
    `- **Posting login:** ${posting}`,
    `- **Event head SHA:** ${triggerContext.target?.headSha ?? 'unavailable'}`,
  ]
  if (triggerContext.action === 'synchronize') {
    lines.push(`- **Event before SHA:** ${triggerContext.target?.beforeSha ?? 'unavailable'}`)
  }
  return `${lines.join('\n')}\n`
}

/**
 * The per-run half of the delivery rules. The system policy holds every delivery, surface and response-mode rule; this
 * block names the ones that apply to this run and carries the values the old prose interpolated. It opens the user turn,
 * ahead of any GitHub-authored content, so the policy's "first selector governs" rule has one trusted position.
 */
function buildDeliverySelectorSection(options: PromptOptions): string {
  const {context} = options
  const delivery = options.responseDelivery ?? 'model-gh'
  const fileConvention = delivery === 'file-convention'
  const lines = [
    `delivery: ${delivery}`,
    `surface: ${options.responseSurface}`,
    `response_mode: ${options.responseMode ?? 'github'}`,
    `issue_number: ${context.issueNumber ?? 'none'}`,
    `response_file: ${fileConvention ? (options.responseFilePath ?? 'none') : 'none'}`,
    `brokered_push: ${fileConvention && options.brokeredPushActive === true ? 'true' : 'false'}`,
  ]

  const expected = options.expectDelivery ?? {kind: 'off'}
  if (expected.kind !== 'off') {
    lines.push(`expected_delivery: ${expected.kind === 'infer' ? 'infer' : `${expected.kind}:${expected.number}`}`)
    if (expected.kind === 'infer') lines.push(`delivery_receipt: ${options.deliveryReceiptPath ?? 'none'}`)
  }

  // Same gate as the old output contract: only a pull request run on a PR surface reports the requester.
  if (options.triggerContext != null && RESPONSE_SURFACE_POLICIES[options.responseSurface].target === 'pr') {
    // A null association is `unknown`, never an omitted line: the policy's Output Contract gates on `requested_reviewer`.
    lines.push(
      `requested_reviewer: ${context.isRequestedReviewer ? 'yes' : 'no'}`,
      `author_association: ${context.authorAssociation ?? 'unknown'}`,
    )
  }

  lines.push(
    'run_summary:',
    `  event: ${context.eventName}`,
    `  repository: ${context.repo}`,
    `  run_id: ${context.runId}`,
    `  cache: ${options.cacheStatus}`,
    `  session: ${options.sessionId ?? '<your_session_id>'}`,
  )

  return lines.join('\n')
}

/**
 * Build the agent prompt: the invariant system policy and the per-run user turn.
 *
 * `policy` is the zero-argument policy text. The caller writes it to the session as an instruction entry; it never
 * appears in `text`. `text` is the user turn:
 * - The `<delivery_selector>` block, first, ahead of any GitHub-authored content
 * - Environment context (repo, branch, event, actor)
 * - Issue/PR context when applicable
 * - Triggering comment when applicable
 * - Prior session context (if available)
 * - The task, with the delivery-mode preamble for scheduled runs
 * - Custom prompt if provided
 */
export function buildAgentPrompt(options: PromptOptions, logger: Logger): PromptResult {
  const {
    context,
    customPrompt,
    cacheStatus,
    sessionContext,
    logicalKey,
    isContinuation,
    currentThreadSessionId,
    resolvedOutputMode,
  } = options
  const parts: string[] = []
  const referenceFiles: ReferenceFile[] = []
  const continuationEnabled = isContinuation === true
  const cleanedCommentBody = context.commentBody == null ? null : cleanMarkdownBody(context.commentBody)
  const triggerCommentEvent = options.triggerContext?.eventType ?? context.eventName
  const renderTriggerComment =
    cleanedCommentBody != null &&
    (triggerCommentEvent === 'issue_comment' ||
      triggerCommentEvent === 'discussion_comment' ||
      triggerCommentEvent === 'pull_request_review_comment')
  const responseDelivery = options.responseDelivery ?? 'model-gh'

  const threadIdentitySection = buildThreadIdentitySection(logicalKey ?? null, continuationEnabled, null)
  if (threadIdentitySection.length > 0) {
    parts.push(wrapXml('identity', threadIdentitySection))
  }

  const currentThreadContextText =
    sessionContext != null && continuationEnabled && currentThreadSessionId != null
      ? buildCurrentThreadPriorWorkText(sessionContext.priorWorkContext, currentThreadSessionId)
      : null

  parts.push(
    wrapXml(
      'environment',
      `## Environment
- **Repository:** ${context.repo}
- **Branch/Ref:** ${context.ref}
- **Event:** ${context.eventName}
- **Actor:** ${context.actor}
- **Run ID:** ${context.runId}
- **Cache Status:** ${cacheStatus}
${buildPullRequestEventFacts(options)}`,
    ),
  )

  if (context.hydratedContext != null) {
    const extracted = extractExternalContent(context.hydratedContext)
    for (const file of extracted) {
      referenceFiles.push(file)
    }
    parts.push(
      wrapXml(
        hydratedContextTag(context.hydratedContext),
        buildHydratedContextSection(context.hydratedContext, extracted, context.diffContext),
      ),
    )
  } else if (context.diffContext != null && context.issueType === 'pr' && context.issueNumber != null) {
    parts.push(
      wrapXml(
        'pull_request',
        buildDiffOnlyPullRequestSection(context.issueNumber, context.issueTitle, context.diffContext),
      ),
    )
  } else if (context.issueNumber != null) {
    const isDiscussion = triggerCommentEvent === 'discussion_comment'
    const typeLabel = context.issueType === 'pr' ? 'Pull Request' : isDiscussion ? 'Discussion' : 'Issue'
    parts.push(
      wrapXml(
        context.issueType === 'pr' ? 'pull_request' : 'issue',
        `## ${typeLabel} #${context.issueNumber}
- **Title:** ${context.issueTitle ?? 'N/A'}
- **Type:** ${context.issueType ?? (isDiscussion ? 'discussion' : 'unknown')}
`,
      ),
    )
  }

  if (sessionContext != null) {
    const historicalSection = buildHistoricalSessionContext(
      sessionContext,
      continuationEnabled,
      currentThreadSessionId,
      currentThreadContextText != null,
    )
    if (historicalSection != null && historicalSection.content.trim().length > 0) {
      parts.push(wrapXml('session_context', historicalSection.content))
    }
  }

  const trimmedCustomPrompt = customPrompt?.trim() ?? null
  const trimmedCommentBody = cleanedCommentBody?.trim() ?? null
  const triggerCommentDuplicatesTask =
    trimmedCustomPrompt != null &&
    trimmedCustomPrompt.length > 0 &&
    trimmedCommentBody != null &&
    trimmedCommentBody.length > 0 &&
    trimmedCustomPrompt === trimmedCommentBody

  if (renderTriggerComment && !triggerCommentDuplicatesTask) {
    const filename = 'trigger-comment.txt'
    referenceFiles.push({filename, content: cleanedCommentBody?.trim() ?? ''})
    parts.push(
      wrapXml(
        'trigger_comment',
        `## Trigger Comment
- **Author:** ${context.commentAuthor ?? 'unknown'}

- Full trigger comment attached as @${filename}
`,
      ),
    )
  }

  const currentThreadSection = buildCurrentThreadContextSection(currentThreadContextText)
  if (currentThreadSection.length > 0) {
    parts.push(wrapXml('current_thread', currentThreadSection))
  }

  if (options.triggerContext != null) {
    parts.push(
      wrapXml(
        'task',
        buildTaskSection(
          options.triggerContext,
          customPrompt,
          resolvedOutputMode ?? null,
          responseDelivery,
          options.responseMode ?? 'github',
        ),
      ),
    )
  } else if (context.commentBody == null) {
    parts.push(
      wrapXml(
        'task',
        `## Task
Execute the requested operation for repository ${context.repo}. Follow all instructions and requirements listed in this prompt.
`,
      ),
    )
  } else {
    parts.push(
      wrapXml(
        'task',
        `## Task
Respond to the trigger comment above. Follow all instructions and requirements listed in this prompt.
`,
      ),
    )
  }

  const selector = wrapXml('delivery_selector', buildDeliverySelectorSection(options))
  const instructions =
    trimmedCustomPrompt != null &&
    trimmedCustomPrompt.length > 0 &&
    (options.triggerContext == null ||
      getTriggerDirective(options.triggerContext, customPrompt, responseDelivery).appendMode)
      ? wrapXml('user_supplied_instructions', `${USER_SUPPLIED_INSTRUCTIONS_PRECEDENCE}\n\n${trimmedCustomPrompt}`)
      : null

  const body = parts.map(p => p.trim()).join('\n\n')
  const prompt = [selector, body, ...(instructions == null ? [] : [instructions])].join('\n\n')
  logger.debug('Built agent prompt', {
    length: prompt.length,
    hasCustom: customPrompt != null,
    hasSessionContext: sessionContext != null,
  })

  return {
    text: prompt,
    policy: buildSystemPolicy(),
    referenceFiles,
  }
}

/**
 * Extract all external (user-authored) content from hydrated context into reference files.
 * Returns only non-empty files.
 */
function hydratedContextTag(context: HydratedContext): 'discussion' | 'issue' | 'pull_request' {
  switch (context.type) {
    case 'pull_request':
      return 'pull_request'
    case 'discussion':
      return 'discussion'
    case 'issue':
      return 'issue'
  }
}

function extractExternalContent(context: HydratedContext): ReferenceFile[] {
  const files: ReferenceFile[] = []
  const body = cleanMarkdownBody(context.body).trim()

  if (body.length > 0) {
    const filename = `${attachmentPrefix(context)}-description.txt`
    files.push({filename, content: body})
  }

  if (context.type === 'pull_request' && context.reviews.length > 0) {
    for (const [index, review] of context.reviews.entries()) {
      const reviewBody = cleanMarkdownBody(review.body).trim()
      if (reviewBody.length === 0) {
        continue
      }

      files.push({
        filename: buildAttachmentFilename('pr-review', index + 1, review.author),
        content: reviewBody,
      })
    }
  }

  if (context.comments.length > 0) {
    const prefix = `${attachmentPrefix(context)}-comment`
    for (const [index, comment] of context.comments.entries()) {
      files.push({
        filename: buildAttachmentFilename(prefix, index + 1, comment.author),
        content: cleanMarkdownBody(comment.body).trim(),
      })
    }
  }

  return files
}

/**
 * Build the hydrated context section with inline metadata/structure and @file references
 * for external content (description, reviews, comments).
 */
function buildHydratedContextSection(
  context: HydratedContext,
  externalFiles: readonly ReferenceFile[],
  diffContext?: DiffContext | null,
): string {
  const lines: string[] = []
  const fileMap = new Map(externalFiles.map(f => [f.filename, f]))

  if (context.type === 'pull_request') {
    lines.push(`## Pull Request #${context.number}`)
    lines.push(`- **Title:** ${context.title}`)
    lines.push(`- **State:** ${context.state}`)
    lines.push(`- **Author:** ${context.author ?? 'unknown'}`)
    lines.push(`- **Created:** ${context.createdAt}`)
    lines.push(`- **Base:** ${context.baseBranch} ← **Head:** ${context.headBranch}`)
    if (context.isFork) {
      lines.push('- **Fork:** Yes (external contributor)')
    }
    if (context.labels.length > 0) {
      lines.push(`- **Labels:** ${context.labels.map(l => l.name).join(', ')}`)
    }
    if (context.assignees.length > 0) {
      lines.push(`- **Assignees:** ${context.assignees.map(a => a.login).join(', ')}`)
    }

    const descFile = fileMap.get('pr-description.txt')
    if (descFile != null) {
      lines.push(`- **Description:** @pr-description.txt`)
    }
    if (diffContext != null) {
      lines.push(`- **Changed Files:** ${diffContext.changedFiles}`)
      lines.push(`- **Additions:** +${diffContext.additions}`)
      lines.push(`- **Deletions:** -${diffContext.deletions}`)
    }
    if (context.bodyTruncated) {
      lines.push('*Note: Description was truncated due to size limits.*')
    }

    if (context.files.length > 0) {
      const mergedStatuses = mergeDiffStatuses(context, diffContext)
      lines.push('')
      lines.push(
        `### Files Changed (${context.files.length}${context.filesTruncated ? ` of ${context.totalFiles}` : ''})`,
      )
      if (mergedStatuses == null) {
        lines.push('| File | +/- |')
        lines.push('|------|-----|')
        for (const file of context.files) {
          lines.push(`| \`${file.path}\` | +${file.additions}/-${file.deletions} |`)
        }
      } else {
        lines.push('| File | Status | +/- |')
        lines.push('|------|--------|-----|')
        for (const file of context.files) {
          lines.push(
            `| \`${file.path}\` | ${mergedStatuses.get(file.path) ?? 'unknown'} | +${file.additions}/-${file.deletions} |`,
          )
        }
      }
    }

    if (context.commits.length > 0) {
      lines.push('')
      lines.push(
        `### Commits (${context.commits.length}${context.commitsTruncated ? ` of ${context.totalCommits}` : ''})`,
      )
      for (const commit of context.commits) {
        const shortOid = commit.oid.slice(0, 7)
        lines.push(`- \`${shortOid}\` ${commit.message.split('\n')[0]}`)
      }
    }

    lines.push('')
    lines.push(
      `### Reviews (${context.reviews.length}${context.reviewsTruncated ? ` of ${context.totalReviews}` : ''})`,
    )
    if (context.reviews.length === 0) {
      lines.push('[none]')
    } else {
      for (const [index, review] of context.reviews.entries()) {
        if (index > 0) {
          lines.push('')
        }

        lines.push(`- **Author:** ${review.author ?? 'unknown'}`)
        lines.push(`- **Status:** ${review.state}`)
        lines.push(`- **Commit:** ${review.commitId ?? 'unavailable'}`)

        const reviewFilename = buildAttachmentFilename('pr-review', index + 1, review.author)
        if (fileMap.has(reviewFilename)) {
          lines.push(`- **Body:** @${reviewFilename}`)
        }
      }
    }

    lines.push('')
    lines.push(
      `### Comments (${context.comments.length}${context.commentsTruncated ? ` of ${context.totalComments}` : ''})`,
    )
    if (context.comments.length === 0) {
      lines.push('[none]')
    } else {
      for (const [index, comment] of context.comments.entries()) {
        if (index > 0) {
          lines.push('')
        }

        const commentFilename = buildAttachmentFilename('pr-comment', index + 1, comment.author)
        lines.push(`- **Author:** ${comment.author ?? 'unknown'}`)
        lines.push(`- **Date:** ${comment.createdAt}`)
        lines.push(`- **Body:** @${commentFilename}`)
      }
    }
  } else if (context.type === 'discussion') {
    lines.push(`## Discussion #${context.number}`)
    lines.push(`- **Title:** ${context.title}`)
    lines.push(`- **Author:** ${context.author ?? 'unknown'}`)

    if (fileMap.has('discussion-description.txt')) {
      lines.push(`- **Body:** @discussion-description.txt`)
    }
    if (context.bodyTruncated) {
      lines.push('*Note: Body was truncated due to size limits.*')
    }

    lines.push('')
    lines.push(
      `### Comments (${context.comments.length}${context.commentsTruncated ? ` of ${context.totalComments}` : ''})`,
    )
    if (context.comments.length === 0) {
      lines.push('[none]')
    } else {
      for (const [index, comment] of context.comments.entries()) {
        if (index > 0) {
          lines.push('')
        }

        const commentFilename = buildAttachmentFilename('discussion-comment', index + 1, comment.author)
        lines.push(`- **Author:** ${comment.author ?? 'unknown'}`)
        lines.push(`- **Date:** ${comment.createdAt}`)
        lines.push(`- **Body:** @${commentFilename}`)
      }
    }
  } else {
    lines.push(`## Issue #${context.number}`)
    lines.push(`- **Title:** ${context.title}`)
    lines.push(`- **State:** ${context.state}`)
    lines.push(`- **Author:** ${context.author ?? 'unknown'}`)
    lines.push(`- **Created:** ${context.createdAt}`)
    if (context.labels.length > 0) {
      lines.push(`- **Labels:** ${context.labels.map(l => l.name).join(', ')}`)
    }
    if (context.assignees.length > 0) {
      lines.push(`- **Assignees:** ${context.assignees.map(a => a.login).join(', ')}`)
    }

    const bodyFile = fileMap.get('issue-description.txt')
    if (bodyFile != null) {
      lines.push(`- **Body:** @issue-description.txt`)
    }
    if (context.bodyTruncated) {
      lines.push('*Note: Body was truncated due to size limits.*')
    }

    lines.push('')
    lines.push(
      `### Comments (${context.comments.length}${context.commentsTruncated ? ` of ${context.totalComments}` : ''})`,
    )
    if (context.comments.length === 0) {
      lines.push('[none]')
    } else {
      for (const [index, comment] of context.comments.entries()) {
        if (index > 0) {
          lines.push('')
        }

        const commentFilename = buildAttachmentFilename('issue-comment', index + 1, comment.author)
        lines.push(`- **Author:** ${comment.author ?? 'unknown'}`)
        lines.push(`- **Date:** ${comment.createdAt}`)
        lines.push(`- **Body:** @${commentFilename}`)
      }
    }
  }

  return lines.join('\n')
}

function attachmentPrefix(context: HydratedContext): 'discussion' | 'issue' | 'pr' {
  switch (context.type) {
    case 'pull_request':
      return 'pr'
    case 'discussion':
      return 'discussion'
    case 'issue':
      return 'issue'
  }
}

function buildAttachmentFilename(prefix: string, index: number, author: string | null): string {
  const slug = (author ?? 'unknown')
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replaceAll(/^-|-$/g, '')

  return `${prefix}-${String(index).padStart(3, '0')}-${slug.length > 0 ? slug : 'unknown'}.txt`
}

function mergeDiffStatuses(
  context: Extract<HydratedContext, {readonly type: 'pull_request'}>,
  diffContext: DiffContext | null | undefined,
): ReadonlyMap<string, string> | null {
  if (diffContext == null || context.files.length === 0 || diffContext.files.length !== context.files.length) {
    return null
  }

  const statusMap = new Map(diffContext.files.map(file => [file.filename, file.status]))

  for (const file of context.files) {
    if (!statusMap.has(file.path)) {
      return null
    }
  }

  return statusMap
}

function buildDiffOnlyPullRequestSection(issueNumber: number, title: string | null, diffContext: DiffContext): string {
  const lines: string[] = [`## Pull Request #${issueNumber}`]
  lines.push(`- **Title:** ${title ?? 'N/A'}`)
  lines.push(`- **Changed Files:** ${diffContext.changedFiles}`)
  lines.push(`- **Additions:** +${diffContext.additions}`)
  lines.push(`- **Deletions:** -${diffContext.deletions}`)

  if (diffContext.truncated) {
    lines.push('- **Note:** Diff was truncated due to size limits')
  }

  if (diffContext.files.length > 0) {
    lines.push('')
    lines.push('### Files Changed')
    lines.push('| File | Status | +/- |')
    lines.push('|------|--------|-----|')
    for (const file of diffContext.files) {
      lines.push(`| \`${file.filename}\` | ${file.status} | +${file.additions}/-${file.deletions} |`)
    }
  }

  return lines.join('\n')
}

/**
 * Build the session context section for the prompt.
 * Provides lightweight metadata and search excerpts to avoid prompt bloat.
 */
function buildSessionContextSection(
  sessionContext: SessionContext,
  sectionTitle: string,
  priorWorkContext: readonly SessionSearchResult[],
): string {
  const lines: string[] = [sectionTitle]

  if (sessionContext.recentSessions.length > 0) {
    lines.push('')
    lines.push('### Recent Sessions')
    lines.push('| ID | Title | Updated | Messages | Agents |')
    lines.push('|----|-------|---------|----------|--------|')

    for (const session of sessionContext.recentSessions.slice(0, 5)) {
      const updatedDate = new Date(session.updatedAt).toISOString().split('T')[0]
      const agents = session.agents.join(', ') || 'N/A'
      const title = session.title || 'Untitled'
      lines.push(`| ${session.id} | ${title} | ${updatedDate} | ${session.messageCount} | ${agents} |`)
    }

    lines.push('')
    lines.push('Use `session_read` to review any of these sessions in detail.')
  }

  if (priorWorkContext.length > 0) {
    lines.push('')
    lines.push('### Relevant Prior Work')
    lines.push('The following sessions contain content related to this issue:')
    lines.push('')

    for (const result of priorWorkContext.slice(0, 3)) {
      lines.push(`**Session ${result.sessionId}:**`)
      lines.push('```markdown')
      for (const match of result.matches.slice(0, 2)) {
        lines.push(`- ${match.excerpt}`)
      }
      lines.push('```')
      lines.push('')
    }

    lines.push('Use `session_read` to review full context before starting new investigation.')
  }

  lines.push('')
  return lines.join('\n')
}

function buildCurrentThreadPriorWorkText(
  priorWorkContext: readonly SessionSearchResult[],
  currentThreadSessionId: string,
): string | null {
  const currentThreadResults = priorWorkContext.filter(result => result.sessionId === currentThreadSessionId)

  if (currentThreadResults.length === 0) {
    return null
  }

  const lines: string[] = []
  for (const result of currentThreadResults.slice(0, 1)) {
    lines.push(`**Session ${result.sessionId}:**`)
    lines.push('```markdown')
    for (const match of result.matches.slice(0, 3)) {
      lines.push(`- ${match.excerpt}`)
    }
    lines.push('```')
  }

  return lines.join('\n')
}

function buildHistoricalSessionContext(
  sessionContext: SessionContext,
  isContinuation: boolean,
  currentThreadSessionId: string | null | undefined,
  hasCurrentThreadContext: boolean,
): {readonly title: string; readonly content: string} | null {
  if (isContinuation && currentThreadSessionId != null) {
    const relatedPriorWork = sessionContext.priorWorkContext.filter(
      result => result.sessionId !== currentThreadSessionId,
    )

    if (sessionContext.recentSessions.length === 0 && relatedPriorWork.length === 0) {
      return null
    }

    return {
      title: '## Related Historical Context',
      content: buildSessionContextSection(sessionContext, '## Related Historical Context', relatedPriorWork),
    }
  }

  if (
    sessionContext.recentSessions.length === 0 &&
    sessionContext.priorWorkContext.length === 0 &&
    hasCurrentThreadContext
  ) {
    return null
  }

  if (sessionContext.recentSessions.length === 0 && sessionContext.priorWorkContext.length === 0) {
    return null
  }

  return {
    title: '## Prior Session Context',
    content: buildSessionContextSection(sessionContext, '## Prior Session Context', sessionContext.priorWorkContext),
  }
}
