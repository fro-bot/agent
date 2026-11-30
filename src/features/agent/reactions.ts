import type {ReactionContext} from '@fro-bot/runtime'
import type {Octokit} from '../../services/github/types.js'
import type {Logger} from '../../shared/logger.js'
import {WORKING_LABEL, WORKING_LABEL_COLOR, WORKING_LABEL_DESCRIPTION} from '@fro-bot/runtime'
import {
  addLabelsToIssue,
  createCommentReaction,
  deleteCommentReaction,
  ensureLabelExists,
  listCommentReactions,
  removeLabelFromIssueWithOutcome,
  type CommentKind,
} from '../../services/github/api.js'
import {toErrorMessage} from '../../shared/errors.js'

/**
 * Discussion reactions and labels are GraphQL-only (they need node ids the normalized event does not carry), and a
 * discussion's number/comment id belong to a different resource than the issue endpoints address -- so those calls are
 * skipped, never sent to an issue endpoint.
 */
function skipsAcknowledgment(ctx: ReactionContext, logger: Logger): boolean {
  if (ctx.eventType !== 'discussion_comment') return false
  logger.debug('Skipping acknowledgment reactions and labels: discussion reactions and labels need GraphQL node ids', {
    eventType: ctx.eventType,
  })
  return true
}

/** Review comments live in their own id space with their own reaction endpoints; everything else is an issue comment. */
function commentKindOf(ctx: ReactionContext): CommentKind {
  return ctx.eventType === 'pull_request_review_comment' ? 'review' : 'issue'
}

export async function addEyesReaction(client: Octokit, ctx: ReactionContext, logger: Logger): Promise<boolean> {
  if (ctx.commentId == null) {
    logger.debug('No comment ID, skipping eyes reaction')
    return false
  }
  if (skipsAcknowledgment(ctx, logger)) return false

  const result = await createCommentReaction(client, ctx.repo, ctx.commentId, 'eyes', logger, commentKindOf(ctx))
  if (result != null) {
    logger.info('Added eyes reaction', {commentId: ctx.commentId})
    return true
  }
  return false
}

export async function addWorkingLabel(client: Octokit, ctx: ReactionContext, logger: Logger): Promise<boolean> {
  if (ctx.issueNumber == null) {
    logger.debug('No issue number, skipping working label')
    return false
  }
  if (skipsAcknowledgment(ctx, logger)) return false

  const labelCreated = await ensureLabelExists(
    client,
    ctx.repo,
    WORKING_LABEL,
    WORKING_LABEL_COLOR,
    WORKING_LABEL_DESCRIPTION,
    logger,
  )

  if (!labelCreated) {
    return false
  }

  const labelAdded = await addLabelsToIssue(client, ctx.repo, ctx.issueNumber, [WORKING_LABEL], logger)
  if (labelAdded) {
    logger.info('Added working label', {issueNumber: ctx.issueNumber})
    return true
  }
  return false
}

export async function acknowledgeReceipt(client: Octokit, ctx: ReactionContext, logger: Logger): Promise<void> {
  await Promise.all([addEyesReaction(client, ctx, logger), addWorkingLabel(client, ctx, logger)])
}

async function removeEyesReaction(client: Octokit, ctx: ReactionContext, logger: Logger): Promise<void> {
  if (ctx.commentId == null || ctx.botLogin == null) return

  const kind = commentKindOf(ctx)
  const reactions = await listCommentReactions(client, ctx.repo, ctx.commentId, logger, kind)
  const eyesReaction = reactions.find(r => r.content === 'eyes' && r.userLogin === ctx.botLogin)

  if (eyesReaction != null) {
    await deleteCommentReaction(client, ctx.repo, ctx.commentId, eyesReaction.id, logger, kind)
  }
}

async function addReaction(
  client: Octokit,
  ctx: ReactionContext,
  content: 'hooray' | 'confused',
  logger: Logger,
): Promise<boolean> {
  if (ctx.commentId == null) return false
  return (await createCommentReaction(client, ctx.repo, ctx.commentId, content, logger, commentKindOf(ctx))) != null
}

export async function updateReactionOnSuccess(client: Octokit, ctx: ReactionContext, logger: Logger): Promise<void> {
  if (ctx.commentId == null || ctx.botLogin == null) {
    logger.debug('Missing comment ID or bot login, skipping reaction update')
    return
  }
  if (skipsAcknowledgment(ctx, logger)) return

  try {
    await removeEyesReaction(client, ctx, logger)
    if (await addReaction(client, ctx, 'hooray', logger)) {
      logger.info('Updated reaction to success indicator', {commentId: ctx.commentId, reaction: 'hooray'})
    }
  } catch (error) {
    logger.warning('Failed to update reaction (non-fatal)', {
      error: toErrorMessage(error),
    })
  }
}

export async function updateReactionOnFailure(client: Octokit, ctx: ReactionContext, logger: Logger): Promise<void> {
  if (ctx.commentId == null || ctx.botLogin == null) {
    logger.debug('Missing comment ID or bot login, skipping reaction update')
    return
  }
  if (skipsAcknowledgment(ctx, logger)) return

  try {
    await removeEyesReaction(client, ctx, logger)
    if (await addReaction(client, ctx, 'confused', logger)) {
      logger.info('Updated reaction to confused', {commentId: ctx.commentId})
    }
  } catch (error) {
    logger.warning('Failed to update failure reaction (non-fatal)', {
      error: toErrorMessage(error),
    })
  }
}

/**
 * Leaves the acknowledgment reaction in a neutral, non-final state for an invocation whose
 * verification could not be completed -- a useful result may exist, but this run cannot
 * certify it. Removes the transient 'eyes' acknowledgment (so the thread does not look
 * permanently "in progress") without adding 'hooray' or 'confused': neither claims
 * something this invocation is not entitled to claim, and GitHub's reaction vocabulary has
 * no dedicated "uncertain" content -- reusing 'confused' would read as a report about the
 * agent's work, not about the harness's own inability to verify its state, so no reaction
 * is added rather than pick a misleading one.
 */
export async function updateReactionOnIncomplete(client: Octokit, ctx: ReactionContext, logger: Logger): Promise<void> {
  if (ctx.commentId == null || ctx.botLogin == null) {
    logger.debug('Missing comment ID or bot login, skipping reaction update')
    return
  }
  if (skipsAcknowledgment(ctx, logger)) return

  try {
    await removeEyesReaction(client, ctx, logger)
    logger.info('Invocation could not be verified complete; leaving no terminal reaction', {commentId: ctx.commentId})
  } catch (error) {
    logger.warning('Failed to update reaction for an incomplete invocation (non-fatal)', {
      error: toErrorMessage(error),
    })
  }
}

/**
 * Terminal-reaction projection for the harness's three-way invocation outcome
 * (`src/harness/outcome.ts`). Deliberately separate from acknowledgment/working-label
 * cleanup (`removeWorkingLabel`, called unconditionally from `runCleanup` regardless of
 * outcome) -- this call happens strictly after the invocation's FINAL outcome is known,
 * which is only after `runCleanup` itself has returned its teardown safety evidence, so it
 * cannot live inside `runCleanup`.
 */
export async function applyTerminalReaction(
  client: Octokit,
  ctx: ReactionContext,
  outcome: 'succeeded' | 'incomplete' | 'failed',
  logger: Logger,
): Promise<void> {
  if (outcome === 'succeeded') {
    await updateReactionOnSuccess(client, ctx, logger)
  } else if (outcome === 'failed') {
    await updateReactionOnFailure(client, ctx, logger)
  } else {
    await updateReactionOnIncomplete(client, ctx, logger)
  }
}

export async function removeWorkingLabel(client: Octokit, ctx: ReactionContext, logger: Logger): Promise<void> {
  if (ctx.issueNumber == null) {
    logger.debug('No issue number, skipping label removal')
    return
  }
  if (skipsAcknowledgment(ctx, logger)) return

  const outcome = await removeLabelFromIssueWithOutcome(client, ctx.repo, ctx.issueNumber, WORKING_LABEL, logger)
  if (outcome === 'removed') {
    logger.info('Removed working label', {issueNumber: ctx.issueNumber})
  }
}

export async function completeAcknowledgment(
  client: Octokit,
  ctx: ReactionContext,
  success: boolean,
  logger: Logger,
): Promise<void> {
  if (success) {
    await updateReactionOnSuccess(client, ctx, logger)
  } else {
    await updateReactionOnFailure(client, ctx, logger)
  }

  await removeWorkingLabel(client, ctx, logger)
}
