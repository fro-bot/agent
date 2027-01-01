/**
 * Provider-failure labelling for the OpenCode V2 event loop.
 *
 * V2 reports a terminal failure as `session.execution.failed` with a structured error `{type, message, status,
 * retryAfterMs}` (`packages/schema/src/session-error.ts`). The shared classifier (`classifyProviderFailure`) takes a
 * typed signal, so the V2 error is mapped onto it field by field. Classification reads
 * upstream fields but NEVER returns them: every result is a closed, fixed `reason`. The error `type` and `message` are
 * provider- or plugin-controlled, so the logged error name is always `unknown`, never the upstream string.
 *
 * The error `type` is the structured evidence for auth: `provider.auth` is mapped onto the classifier's `ProviderAuthError`
 * name whatever the provider's message says. Every other type is passed on unchanged and judged by the shared rules.
 *
 * A retry (`session.retry.scheduled`) is never a failure here. V1 stopped on a retry only when the structured
 * `action.reason` said the model could never be served. The V2 retry event carries the retried error and no such
 * action, and the message of a retried (often 5xx) failure is not evidence the retry is hopeless, so the loop keeps
 * waiting and lets the terminal event decide.
 */

import type {ProviderFailureKind, V2ErrorInfo} from '@fro-bot/runtime'

import {classifyProviderFailure, terminalSignalFromPayload} from '@fro-bot/runtime'

/** Closed set of operator-safe failure reasons. Nothing provider-controlled can become one. */
export type ProviderFailureReason =
  | 'provider auth unavailable'
  | 'model not available'
  | 'provider quota exceeded'
  | 'model provider rejected the request'
  | 'session error'

/**
 * Closed set of values `errorName` can take: an OpenCode error class the classifier recognizes (v1.19.0:
 * `packages/core/src/v1/session.ts`), or one of three source markers.
 */
export type ProviderFailureErrorName =
  | 'ProviderAuthError'
  | 'APIError'
  | 'UnknownError'
  | 'MessageAbortedError'
  | 'MessageOutputLengthError'
  | 'ContextOverflowError'
  | 'StructuredOutputError'
  | 'ContentFilterError'
  | 'retry-status'
  | 'error-text'
  | 'unknown'

export interface ProviderFailure {
  /** Fixed text, safe for failure messages, logs and operator surfaces. */
  readonly reason: ProviderFailureReason
  /** Allowlisted error class or source marker for logging. Upstream strings never pass through. */
  readonly errorName: ProviderFailureErrorName
  /** The request is longer than the model's context: the conversation has outgrown it. */
  readonly conversationTooLong?: true
  /** What the user is told for a used-up quota or spend limit. Fixed text and a wait, nothing of the provider's. */
  readonly reply?: string
}

function toReason(kind: ProviderFailureKind): ProviderFailureReason {
  switch (kind) {
    case 'auth':
      return 'provider auth unavailable'
    case 'quota':
      return 'provider quota exceeded'
    case 'model-not-found':
      return 'model not available'
    case 'unclassified':
    case 'context-overflow':
    case 'aborted':
      return 'session error'
  }
}

/** The V2 error type the server uses for a rejected credential (`to-session-error.ts`: `providerError("provider.auth")`). */
const V2_PROVIDER_AUTH_TYPE = 'provider.auth'
const PROVIDER_AUTH_NAME = 'ProviderAuthError'

/** V2 error types for a used-up quota, spend limit or subscription. A rate limit is retried and is not one. */
const V2_QUOTA_TYPE = /^provider\.(?:quota|go-access|go-active|(?!rate-)[a-z-]+-limit)$/

/**
 * Format a millisecond duration as a human-readable string for user-facing
 * timeout messages. Produces accurate compound minute+second strings for
 * non-integral minutes; falls back to seconds for sub-minute values.
 *
 * Examples:
 *   45_000  → "45 seconds"
 *   60_000  → "1 minute"
 *   90_000  → "1 minute 30 seconds"
 *   600_000 → "10 minutes"
 */
export function formatTimeoutDuration(ms: number): string {
  const totalSeconds = Math.round(ms / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const remainingSeconds = totalSeconds % 60
  if (minutes >= 1) {
    const minutePart = `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`
    if (remainingSeconds === 0) return minutePart
    return `${minutePart} ${remainingSeconds} ${remainingSeconds === 1 ? 'second' : 'seconds'}`
  }
  return `${totalSeconds} ${totalSeconds === 1 ? 'second' : 'seconds'}`
}

/** A wait in plain words, such as "in about 3 hours": the thread's text is also shown where Discord's markup is not. */
export function inAbout(ms: number): string {
  const [size, unit] =
    ms < 60_000
      ? [1_000, 'second']
      : ms < 3_600_000
        ? [60_000, 'minute']
        : ms < 86_400_000
          ? [3_600_000, 'hour']
          : [86_400_000, 'day']
  const count = Math.max(1, Math.round(ms / size))
  return `in about ${count} ${unit}${count === 1 ? '' : 's'}`
}

function quotaReply(retryAfterMs: number | null): string {
  return retryAfterMs === null
    ? 'The model provider refused the request because of its quota or billing. Check the account or switch models.'
    : `The model's usage limit is reached. It resets ${inAbout(retryAfterMs)}.`
}

/** Label a V2 execution failure. Total: an unrecognized error still yields a fixed reason. */
export function failureFromV2Error(error: V2ErrorInfo): ProviderFailure {
  const classification = classifyProviderFailure(
    terminalSignalFromPayload({
      name: error.type === V2_PROVIDER_AUTH_TYPE ? PROVIDER_AUTH_NAME : error.type,
      message: error.message,
      ...(error.status === null ? {} : {status: error.status}),
    }),
  )
  const kind = V2_QUOTA_TYPE.test(error.type) ? 'quota' : classification.kind
  return {
    reason: toReason(kind),
    errorName: 'unknown',
    ...(kind === 'quota' ? {reply: quotaReply(error.retryAfterMs)} : {}),
    ...(classification.kind === 'context-overflow' ? {conversationTooLong: true} : {}),
  }
}
