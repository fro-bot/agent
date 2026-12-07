import type {ResponseDeliveryKind} from '@fro-bot/runtime'
import type {BrokeredPushFailureClass, BrokeredPushOutcome} from '../../features/delegated/brokered-push.js'
import type {MetricsCollector} from '../../features/observability/index.js'
import type {CommentSummaryOptions} from '../../features/observability/types.js'
import type {ReviewDeliveryReceiptOperations} from '../../services/github/review-delivery-receipt.js'
import type {CommentTarget, Octokit} from '../../services/github/types.js'
import type {LifecycleSpan} from '../../shared/lifecycle-tracer.js'
import type {Logger} from '../../shared/logger.js'
import type {BootstrapPhaseResult} from './bootstrap.js'
import type {CacheRestorePhaseResult} from './cache-restore.js'
import type {DeliveryCheckResult, DeliveryFailureReason} from './delivery-check.js'
import type {ExecutePhaseResult} from './execute.js'
import type {RoutingPhaseResult} from './routing.js'
import * as path from 'node:path'
import process from 'node:process'
import * as core from '@actions/core'
import {createErrorInfo, createProviderAuthError, createQuotaExceededError} from '@fro-bot/runtime'
import {readAndParseResponseFile, runResponsePost} from '../../features/agent/response-post.js'
import {formatErrorComment, postComment, withBotMarker} from '../../features/comments/index.js'
import {createBrokeredPushAllowlist} from '../../features/delegated/brokered-push-validation.js'
import {runBrokeredPush} from '../../features/delegated/brokered-push.js'
import {writeJobSummary} from '../../features/observability/index.js'
import {BOT_LOGIN_FALLBACK} from '../../services/github/client.js'
import {createExecAdapter} from '../../services/setup/adapters.js'
import {toErrorMessage} from '../../shared/errors.js'
import {NOOP_SPAN, withSpan} from '../../shared/lifecycle-tracer.js'
import {createLogger} from '../../shared/logger.js'
import {htmlParagraph, htmlText} from '../../shared/summary-html.js'
import {setActionOutputs, setDeliveryKindOutput, setUsageOutputs} from '../config/outputs.js'
import {AGENT_ERROR_CHECK_RESULT, runDeliveryCheck} from './delivery-check.js'

/**
 * Fixed, non-retryable guidance surfaced via `core.setFailed` for quota
 * exhaustion. Never includes raw provider/incoming message text.
 */
const QUOTA_EXCEEDED_SET_FAILED_MESSAGE =
  'Agent execution stopped: provider quota exceeded. Check the provider account/billing settings, wait for the quota to reset, or switch to a different model or provider.'

const PROVIDER_AUTH_SET_FAILED_MESSAGE =
  'Agent execution stopped: model provider authentication failed. Check the model provider credentials and configuration, then try again.'

const FILE_READ_FAILURE_FALLBACK_ACTION =
  'The agent execution failed before it could write a response artifact, so no response was delivered.'
const FILE_READ_FAILURE_AFTER_SUCCESS_ACTION =
  'The agent execution completed, but the response artifact was not found at the expected path, so no response was delivered.'

const BROKERED_PUSH_ERROR_ACTION = 'Review the workflow logs and retry the run.'
const MAX_FOOTER_PATHS = 50
const MAX_BROKERED_PUSH_ERROR_PATHS = 10
/** Keep brokered delivery below the job ceiling and bound reconstruction even when Git cannot observe AbortSignal. */
export const BROKERED_PUSH_TIMEOUT_MS = 120_000
const BROKERED_PUSH_TIMEOUT_REASON = 'brokered push exceeded time budget'

const ACTIVITY_SEEN_ATTRIBUTE = 'fro_bot.delivery.activity_seen'
const ACTIVITY_REQUEST_TIMEOUT_MS = 5_000
const SELF_WRITE_EVENT_TYPES: ReadonlySet<string> = new Set([
  'IssueCommentEvent',
  'IssuesEvent',
  'PullRequestEvent',
  'PullRequestReviewEvent',
  'PullRequestReviewCommentEvent',
  'PushEvent',
])

/**
 * Report-only: did the run's login show up in the repo's recent events since the run started? One bounded call. Never throws;
 * an error, a timeout, an unresolved login (the routing fallback) or a missing start time is `unknown`.
 */
async function readRepositoryActivity(
  octokit: Octokit,
  repo: string,
  login: string | null,
  startTime: number,
): Promise<'true' | 'false' | 'unknown'> {
  const [owner, name] = repo.split('/')
  if (login == null || login.length === 0 || login === BOT_LOGIN_FALLBACK || !Number.isFinite(startTime))
    return 'unknown'
  if (owner == null || name == null) return 'unknown'
  try {
    const {data} = await octokit.rest.activity.listRepoEvents({
      owner,
      repo: name,
      per_page: 100,
      request: {signal: AbortSignal.timeout(ACTIVITY_REQUEST_TIMEOUT_MS)},
    })
    const seen = data.some(
      event =>
        event.actor.login === login &&
        SELF_WRITE_EVENT_TYPES.has(event.type ?? '') &&
        event.created_at != null &&
        Date.parse(event.created_at) >= startTime,
    )
    return seen ? 'true' : 'false'
  } catch {
    return 'unknown'
  }
}

/** Resolve the event-bound comment target (issue, PR, or discussion) shared by all error-comment paths. */
function resolveCommentTarget(routing: RoutingPhaseResult): CommentTarget {
  const [repoOwner, repoName] = routing.agentContext.repo.split('/')
  const targetType =
    routing.triggerResult.context.eventType === 'discussion_comment'
      ? 'discussion'
      : routing.agentContext.issueType === 'pr'
        ? 'pr'
        : 'issue'

  return {
    type: targetType,
    number: routing.agentContext.issueNumber ?? 0,
    owner: repoOwner ?? '',
    repo: repoName ?? '',
  }
}

function isResolvedCommentTarget(target: CommentTarget): boolean {
  return target.number > 0 && target.owner.length > 0 && target.repo.length > 0
}

function formatFileReadFailureFallback(executionSucceeded: boolean): string {
  return executionSucceeded === true ? FILE_READ_FAILURE_AFTER_SUCCESS_ACTION : FILE_READ_FAILURE_FALLBACK_ACTION
}

function failWithPrimaryExecutionError(execution: ExecutePhaseResult): number {
  const failureMessage =
    execution.error != null && execution.error.length > 0
      ? `Agent execution failed: ${execution.error}`
      : `Agent execution failed with exit code ${execution.exitCode}`
  core.setFailed(failureMessage)
  return execution.exitCode
}

const BROKERED_PUSH_FAILURE_MESSAGES: Readonly<Record<BrokeredPushFailureClass, string>> = {
  validation: 'Brokered push failure (validation): a changed file path is outside the brokered-push allowlist.',
  reconstruction: 'Brokered push failure (reconstruction): the changed files could not be reconstructed.',
  'workspace-moved':
    'Brokered push failure (workspace-moved): the checked-out HEAD left the pull request head (branch switch, merge or rebase). Nothing was pushed.',
  'moved-head': 'Brokered push failure (moved-head): the pull request head moved during delivery.',
  identity: 'Brokered push failure (identity): the pull request identity changed during delivery.',
  permission: 'Brokered push failure (permission): the brokered-push permission check failed.',
  commit: 'Brokered push failure (commit): the commit could not be created.',
  timeout: 'Brokered push failure (timeout): delivery exceeded its time budget.',
  unknown: 'Brokered push failure (unknown): delivery failed before the cause could be classified.',
}

function createBrokeredPushError(failureClass: BrokeredPushFailureClass) {
  return createErrorInfo('internal', BROKERED_PUSH_FAILURE_MESSAGES[failureClass], false, {
    suggestedAction: BROKERED_PUSH_ERROR_ACTION,
  })
}

function toRepoRelativeBrokeredPushPath(value: string): string {
  const normalizedValue = value
    .replaceAll('\\', '/')
    .replaceAll('\n', ' ')
    .replaceAll('\r', ' ')
    .replaceAll('\u2028', ' ')
    .replaceAll('\u2029', ' ')
  const workspace = (process.env.GITHUB_WORKSPACE ?? process.cwd()).replaceAll('\\', '/').replace(/\/+$/, '')

  if (normalizedValue === workspace) return '.'
  if (normalizedValue.startsWith(`${workspace}/`)) return normalizedValue.slice(workspace.length + 1)

  return normalizedValue.replace(/^\/+/, '').replace(/^\.\//, '')
}

function sanitizeBrokeredPushPath(value: string): string {
  return toRepoRelativeBrokeredPushPath(value).replaceAll('`', '').replaceAll('~', '')
}

function formatBrokeredPushError(outcome: Extract<BrokeredPushOutcome, {readonly kind: 'fail-loud'}>): string {
  const errorComment = formatErrorComment(createBrokeredPushError(outcome.failureClass))
  if (outcome.failureClass === 'validation') {
    if (outcome.paths.length === 0) {
      return errorComment
    }

    const visiblePaths = outcome.paths.slice(0, MAX_BROKERED_PUSH_ERROR_PATHS).map(sanitizeBrokeredPushPath)
    const remainingPathCount = outcome.paths.length - visiblePaths.length
    const pathSummary = remainingPathCount > 0 ? `\n… and ${remainingPathCount} more` : ''

    return `${errorComment}\n\nOffending paths:\n\`\`\`\n${visiblePaths.join('\n')}\n\`\`\`${pathSummary}`
  }

  return errorComment
}

function createUnknownBrokeredPushOutcome(error: unknown): Extract<BrokeredPushOutcome, {readonly kind: 'fail-loud'}> {
  return {kind: 'fail-loud', failureClass: 'unknown', reason: toErrorMessage(error)}
}

function escapeFooterCode(value: string): string {
  return value.replaceAll('`', '\\`').replaceAll('\n', ' ').replaceAll('\r', ' ')
}

function formatBrokeredPushFooter(outcome: Extract<BrokeredPushOutcome, {readonly kind: 'pushed'}>): string {
  const visiblePaths = outcome.paths.slice(0, MAX_FOOTER_PATHS).map(path => `\`${escapeFooterCode(path)}\``)
  const remainingPathCount = outcome.paths.length - visiblePaths.length
  const pathSummary =
    remainingPathCount > 0 ? `${visiblePaths.join(', ')}, … (+${remainingPathCount} more)` : visiblePaths.join(', ')

  return [
    '### Brokered push delivered',
    `- Branch: \`${escapeFooterCode(outcome.branch)}\``,
    `- Changed paths: ${pathSummary}`,
    `- Commit: \`${escapeFooterCode(outcome.commit.sha.slice(0, 7))}\``,
  ].join('\n')
}

/** Post a formatted error comment, marked as the Action's own, to the resolved target, if any. Never throws. */
async function postErrorComment(
  routing: RoutingPhaseResult,
  commentTarget: CommentTarget,
  errorCommentBody: string,
  metrics: MetricsCollector,
  logger: Logger,
): Promise<boolean> {
  const commentResult = await postComment(
    routing.githubClient,
    commentTarget,
    {body: withBotMarker(errorCommentBody)},
    logger,
  )

  if (commentResult == null) {
    logger.warning('Failed to post LLM error comment')
    return false
  } else {
    logger.info('Posted LLM error comment', {commentUrl: commentResult.url})
    metrics.incrementComments()
    return true
  }
}

export interface FinalizeResult {
  readonly exitCode: number
  readonly deliveryKind: ResponseDeliveryKind
  /** Set only when the `expect-delivery` check failed an otherwise clean run; the run copies it into the root's reason. */
  readonly deliveryFailureReason?: DeliveryFailureReason
}

const DELIVERY_FAILURE_HINTS: Readonly<Record<DeliveryFailureReason, string>> = {
  'not-delivered': 'no matching write by this run was found',
  'wrong-target': 'a receipt item is not in this repository',
  unverifiable: 'the read-back could not be completed',
}

/** Names the reason and the kinds of target that failed. No URLs, numbers or content. */
function formatDeliveryFailure(check: Extract<DeliveryCheckResult, {readonly passed: false}>): string {
  const kinds = [...new Set(check.targets.filter(target => target.result !== 'verified').map(target => target.kind))]
  const subject = kinds.length === 0 ? 'the run ended on an agent error before it delivered' : kinds.join(', ')
  return `Delivery check failed (${check.reason}: ${DELIVERY_FAILURE_HINTS[check.reason]}): ${subject}`
}

/** One value-free event on the root: the overall result and each checked target's kind and result. */
function traceDeliveryCheck(root: LifecycleSpan | undefined, check: DeliveryCheckResult): void {
  root?.addEvent('delivery.check', {
    'fro_bot.result': check.passed ? 'verified' : check.reason,
    'fro_bot.targets': check.targets.map(target => `${target.kind}:${target.result}`).join(','),
  })
}

export interface FinalizePhaseOptions {
  /**
   * `true` when `run.ts` already knows, before this phase runs, that this invocation's own
   * execution was not fully observed (an event-stream observation gap or unresolved
   * background-dispatch ownership -- see `run.ts`'s `knownExecutionVeto` for the exact two
   * facts). Withholds the brokered push (an irreversible commit) entirely, and is threaded
   * into `runResponsePost` so an approving verdict downgrades to a plain `COMMENT` review
   * rather than a formal `APPROVE`. Defaults to `false` so every existing caller keeps
   * current behavior.
   */
  readonly knownExecutionVeto?: boolean
  /**
   * Injected publication-receipt operations (`services/github/review-delivery-receipt.js`),
   * threaded into `runResponsePost` -> `submitReviewWithHeadGuard` for every review-capable
   * verdict on the file-convention path. Paired with `runId`/`runAttempt` to identify the
   * receipt. Optional only so tests that do not exercise the receipt keep compiling
   * unmodified; `run.ts` always provides all three in production.
   */
  readonly reviewDeliveryReceiptOps?: ReviewDeliveryReceiptOperations
  /** The finalize span of the lifecycle trace: posting the response is its child. */
  readonly traceSpan?: LifecycleSpan
  /** The lifecycle trace root, which carries `fro_bot.delivery.activity_seen` for a traced `model-gh` run. */
  readonly traceRoot?: LifecycleSpan
}

export async function runFinalizeWithResult(
  bootstrap: BootstrapPhaseResult,
  routing: RoutingPhaseResult,
  cacheRestore: Pick<CacheRestorePhaseResult, 'cacheStatus'>,
  execution: ExecutePhaseResult,
  metrics: MetricsCollector,
  startTime: number,
  logger: Logger,
  options: FinalizePhaseOptions = {},
): Promise<FinalizeResult> {
  const {knownExecutionVeto = false, reviewDeliveryReceiptOps, traceSpan, traceRoot} = options
  const duration = Date.now() - startTime

  setActionOutputs({
    sessionId: execution.sessionId,
    resolvedOutputMode: execution.resolvedOutputMode,
    outputModeMigration: execution.outputModeMigration,
    brokeredPushAllowlist: createBrokeredPushAllowlist(bootstrap.inputs.brokeredPushExtraPaths),
    deliveryKind: 'none',
    cacheStatus: cacheRestore.cacheStatus,
    duration,
  })
  // The same final execution the job summary reads (merged with the observed turns after the release settled).
  setUsageOutputs(execution)

  const baseSummaryOptions: Omit<CommentSummaryOptions, 'deliveryKind'> = {
    eventType: routing.agentContext.eventName,
    repo: routing.agentContext.repo,
    ref: routing.agentContext.ref,
    runId: Number(routing.agentContext.runId),
    runUrl: `https://github.com/${routing.agentContext.repo}/actions/runs/${routing.agentContext.runId}`,
    metrics: metrics.getMetrics(),
    agent: bootstrap.inputs.agent ?? 'host default',
    resolvedOutputMode: execution.resolvedOutputMode,
  }
  const finish = async (
    incomingExitCode: number,
    countedDeliveryKind: ResponseDeliveryKind = 'none',
    endedOnRecoverableLlmError = false,
  ): Promise<FinalizeResult> => {
    let deliveryKind = countedDeliveryKind
    let exitCode = incomingExitCode
    let deliveryFailureReason: DeliveryFailureReason | undefined
    // Only a clean run is checked: an earlier failure keeps its outcome and its reason. A run that ended on a recoverable
    // agent error exits 0 after the Action's own error comment, which must not satisfy a declaration, so it fails
    // without a read-back.
    if (exitCode === 0 && bootstrap.delivery === 'model-gh' && bootstrap.expectDelivery.kind !== 'off') {
      const check = endedOnRecoverableLlmError
        ? AGENT_ERROR_CHECK_RESULT
        : await runDeliveryCheck({
            octokit: routing.githubClient,
            repository: routing.agentContext.repo,
            serverUrl: routing.serverUrl ?? process.env.GITHUB_SERVER_URL ?? 'https://github.com',
            expectation: bootstrap.expectDelivery,
            receiptPath: bootstrap.deliveryReceiptPath ?? null,
            startTime,
            logger,
          })
      traceDeliveryCheck(traceRoot, check)
      if (!check.passed) {
        core.setFailed(formatDeliveryFailure(check))
        exitCode = 1
        deliveryFailureReason = check.reason
      } else if (bootstrap.expectDelivery.kind === 'comment' && deliveryKind === 'none') {
        // The execution counter can miss a `gh` write, but the read-back proved this comment: report what was verified.
        deliveryKind = 'comment'
      }
    }
    setDeliveryKindOutput(deliveryKind)
    if (execution.overflowRecovery?.recovered === true) {
      core.summary.addRaw(
        `${htmlParagraph(htmlText(`Recovered from context overflow (fresh review session; archived ${execution.overflowRecovery.archivedSessionId})`))}\n`,
      )
    }
    await writeJobSummary({...baseSummaryOptions, deliveryKind}, logger, execution.ownershipLedger)
    if (bootstrap.delivery === 'model-gh' && traceRoot != null && traceRoot !== NOOP_SPAN) {
      // Report-only: whatever this finds, the exit code and the outcome are the caller's.
      traceRoot.setAttribute(
        ACTIVITY_SEEN_ATTRIBUTE,
        await readRepositoryActivity(routing.githubClient, routing.agentContext.repo, routing.botLogin, startTime),
      )
    }
    return deliveryFailureReason === undefined
      ? {exitCode, deliveryKind}
      : {exitCode, deliveryKind, deliveryFailureReason}
  }

  // Rebuilds a safe ErrorInfo instead of trusting the incoming llmError; skips runResponsePost entirely.
  // Posts at most once, only when delivery isn't 'none' and no response was already posted; always fails closed.
  if (execution.llmError?.type === 'quota_exceeded') {
    const commentTarget = resolveCommentTarget(routing)
    const shouldPost =
      bootstrap.delivery !== 'none' && execution.commentsPosted === 0 && isResolvedCommentTarget(commentTarget)

    if (shouldPost) {
      const safeError = createQuotaExceededError({resetTime: execution.llmError.resetTime})
      const errorCommentBody = formatErrorComment(safeError)
      const posted = await postErrorComment(routing, commentTarget, errorCommentBody, metrics, logger)
      core.setFailed(QUOTA_EXCEEDED_SET_FAILED_MESSAGE)
      return finish(1, posted ? 'comment' : 'none')
    } else if (
      bootstrap.delivery !== 'none' &&
      execution.commentsPosted === 0 &&
      !isResolvedCommentTarget(commentTarget)
    ) {
      logger.warning('Cannot post quota exceeded error comment: missing target context')
    }

    core.setFailed(QUOTA_EXCEEDED_SET_FAILED_MESSAGE)
    return finish(1, execution.commentsPosted > 0 ? 'comment' : 'none')
  }

  // Rebuilds a safe ErrorInfo instead of trusting the incoming llmError; skips runResponsePost entirely.
  // Posts at most once, only when delivery isn't 'none' and no response was already posted; always fails closed.
  if (execution.llmError?.type === 'provider_auth_error') {
    const commentTarget = resolveCommentTarget(routing)
    const shouldPost =
      bootstrap.delivery !== 'none' && execution.commentsPosted === 0 && isResolvedCommentTarget(commentTarget)

    if (shouldPost) {
      const safeError = createProviderAuthError()
      const errorCommentBody = formatErrorComment(safeError)
      const posted = await postErrorComment(routing, commentTarget, errorCommentBody, metrics, logger)
      core.setFailed(PROVIDER_AUTH_SET_FAILED_MESSAGE)
      return finish(1, posted ? 'comment' : 'none')
    } else if (
      bootstrap.delivery !== 'none' &&
      execution.commentsPosted === 0 &&
      !isResolvedCommentTarget(commentTarget)
    ) {
      logger.warning('Cannot post provider authentication error comment: missing target context')
    }

    core.setFailed(PROVIDER_AUTH_SET_FAILED_MESSAGE)
    return finish(1, execution.commentsPosted > 0 ? 'comment' : 'none')
  }

  // For file-convention delivery, the `execution.success → return 0` early
  // path below is bypassed: the delivery assertion must run regardless of
  // execution.success, otherwise a model that wrote no response file (or
  // wrote a malformed one) would still exit the run green (#1154 class).
  if (bootstrap.delivery === 'file-convention') {
    if (bootstrap.responseFilePath == null) {
      core.setFailed('File-convention delivery is active but no response file path was resolved at bootstrap')
      return finish(1)
    }

    const responsePostLogger = createLogger({phase: 'response-post'})
    const responseFileParams = {
      agentContext: routing.agentContext,
      triggerResult: routing.triggerResult,
      responseFilePath: bootstrap.responseFilePath,
      responseFilePathCandidates: bootstrap.responseFilePathCandidates ?? undefined,
      executionSucceeded: execution.success,
    }
    const responsePrecheck = await readAndParseResponseFile(responseFileParams, responsePostLogger)
    let result: Awaited<ReturnType<typeof runResponsePost>>

    if ('success' in responsePrecheck === false) {
      result = responsePrecheck
    } else {
      let deliveryFooter: string | undefined
      // A known execution veto withholds the brokered push entirely -- it is an
      // irreversible commit, and this invocation already knows before delivery that its
      // own execution was not fully observed. See `FinalizePhaseOptions.knownExecutionVeto`.
      //
      // The broker serves a run that holds no credential. A provisioned run (a listed mention event) pushed for itself,
      // so the Action neither reconstructs nor pushes a second copy of its changes.
      if (execution.success === true && knownExecutionVeto === false && bootstrap.credential === 'withhold') {
        const triggerContext = routing.triggerResult.context
        const [owner = '', repo = ''] = routing.agentContext.repo.split('/')
        const eventFacts = {
          eventType: triggerContext.eventType,
          isPullRequest: routing.agentContext.issueType === 'pr',
          authorAssociation: triggerContext.author?.association ?? '',
          commentAuthor: triggerContext.author?.login ?? '',
          issueNumber: routing.agentContext.issueNumber ?? 0,
          owner,
          repo,
        }
        const expectedHeadBranch =
          routing.agentContext.hydratedContext?.type === 'pull_request'
            ? routing.agentContext.hydratedContext.headBranch
            : ''
        const controller = new AbortController()
        let timeout: ReturnType<typeof setTimeout> | undefined

        try {
          // Wall-clock ceiling on the whole brokered-push. The signal aborts the
          // octokit calls promptly; the git subprocess in reconstruction cannot
          // observe an AbortSignal (@actions/exec has no signal option), so this
          // race is the hard bound for a stalled subprocess. The losing promise
          // is abandoned but never leaks: main.ts exits via process.exit(exitCode)
          // once run() resolves, which terminates any still-live git child.
          const brokeredPushPromise = Promise.resolve()
            .then(async () =>
              runBrokeredPush({
                octokit: routing.githubClient,
                execAdapter: createExecAdapter(),
                logger,
                eventFacts,
                trustedHeadSha: bootstrap.trustedHeadSha,
                expectedHeadBranch,
                repoRoot: process.env.GITHUB_WORKSPACE ?? process.cwd(),
                extraPathPrefixes: bootstrap.inputs.brokeredPushExtraPaths,
                isolated: bootstrap.inputs.isolateAgent === true,
                signal: controller.signal,
              }),
            )
            .catch(createUnknownBrokeredPushOutcome)

          const brokeredPush = await Promise.race<BrokeredPushOutcome>([
            brokeredPushPromise,
            // This branch only ever resolves (to fail-loud), never rejects — a
            // load-bearing invariant: the brokered-push promise above also normalizes
            // synchronous throws and rejected promises, so the race can never reject
            // and the abandoned losing promise cannot surface as an unhandled rejection.
            new Promise<BrokeredPushOutcome>(resolve => {
              timeout = setTimeout(() => {
                controller.abort()
                resolve({kind: 'fail-loud', failureClass: 'timeout', reason: BROKERED_PUSH_TIMEOUT_REASON})
              }, BROKERED_PUSH_TIMEOUT_MS)
            }),
          ])

          if (brokeredPush.kind === 'fail-loud') {
            // A timeout that fires after updateRef already landed server-side reports
            // failure for a commit that may exist on the branch — the same accepted
            // non-atomic property as the pushed/response-post ordering below. A re-run
            // reconstructs the updated branch to nothing-to-deliver, so it self-heals.
            const commentTarget = resolveCommentTarget(routing)
            let posted = false
            if (execution.commentsPosted === 0 && isResolvedCommentTarget(commentTarget)) {
              const safeError = formatBrokeredPushError(brokeredPush)
              posted = await postErrorComment(routing, commentTarget, safeError, metrics, logger)
            } else if (execution.commentsPosted === 0 && !isResolvedCommentTarget(commentTarget)) {
              logger.warning('Cannot post brokered push failure comment: missing target context')
            }

            core.setFailed(`Brokered push delivery failed: ${brokeredPush.reason}`)
            return await finish(1, posted ? 'comment' : 'none')
          }

          if (brokeredPush.kind === 'pushed') {
            // Intentional ordering: the commit is pushed before runResponsePost. The
            // commit is the substantive delivery; if response-post later fails the run
            // still exits non-zero, and a re-run reconstructs a clean workspace to
            // nothing-to-deliver rather than double-pushing. Do not reorder to post first.
            deliveryFooter = formatBrokeredPushFooter(brokeredPush)
          }
        } finally {
          if (timeout != null) {
            clearTimeout(timeout)
          }
        }
      }

      const responsePostParams = {
        octokit: routing.githubClient,
        agentContext: routing.agentContext,
        triggerResult: routing.triggerResult,
        botLogin: routing.botLogin,
        responseFilePath: bootstrap.responseFilePath,
        responseFilePathCandidates: bootstrap.responseFilePathCandidates ?? undefined,
        ...(deliveryFooter == null ? {} : {deliveryFooter}),
        ...(knownExecutionVeto ? {knownExecutionVeto} : {}),
        ...(reviewDeliveryReceiptOps == null ? {} : {reviewDeliveryReceiptOps}),
      }

      result = await withSpan(
        (traceSpan ?? NOOP_SPAN).startChild('response post'),
        async () => runResponsePost(responsePostParams, responsePostLogger),
        posted => (posted.delivered ? {outcome: 'succeeded'} : {outcome: 'failed', reason: posted.reason}),
      )
    }

    if (result.delivered === false) {
      // A misplaced verdict is normalized to successful comment delivery by
      // readAndParseResponseFile. Keep every other parse failure fail-closed;
      // unlike missing artifacts, it must not trigger an error-comment fallback.
      if (result.reason === 'file-read-failed') {
        if (execution.success === false && execution.commentsPosted === 0) {
          const commentTarget = resolveCommentTarget(routing)
          if (isResolvedCommentTarget(commentTarget)) {
            const posted = await postErrorComment(
              routing,
              commentTarget,
              formatFileReadFailureFallback(false),
              metrics,
              logger,
            )
            const exitCode = failWithPrimaryExecutionError(execution)
            return finish(exitCode, posted ? 'comment' : 'none')
          } else {
            logger.warning('Cannot post missing-response fallback comment: missing target context')
          }

          const exitCode = failWithPrimaryExecutionError(execution)
          return finish(exitCode)
        }

        if (execution.success === true) {
          core.setFailed(formatFileReadFailureFallback(true))
          return finish(1)
        }
      }

      core.setFailed(
        `Failed to deliver the agent's response from ${path.dirname(bootstrap.responseFilePath)}: ${result.reason} — ${result.detail}`,
      )
      return finish(1)
    }

    responsePostLogger.info('Delivered file-convention response', {kind: result.kind})
    metrics.incrementComments()

    // Delivery succeeded, but the underlying execution may still have failed
    // (e.g. the model wrote a valid response file and then the process
    // exited non-zero for an unrelated reason). Preserve that failure rather
    // than always returning 0.
    if (execution.success === false) {
      if (execution.llmError == null) {
        core.setFailed(`Agent execution failed with exit code ${execution.exitCode}`)
        return finish(execution.exitCode, result.kind)
      }

      // Recoverable LLM error, but the response was already delivered above —
      // posting a second error comment would violate the one-response-per-run
      // invariant. Log and return success; the delivered response wins.
      logger.info('Agent failed with recoverable LLM error, but a response was already delivered', {
        error: execution.llmError.message,
        type: execution.llmError.type,
        durationMs: duration,
      })
      return finish(0, result.kind)
    }

    logger.info('Agent run completed successfully', {durationMs: duration})
    return finish(0, result.kind)
  }

  if (execution.success) {
    logger.info('Agent run completed successfully', {durationMs: duration})
    return finish(0, execution.commentsPosted > 0 ? 'comment' : 'none')
  }

  if (execution.llmError == null) {
    core.setFailed(`Agent execution failed with exit code ${execution.exitCode}`)
    return finish(execution.exitCode, execution.commentsPosted > 0 ? 'comment' : 'none')
  }

  logger.info('Agent failed with recoverable LLM error', {
    error: execution.llmError.message,
    type: execution.llmError.type,
    durationMs: duration,
  })

  const commentTarget = resolveCommentTarget(routing)

  if (isResolvedCommentTarget(commentTarget)) {
    // response-mode: none posts nothing; exit status is unchanged.
    if (bootstrap.delivery === 'none') {
      return finish(0)
    }
    const errorCommentBody = formatErrorComment(execution.llmError)
    const posted = await postErrorComment(routing, commentTarget, errorCommentBody, metrics, logger)
    return finish(0, posted ? 'comment' : 'none', true)
  } else {
    logger.warning('Cannot post error comment: missing target context')
    logger.error('Agent execution failed with no delivery surface to report it', {
      type: execution.llmError.type,
      error: execution.llmError.message,
      suggestedAction: execution.llmError.suggestedAction,
    })
    const failure =
      'Agent execution failed with a recoverable LLM error, and no delivery surface was available to report it.'
    // Only `model_not_found` is built from allowlisted fields (see `classifyModelNotFoundError`), so only its
    // cause is safe to echo into the failure annotation; other types may carry provider-derived text.
    core.setFailed(
      execution.llmError.type === 'model_not_found'
        ? `${failure} Cause: ${execution.llmError.message} ${execution.llmError.suggestedAction ?? ''}`.trim()
        : failure,
    )
    return finish(execution.exitCode === 0 ? 1 : execution.exitCode)
  }
}

/** Backward-compatible exit-code-only facade for phase callers and existing integrations. */
export async function runFinalize(
  bootstrap: BootstrapPhaseResult,
  routing: RoutingPhaseResult,
  cacheRestore: Pick<CacheRestorePhaseResult, 'cacheStatus'>,
  execution: ExecutePhaseResult,
  metrics: MetricsCollector,
  startTime: number,
  logger: Logger,
  options: FinalizePhaseOptions = {},
): Promise<number> {
  const result = await runFinalizeWithResult(
    bootstrap,
    routing,
    cacheRestore,
    execution,
    metrics,
    startTime,
    logger,
    options,
  )
  return result.exitCode
}
