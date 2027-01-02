import type {
  ClassificationPath,
  ErrorInfo,
  EventType,
  OutputModeMigrationState,
  OutputModeRequestState,
  OwnershipLedger,
} from '@fro-bot/runtime'
import type {LiveObservationV2} from '../../features/agent/live-observation-v2.js'
import type {ExecutionConfig, PromptOptions} from '../../features/agent/types.js'
import type {UsageSource} from '../../features/agent/usage-v2.js'
import type {MetricsCollector} from '../../features/observability/index.js'
import type {LifecycleSpan} from '../../shared/lifecycle-tracer.js'
import type {OutputMode, ResolvedOutputMode, TokenUsage} from '../../shared/types.js'
import type {BootstrapPhaseResult} from './bootstrap.js'
import type {BrokeredPushPlan} from './brokered-push-plan.js'
import type {CacheRestorePhaseResult} from './cache-restore.js'
import type {RoutingPhaseResult} from './routing.js'
import type {SessionPrepPhaseResult} from './session-prep.js'
import process from 'node:process'
import * as core from '@actions/core'
import {createOwnershipLedger} from '@fro-bot/runtime'
import {executeOpenCodeV2} from '../../features/agent/execution-v2.js'
import {resolveOutputMode} from '../../features/agent/index.js'
import {resolveResponseSurface} from '../../features/agent/response-file.js'
import {BOT_LOGIN_FALLBACK} from '../../services/github/client.js'
import {createLogger} from '../../shared/logger.js'
import {STATE_KEYS} from '../config/state-keys.js'
import {resolveBrokeredPushPlan} from './brokered-push-plan.js'

export interface ExecutePhaseResult {
  readonly success: boolean
  readonly exitCode: number
  readonly sessionId: string | null
  readonly error: string | null
  readonly tokenUsage: TokenUsage | null
  readonly model: string | null
  readonly cost: number | null
  readonly prsCreated: readonly string[]
  readonly commitsCreated: readonly string[]
  readonly commentsPosted: number
  readonly llmError: ErrorInfo | null
  readonly classificationPath?: ClassificationPath
  readonly resolvedOutputMode: ResolvedOutputMode | null
  readonly outputModeMigration: OutputModeMigrationState
  /** V2 only. The event observation a successful run keeps open for the release to stop (see `live-observation-v2.ts`). */
  readonly liveObservation?: LiveObservationV2
  /** V2 only. The session tree whose usage this invocation accounts for, read once by the release. */
  readonly usageSource?: UsageSource
  /**
   * V2 only. The prompt POST failed after it may have reached the server (see `AttemptResultV2.sendUncertain`): it was not
   * resent, the run failed, and what the session holds cannot be vouched for. `run.ts` declines the save and vetoes
   * publication for it.
   */
  readonly sendUncertain?: boolean
  /**
   * The ownership ledger backing this phase's session. Absent only when
   * execution was skipped entirely (`SKIP_AGENT_EXECUTION=true`). Threaded to
   * `runDrain` by the caller (plan Unit 11).
   */
  readonly ownershipLedger?: OwnershipLedger
  /**
   * `true` when the event stream observing this phase's execution recorded an unexpected
   * discontinuity (`AgentResult.observationGap`). Feeds
   * `InvocationVerificationFacts.observationGap` in `src/harness/outcome.ts`.
   */
  readonly observationGap: boolean
  /**
   * Wall-clock time spent inside this phase, in milliseconds. `runDrain`'s caller subtracts this
   * from the invocation's total timeout to compute the remaining drain
   * budget -- "one deadline covers execution and drain" (plan Unit 10).
   */
  readonly executionDurationMs: number
}

export function resolveRequestedOutputModeState(): OutputModeRequestState {
  const rawOutputMode = core.getInput('output-mode').trim().toLowerCase()

  if (rawOutputMode.length === 0) {
    return 'omitted'
  }

  if (rawOutputMode === 'auto') {
    return 'auto'
  }

  // Inputs are validated before this phase, so any non-empty non-auto value is
  // one of the explicit modes.
  return 'explicit'
}

function resolveOutputModeMigration(
  eventType: EventType,
  configuredMode: OutputMode,
  requested: OutputModeRequestState,
): OutputModeMigrationState {
  const resolved = resolveOutputMode(eventType, configuredMode)

  return {
    requested,
    resolved,
  }
}

export async function runExecute(
  bootstrap: BootstrapPhaseResult,
  routing: RoutingPhaseResult,
  cacheRestore: CacheRestorePhaseResult,
  sessionPrep: SessionPrepPhaseResult,
  metrics: MetricsCollector,
  // Resolved once per invocation (run.ts) and shared with finalize; defaults to resolving here for callers
  // that do not thread it. Either way the prompt and the broker read the same decision.
  brokeredPushPlan: BrokeredPushPlan = resolveBrokeredPushPlan(bootstrap, routing),
  // The `execution` phase's span. An execution deadline adds what the root was doing to it; the no-op span of an untraced
  // run, or no span at all, makes that nothing.
  traceSpan?: LifecycleSpan,
  // Runs once, just before the agent starts. It must not throw.
  beforeAgent?: (outputMode: OutputModeMigrationState) => Promise<void>,
): Promise<ExecutePhaseResult> {
  const outputModeMigration = resolveOutputModeMigration(
    routing.triggerResult.context.eventType,
    bootstrap.inputs.outputMode,
    resolveRequestedOutputModeState(),
  )
  const resolvedOutputMode = outputModeMigration.resolved

  const promptOptions: PromptOptions = {
    context: routing.agentContext,
    customPrompt: bootstrap.inputs.prompt,
    systemPromptAppend: bootstrap.inputs.systemPromptAppend,
    cacheStatus: cacheRestore.cacheStatus,
    sessionContext: {
      recentSessions: sessionPrep.recentSessions,
      priorWorkContext: sessionPrep.priorWorkContext,
    },
    logicalKey: sessionPrep.logicalKey ?? null,
    isContinuation: sessionPrep.isContinuation,
    currentThreadSessionId: sessionPrep.continueSessionId ?? null,
    triggerContext: routing.triggerResult.context,
    botLogin:
      routing.botLogin == null ? null : {login: routing.botLogin, verified: routing.botLogin !== BOT_LOGIN_FALLBACK},
    resolvedOutputMode,
    fileParts: sessionPrep.attachmentResult?.fileParts,
    responseMode: bootstrap.inputs.responseMode,
    responseDelivery: bootstrap.delivery,
    responseFilePath: bootstrap.responseFilePath,
    expectDelivery: bootstrap.expectDelivery,
    deliveryReceiptPath: bootstrap.deliveryReceiptPath ?? null,
    responseSurface: resolveResponseSurface(routing.agentContext, routing.triggerResult.context),
    brokeredPushActive: brokeredPushPlan.eligible,
    credentialProvisioned: bootstrap.credential === 'provision',
  }

  const skipExecution = process.env.SKIP_AGENT_EXECUTION === 'true'
  // Ahead of the clock, so what it takes does not come out of the execution deadline.
  if (!skipExecution) await beforeAgent?.(outputModeMigration)
  const executionStartTime = Date.now()

  let result: ExecutePhaseResult
  if (skipExecution) {
    bootstrap.logger.info('Skipping agent execution (SKIP_AGENT_EXECUTION=true)')
    result = {
      success: true,
      exitCode: 0,
      sessionId: null,
      error: null,
      tokenUsage: null,
      model: null,
      cost: null,
      prsCreated: [],
      commitsCreated: [],
      commentsPosted: 0,
      llmError: null,
      resolvedOutputMode,
      outputModeMigration,
      observationGap: false,
      executionDurationMs: 0,
    }
  } else {
    const execLogger = createLogger({phase: 'execution'})
    execLogger.info('Starting OpenCode execution', {
      logicalKey: sessionPrep.logicalKey?.key ?? null,
      continueSessionId: sessionPrep.continueSessionId,
    })

    const executionConfig: ExecutionConfig = {
      agent: bootstrap.inputs.agent,
      model: bootstrap.inputs.model,
      timeoutMs: bootstrap.inputs.timeoutMs,
      continueSessionId: sessionPrep.continueSessionId ?? undefined,
      sessionTitle: sessionPrep.sessionTitle ?? undefined,
    }

    // One ledger per invocation, not per attempt: constructed once here and threaded
    // through to every LLM retry attempt inside `executeOpenCodeV2` (plan Unit 11, Part 1
    // and Part 2).
    const ledger = createOwnershipLedger()
    const execResult = await executeOpenCodeV2(
      promptOptions,
      execLogger,
      executionConfig,
      cacheRestore.serverHandle,
      ledger,
      undefined,
      traceSpan,
    )

    result = {
      ...execResult,
      resolvedOutputMode,
      outputModeMigration,
      ownershipLedger: ledger,
      // Overwritten by the final return below once the whole phase has finished.
      executionDurationMs: 0,
    }

    execLogger.info('Completed OpenCode execution', {
      success: result.success,
      sessionId: result.sessionId,
      logicalKey: sessionPrep.logicalKey?.key ?? null,
    })
  }

  if (result.sessionId != null) {
    core.saveState(STATE_KEYS.SESSION_ID, result.sessionId)
    metrics.addSessionCreated(result.sessionId)
  }
  if (result.tokenUsage != null) {
    metrics.setTokenUsage(result.tokenUsage, result.model, result.cost)
  }
  if (result.llmError != null) {
    metrics.recordError(
      result.llmError.type,
      result.llmError.message,
      result.llmError.retryable,
      result.classificationPath,
      result.llmError.suggestedAction,
    )
  }
  for (const pr of result.prsCreated) {
    metrics.addPRCreated(pr)
  }
  for (const commit of result.commitsCreated) {
    metrics.addCommitCreated(commit)
  }
  for (let i = 0; i < result.commentsPosted; i++) {
    metrics.incrementComments()
  }

  return {
    ...result,
    executionDurationMs: Date.now() - executionStartTime,
  }
}

/**
 * What draining owned background work left behind. `release-v2.ts` produces it for the V2 release, and `run.ts` reads
 * it to decide whether the run is complete: drain finishes before anything publishes, persists, or releases.
 */
export interface DrainOutcome {
  /** `true` once the deadline was reached before the ledger fully drained. */
  readonly expired: boolean
  /** Entries a cancellation request was issued for (only non-zero when `expired`). */
  readonly cancelledCount: number
  /** Entries a post-cancellation reconciliation pass positively confirmed had stopped. */
  readonly settledCount: number
  /** `ledger.unknown()` at return -- entries neither settled nor confirmed cancelled. */
  readonly unknownCount: number
}

/** Reserve of the invocation's total timeout set aside for teardown after drain returns. */
export const DEFAULT_DRAIN_TEARDOWN_RESERVE_MS = 30_000

/**
 * Remaining drain budget: the invocation's total timeout, minus what
 * execution already spent, minus the teardown reserve. The 30-second reserve
 * is measured from real teardown runs (5.1s and 14.7s observed, S3 session
 * sync dominating at up to 10.2s) and is deliberately overridable -- it
 * predates drain existing and is provisional until re-measured from the
 * drain tail (see plan "Deferred to Separate Tasks").
 *
 * A total timeout of 0 means the Action sets no deadline, so drain has none
 * either: the budget is `Number.POSITIVE_INFINITY` (the convention
 * `createExecutionDeadline().remainingMs()` uses) and the wait loop polls at
 * its normal cadence until the owned work settles. Only the workflow's
 * `timeout-minutes` or GitHub's own limit can stop it.
 */
export function computeDrainDeadlineMs(
  totalTimeoutMs: number,
  executionDurationMs: number,
  teardownReserveMs: number = DEFAULT_DRAIN_TEARDOWN_RESERVE_MS,
): number {
  if (totalTimeoutMs <= 0) return Number.POSITIVE_INFINITY
  return Math.max(0, totalTimeoutMs - teardownReserveMs - executionDurationMs)
}
