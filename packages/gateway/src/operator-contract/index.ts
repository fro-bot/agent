/**
 * Single public import authority for the operator API contract.
 *
 * The gateway owns this contract. Downstream consumers (e.g. the dashboard) pin
 * OPERATOR_CONTRACT_VERSION and import all operator-surface types from this barrel.
 *
 * Design constraints:
 * - Effect Schema is never part of the exported surface (plain TS + Result only).
 * - All exported types are transport-stable; internal coordination fields are excluded
 *   by construction.
 * - The contract version is build-time pinned and never negotiated over the wire.
 *
 * Later units will grow this barrel as identity, run-status, approval, response, and
 * redaction modules land.
 */

export type {PendingApprovalDTO} from '../approvals/registry.js'
export type {ApprovalFrameData, ApprovalRequestDetail} from './approval-frame.js'
export type {DecisionInput, OperatorDecisionState, PermissionReply} from './approval.js'
export {toOperatorDecisionState} from './approval.js'
export type {
  OperatorDispatchErrorBody,
  OperatorDispatchOutcome,
  OperatorDispatchRequest,
  OperatorDispatchResponse,
} from './dispatch.js'
export type {OperatorIdentity} from './identity.js'
export {
  OPERATOR_LAUNCH_PROMPT_MAX_LENGTH,
  OPERATOR_LAUNCH_PROMPT_TOO_LONG,
  OPERATOR_PROMPT_DETAILS_KEY,
  projectOperatorLaunchPrompt,
} from './launch-prompt.js'
export type {OperatorLaunchPromptRejectionReason} from './launch-prompt.js'
export type {OperatorOutputFrame} from './output.js'
export {
  parseOperatorCancelResponse,
  parseOperatorCsrfToken,
  parseOperatorError,
  parseOperatorOk,
  parseOperatorPushSubscribeRequest,
  parseOperatorPushUnsubscribeRequest,
  parseOperatorPushVapidKeyResponse,
  parseOperatorSessionInfo,
} from './parse.js'
export type {
  OperatorCheckoutHead,
  OperatorCheckoutObservation,
  OperatorCheckoutOperation,
  OperatorCheckoutPreparation,
  OperatorCheckoutPreparationFailed,
  OperatorCheckoutPreparationRefused,
  OperatorCheckoutProvenance,
  OperatorLayoutRefusalReason,
  OperatorObstructionKind,
  OperatorRemoteFreshness,
  OperatorUpdateFailureReason,
  OperatorWorktreeState,
} from './provenance.js'
export {parseOperatorCheckoutPreparation, parseOperatorCheckoutProvenance} from './provenance.js'
export type {OperatorProviderFailureReason} from './provider-failure-reason.js'
export {
  OPERATOR_PROVIDER_FAILURE_REASONS,
  parseOperatorProviderFailureReason,
  PROVIDER_FAILURE_REASON_DETAILS_KEY,
  PROVIDER_FAILURE_REASON_TO_OPERATOR,
  toOperatorProviderFailureReason,
} from './provider-failure-reason.js'
export type {
  PendingQuestionDTO,
  PendingQuestionsResponse,
  QuestionAnswerChoice,
  QuestionAnswerRequest,
  QuestionDecisionErrorResponse,
  QuestionDecisionInvalidReason,
  QuestionDecisionRequest,
  QuestionDecisionResponse,
  QuestionFrameData,
  QuestionOptionDetail,
  QuestionPromptDetail,
  QuestionRequestDetail,
  QuestionSkipRequest,
} from './question-frame.js'
export {assertRedactionApplied, AUTHORIZATION_OBLIGATION, REDACTION_OBLIGATION} from './redaction.js'
export type {RedactionContext} from './redaction.js'
export type {RepoSummary} from './repo-summary.js'
export {toRepoSummary} from './repo-summary.js'
export {OPERATOR_PUSH_TRIGGER_KINDS} from './responses.js'
export type {
  OperatorCancelResponse,
  OperatorCsrfToken,
  OperatorError,
  OperatorOk,
  OperatorPushHealth,
  OperatorPushHealthStatus,
  OperatorPushInactiveReason,
  OperatorPushSubscribeRequest,
  OperatorPushSubscriptionListResponse,
  OperatorPushSubscriptionMetadata,
  OperatorPushTriggerKind,
  OperatorPushUnsubscribeRequest,
  OperatorPushVapidKeyResponse,
  OperatorSessionInfo,
} from './responses.js'
export {OPERATOR_PUSH_HEALTH_STATUSES} from './responses.js'
export {OPERATOR_CONTRACT_ROUTES} from './routes.js'
export type {OperatorContractRoute} from './routes.js'
export type {
  OperatorFailureKind,
  OperatorRunStatus,
  OperatorWebStatus,
  RunPhase,
  RunStatusRepoKey,
  Surface,
} from './run-status.js'
export {toOperatorFailureKind, toOperatorRunStatus} from './run-status.js'
export type {RunSummary, RunSummaryStatus} from './run-summary.js'
export {toRunSummary} from './run-summary.js'
export {OPERATOR_DISCORD_UNAVAILABLE, OPERATOR_THREAD_CLOSED} from './threads.js'
export type {
  OperatorLaunchRequest,
  OperatorLaunchResponse,
  OperatorThreadListResponse,
  OperatorThreadMessage,
  OperatorThreadMessagesResponse,
  OperatorThreadSummary,
} from './threads.js'
export {OPERATOR_CONTRACT_VERSION} from './version.js'
export type {OperatorWaitReason} from './wait-reason.js'
export {isOperatorWaitReason, OPERATOR_WAIT_REASONS, toOperatorWaitReason} from './wait-reason.js'
