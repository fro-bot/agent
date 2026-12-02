---
title: A submission failure does not prove the work never started when observation began first
date: 2026-08-08
category: logic-errors
module: agent-execution
problem_type: logic_error
component: service_object
symptoms:
  - "A retried request repeats work the server had already accepted and begun"
  - "Artifacts detected during a failed attempt are missing from the result"
  - "The failure classification contradicts activity visible in the event stream"
root_cause: logic_error
resolution_type: code_fix
severity: high
tags:
  - retry
  - classification
  - sse
  - idempotency
  - transport-error
---

## Problem

The agent retry path classified an attempt from the return value of the submit call alone. A submission failure meant "the prompt was never accepted", which in turn licensed resending the original prompt — the one operation that can duplicate work.

That inference is only valid if a submission failure proves the server never received the request. It does not. A transport error on the _response_ path is indistinguishable, from the client, from a transport error on the _request_ path. In the first case the turn is already running.

The code had the evidence to tell the difference: the event stream is subscribed _before_ submission, deliberately, because the agent can start working before the submit call returns. Reading only the submit call's return value discarded what that stream had already observed, including the artifacts it detected.

## Symptoms

- A second attempt sends the original request into a session already executing the first.
- Artifacts (comment URLs, commit SHAs) detected during the failed turn are absent from the final result, because the discarded stream result was the only place they lived.
- Nothing looks wrong in logs: the submit error is real and retryable, and the retry is the documented behavior.

## What Didn't Work

**Reasoning from the classification's name.** `submit_failed` reads like "nothing happened", and that reading is what makes it feel safe to replay. The name describes which call reported the error, not which side effects occurred.

**Trusting the error's retryability.** `retryable: true` is a statement about the transport, not about idempotency. It says the request may succeed if repeated; it says nothing about whether the previous one already took effect.

## Solution

Consult the observation that was already running before deciding what the failure means. `runPromptAttemptV2` (`src/features/agent/retry-v2.ts`) records whether the current turn showed any activity and reduces the failure with that evidence:

```ts
const turnEvidence: TurnEvidence = {accepted: tracker.firstMeaningfulEventReceived}
const reduced = reduceAttemptOutcome({settlement: {kind: 'failure-observed'}, failures}, null, turnEvidence)
```

`outcomeForFailure` in `src/features/agent/attempt-outcome.ts` then classifies a submission failure by that evidence:

```ts
// source === 'submission'
if (!turnEvidence.accepted) return 'submit_failed'
return failure.llmError?.retryable === true ? 'turn_failed_retryable' : 'turn_failed_terminal'
```

If current-turn activity was observed, the turn was accepted regardless of what the submit call reported. It is reclassified as a failed turn, and the observed `eventStreamResult` is kept, so artifacts detected during that turn survive. Only `submit_failed` before any acceptance lets `executeOpenCodeV2` (`src/features/agent/execution-v2.ts`) send the original prompt again. A turn that fails after the prompt was accepted ends the run: V2 has no continuation prompt (see `src/features/agent/AGENTS.md`).

An ambiguous POST failure is never replayed, whatever the stream saw. A transport (`network`) failure of the prompt POST cannot be told from one after admission, so `startPrompt` in `prompt-sender-v2.ts` returns a non-retryable `submit_failed` result flagged `sendUncertain`. `canResendOriginalPrompt` needs `llmError.retryable === true`, so it is false even when the stream showed no activity. The run fails and the caller declines the save. A refused or answered request (a 429, a 5xx, an auth failure) keeps its own classification, and a failure before the send (the event subscription) stays retryable. Tests: `attempt-outcome.test.ts` pins the classification (`submission failure before the turn was accepted reports submit_failed`, and the `complement` case above). `execution-v2.test.ts` pins the single POST (`never sends the prompt again, fails the run, and reports the send as uncertain`, and `does not resend it either when a retryable turn failure arrives alongside, and that failure was observed`).

The tracker is created per attempt (`createActivityTrackerV2`), so `firstMeaningfulEventReceived` cannot be satisfied by activity from a previous turn.

## Why This Works

The window between "server accepted the request" and "client learned the outcome" is unobservable from the return value alone — that is what a transport failure means. But it is not unobservable from the _stream_, which is why the stream is subscribed first. The fix stops treating one channel's silence as authoritative when a second channel is already reporting.

## Prevention

- **When observation starts before an operation, the operation's failure is not the whole story.** Before treating a failed call as "never happened", ask what else was watching during that call, and consult it.
- **Separate "which call reported the error" from "what side effects occurred."** They are different facts and only the second one licenses a replay.
- **Retryable means safe to repeat only when the operation is idempotent.** For non-idempotent work, transport retryability and replay safety are independent questions.
- **Test the accepted-then-failed interleaving explicitly.** A test that only covers a clean submit failure will pass against the broken classification. Drive stream activity first, _then_ fail the submit, and assert the outcome is a failed turn, not `submit_failed`, so the original request is not sent again (`attempt-outcome.test.ts`, `complement: the same submission failure after the turn was accepted folds into turn_failed_* instead`).

## Related Issues

- [Terminal outcomes must survive deadline cleanup](terminal-outcomes-must-survive-deadline-cleanup-2026-07-24.md) — the mirror case: that one protects an outcome already decided, this one is about deciding correctly in the first place.
- [Absence of an outcome is not a failed outcome](../workflow-issues/absence-of-outcome-is-not-a-failed-outcome-2026-08-07.md) — the same distinction between missing evidence and observed fact, applied to scoring.
- Found by two independent reviewers during PR #1343; the mechanism was visible in the code's own comment.
