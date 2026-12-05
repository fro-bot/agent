import type {OutputModeMigrationState, TokenUsage} from '@fro-bot/runtime'
import type {CacheSaveStateValue} from '../../shared/cache-save-result.js'
import type {ActionOutputs} from '../../shared/types.js'
import type {InvocationOutcome} from '../outcome.js'
import * as core from '@actions/core'
import {serializeBrokeredPushAllowlist} from '../../features/delegated/brokered-push-validation.js'

export function setOutputModeMigration(outputModeMigration: OutputModeMigrationState): void {
  core.setOutput('output-mode-migration', JSON.stringify(outputModeMigration))
}

/**
 * Set action outputs for GitHub Actions.
 *
 * @param outputs - The outputs to set
 */
export function setActionOutputs(outputs: ActionOutputs): void {
  core.setOutput('session-id', outputs.sessionId ?? '')
  core.setOutput('resolved-output-mode', outputs.resolvedOutputMode ?? '')
  core.setOutput('delivery-kind', outputs.deliveryKind)
  if (outputs.outputModeMigration != null) {
    setOutputModeMigration(outputs.outputModeMigration)
  }
  core.setOutput(
    'brokered-push-allowlist',
    outputs.brokeredPushAllowlist == null ? '' : serializeBrokeredPushAllowlist(outputs.brokeredPushAllowlist),
  )
  core.setOutput('cache-status', outputs.cacheStatus)
  core.setOutput('duration', outputs.duration)
}

export function setDeliveryKindOutput(deliveryKind: ActionOutputs['deliveryKind']): void {
  core.setOutput('delivery-kind', deliveryKind)
}

/**
 * Sets the `invocation-outcome` output: `succeeded`, `incomplete` (a useful result may
 * exist, but this invocation could not certify completion), `failed`, or `skipped` (this
 * invocation intentionally attempted no delivery -- see `InvocationOutcome`'s doc).
 * Standalone for the same reason `setCacheSaveResultOutput` is: the FINAL outcome
 * (`src/harness/outcome.ts`) is only known after `runCleanup` returns its teardown safety
 * evidence, which happens after `runFinalizeWithResult` (which calls `setActionOutputs`)
 * has already run.
 */
export function setInvocationOutcomeOutput(outcome: InvocationOutcome): void {
  core.setOutput('invocation-outcome', outcome)
}

/**
 * Sets the `cache-save-result` output. Called directly from `cleanup.ts` rather than
 * folded into `setActionOutputs`/`ActionOutputs` (which comes from `@fro-bot/runtime` and
 * is out of this layer's reach) -- `runFinalizeWithResult` (which calls `setActionOutputs`)
 * runs before `runCleanup`, and the cache save has not happened yet when finalize writes
 * its outputs. This is a standalone setter for the same reason `setDeliveryKindOutput`
 * is: the value it carries is only known after `setActionOutputs`'s own call site has
 * already run.
 *
 * Not called from the post-action hook: post-hook outputs are written to a step-scoped
 * `GITHUB_OUTPUT` file (`core.setOutput`, `@actions/core/lib/core.js`), but `post:` runs
 * after every other step in the job, so no later step could ever read a value set there
 * regardless of whether the write itself succeeds. See the comment at the `post.ts` retry
 * call site.
 */
export function setCacheSaveResultOutput(value: CacheSaveStateValue): void {
  core.setOutput('cache-save-result', value)
}

/**
 * What the run knows of its own usage, in the shape `ExecutePhaseResult` already carries it. `tokenUsage: null` means no
 * turn's usage could be read; `cost` and `model` are `null` when unknown, independently of the tokens.
 */
export interface RunUsageSnapshot {
  readonly tokenUsage: TokenUsage | null
  readonly cost: number | null
  readonly model: string | null
}

/** The usage outputs as strings, in the order the log line prints them. Unknown is `''`, never `0`. */
export interface UsageOutputValues {
  readonly model: string
  readonly tokensInput: string
  readonly tokensOutput: string
  readonly tokensCacheRead: string
  readonly tokensCacheWrite: string
  readonly costUsd: string
}

/** The model as one token of the log line: whitespace, control characters and `=` (the field separators) become `_`. */
function sanitizeModel(model: string): string {
  return model.replaceAll(/[\s=\p{Cc}]/gu, '_')
}

/** `String(cost)` switches to exponent notation below 1e-6; an output must stay a plain decimal. */
function formatCostUsd(cost: number): string {
  const text = String(cost)
  const match = /^(\d+)(?:\.(\d+))?e([+-]\d+)$/.exec(text)
  if (match === null) return text
  const [, whole = '', fraction = '', exponent = '0'] = match
  const digits = `${whole}${fraction}`
  // The decimal point sits `whole.length` digits in; the exponent moves it.
  const point = whole.length + Number(exponent)
  if (point <= 0) return `0.${'0'.repeat(-point)}${digits}`
  return point >= digits.length
    ? `${digits}${'0'.repeat(point - digits.length)}`
    : `${digits.slice(0, point)}.${digits.slice(point)}`
}

/**
 * The usage outputs of a run, or `null` when the run has none to report at all.
 *
 * `model` is the final root session's, whichever models its children used, and is published whether or not the counters
 * are: an unreadable child blanks the totals, not the model. Counters are `''` unless the totals are complete, and
 * unreported cost is `''` too, so a missing price never reads as $0; `0` only when the run reported zero. Token counts
 * are this invocation's, including delegated subagents.
 */
export function formatUsageOutputs(usage: RunUsageSnapshot | null): UsageOutputValues | null {
  if (usage === null) return null
  const model = sanitizeModel(usage.model ?? '')
  if (usage.tokenUsage === null) {
    return {model, tokensInput: '', tokensOutput: '', tokensCacheRead: '', tokensCacheWrite: '', costUsd: ''}
  }
  const {input, output, cache} = usage.tokenUsage
  return {
    model,
    tokensInput: String(input),
    tokensOutput: String(output),
    tokensCacheRead: String(cache.read),
    tokensCacheWrite: String(cache.write),
    costUsd: usage.cost === null || !Number.isFinite(usage.cost) ? '' : formatCostUsd(usage.cost),
  }
}

/** The one greppable log line: `gh run view --log | grep 'fro-bot usage:'`. The format is a contract; do not reorder. */
export function formatUsageLogLine(values: UsageOutputValues): string {
  return (
    `fro-bot usage: model=${values.model} tokens-input=${values.tokensInput} tokens-output=${values.tokensOutput} ` +
    `tokens-cache-read=${values.tokensCacheRead} tokens-cache-write=${values.tokensCacheWrite} ` +
    `cost-usd=${values.costUsd} scope=invocation`
  )
}

/**
 * Sets the usage outputs and logs the usage line, both from the one snapshot passed in.
 *
 * Standalone, like `setInvocationOutcomeOutput`: `ActionOutputs` comes from `@fro-bot/runtime`, and the usage is the
 * run's final one (after background work settled), so it is passed in rather than read from a collector. With no usage
 * known every output is `''` (as `session-id` is when unknown). Without complete totals the counters are `''`, the model is
 * still set when known, and no line is logged. The line goes through
 * `core.info`, not the injected JSON logger, so it reaches the step log as plain text.
 */
export function setUsageOutputs(usage: RunUsageSnapshot | null): void {
  const values = formatUsageOutputs(usage)
  core.setOutput('model', values?.model ?? '')
  core.setOutput('tokens-input', values?.tokensInput ?? '')
  core.setOutput('tokens-output', values?.tokensOutput ?? '')
  core.setOutput('tokens-cache-read', values?.tokensCacheRead ?? '')
  core.setOutput('tokens-cache-write', values?.tokensCacheWrite ?? '')
  core.setOutput('cost-usd', values?.costUsd ?? '')
  // The line reports counters; with none to report there is nothing to compare, and no line is written.
  if (values !== null && usage?.tokenUsage != null) core.info(formatUsageLogLine(values))
}
