// Operator API contract version — build-time pinned, never negotiated over the wire.
//
// Changelog (latest first):
//   1.17.0 — a bound repository's Discord threads are its sessions (additive). New routes
//            `GET /operator/repos/:owner/:repo/threads` (`OperatorThreadListResponse`) and
//            `GET /operator/repos/:owner/:repo/threads/:threadId/messages` (`OperatorThreadMessagesResponse`).
//            `POST /operator/runs` accepts `threadId` to resume a thread and answers `{runId, threadId}`
//            (`OperatorLaunchRequest`, `OperatorLaunchResponse`), with a 404 for a thread that is not the
//            channel's, 409 `thread-closed` and 503 `discord-unavailable`. `RunSummary` gains an optional
//            `threadId`. Approval frames and the pending-approvals list (`ApprovalRequestDetail`) gain an optional
//            `target`: what a request that is neither a command nor a file names, such as a URL.
//            The gateway and the dashboard deploy as a pair (the pin must be 1.17.0).
//   1.16.0 — `POST /operator/dispatch` joins the contract (additive; the route has been served since gateway
//            v0.106.0, so this names its wire shapes and changes no behavior): `OperatorDispatchRequest`
//            (`{repo, task, idempotencyKey?}`), `OperatorDispatchResponse` (`{outcome}`, with the closed
//            `OperatorDispatchOutcome` union, every member a 200) and `OperatorDispatchErrorBody` (the uniform
//            400, 404, 429 and 500 bodies). Also adds `OPERATOR_CONTRACT_ROUTES`, the routes the gateway serves,
//            pinned by a test to the gateway's own route inventory. The `outcome` union may grow in later MINOR
//            versions: consumers must treat an outcome they do not recognise as not accepted, never as a failure
//            of the request. The gateway and the dashboard deploy as a pair (the dashboard's contract pin must
//            be 1.16.0).
//   1.15.0 — `GET /operator/repos` and `GET /operator/runs` gain a 503 `{error: 'redaction-policy-unavailable'}`
//            (additive, a new status on existing routes, no field changes): while the gateway holds no usable
//            redaction policy (a cold start with no successful load, or a grace window that expired without a
//            refresh) the listings say so instead of answering an empty 200. It is checked after authentication
//            and the rate limit and before any binding is read; the body is fixed, names no repo and counts none.
//            Inside the grace window the last-known-good policy is serving and the listings answer as before.
//            Per-run routes keep the generic 404, and `/operator/health` is unchanged. Clients that do not
//            update in lockstep see a new status code; a non-2xx is already a typed error for the dashboard.
//            The gateway and the dashboard deploy as a pair (the dashboard's contract pin must be 1.15.0).
//   1.14.0 — an optional `waitReason` on `OperatorRunStatus` (additive): while a run drains, the status says why
//            the completion gate has not admitted it yet, as one of `agent-working | awaiting-reply |
//            awaiting-background-task | confirming-completion`. Present only on a `running` status (an approval or
//            question wait takes precedence; terminal runs never carry it), never stored, and never raw text.
//            The enum is closed per version and may grow in later MINOR versions: consumers must treat a value
//            they do not recognise as absent detail, never reject the status. The gateway and the dashboard deploy
//            as a pair (the dashboard's contract pin must be 1.14.0 and it must tolerate the new field).
//   1.13.0 — a new `providerFailureReason` value, `provider-quota-exceeded` (additive): a provider that
//            refused the run for exhausted quota or billing now reports it instead of `unclassified`.
//            The enum is closed per version and may grow in later MINOR versions: consumers must treat a
//            reason they do not recognise as absent detail, never reject the row. The gateway and the
//            dashboard deploy as a pair (the dashboard's contract pin must be 1.13.0 and it must accept
//            the new value).
//   1.12.0 — three additive optional fields, plus two launch BEHAVIOR changes (a client that does not
//            update in lockstep sees them as new status codes):
//            (1) approval push notifications now carry `data.runId` and `route: '/operator#<runId>'`
//            (a deep link to the waiting run; falls back to `/` for a non-conforming ID);
//            (2) `RunSummary.prompt` — the launch prompt of runs started through `POST /operator/runs`
//            (untrusted text; bounded by `OPERATOR_LAUNCH_PROMPT_MAX_LENGTH`, 8,000 UTF-16 code units,
//            raise-only; absent on other surfaces);
//            (3) `providerFailureReason` on `RunSummary` and `OperatorRunStatus` — a closed enum
//            (`provider-auth-unavailable | model-not-available | provider-rejected-request |
//            unclassified`) on FAILED `session-error` runs.
//            Launch behavior changes (`POST /operator/runs`; both checks now run before repo access, so the
//            answer is the same for every repo):
//              - a prompt over 8,000 UTF-16 code units used to return 202 and now returns 400
//                `{error: 'bad request', reason: 'prompt-too-long'}`;
//              - an empty prompt on an unbound or denylisted repo used to return 404 and now returns
//                400 `{error: 'prompt is required'}`.
//   1.11.0 — `RunSummaryStatus` gains `waiting_for_approval` and `waiting_for_question` (additive):
//            `GET /operator/runs` summaries overlay the same registry-derived waiting status as the
//            SSE stream (approval before question, only on a `running` base). Question push
//            notifications now carry `data.runId` and `route: '/operator#<runId>'` (a deep link to the
//            asking run; falls back to `/` for a non-conforming ID).
//   1.10.0 — export `OPERATOR_PUSH_TRIGGER_KINDS` / `OperatorPushTriggerKind` (additive): the closed
//            set of push notification triggers, which is also the wire `data.type`.
//            Also adds the optional `OperatorSessionInfo.push: {status}` (`ready | degraded | unknown`) and
//            `OPERATOR_PUSH_HEALTH_STATUSES` (additive).
//   1.9.0 — pending-question surface: `question` SSE frame, PendingQuestionDTO, answer/skip request
//           types, and the `waiting_for_question` run status (additive). Every question and answer
//           string is untrusted plain text that consumers must render inertly.
//   1.8.0 — checked remote evidence on `checkoutProvenance` and optional `checkoutPreparation`.
//
// Increment policy:
//   MAJOR — breaking change to a frozen type (field removed, renamed, or type narrowed)
//   MINOR — additive change (new optional field, new type added to the surface)
//   PATCH — documentation or typo correction only; no structural change
//
// This constant is the single source of truth. Downstream consumers (e.g. the dashboard)
// pin this value; no second copy should exist. Human-bumped on breaking changes, like
// STORAGE_VERSION in packages/runtime/src/shared/constants.ts.
//
// Security constraint: the version is BUILD-TIME pinned and is never supplied or
// negotiated over the wire. Any endpoint reading a version header must reject
// unrecognized versions fail-closed.
export const OPERATOR_CONTRACT_VERSION = '1.17.0'
