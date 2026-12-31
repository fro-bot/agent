---
title: Classifying an abort by AbortSignal.any's composite reason is racy — use a side-channel
date: 2026-07-03
last_updated: 2026-12-29
category: logic-errors
module: gateway
problem_type: logic_error
component: assistant
symptoms:
  - A cancel and a timeout firing close together could be misclassified
  - The composite signal's reason reflects whichever child aborted first, not which one you care about
  - Reading combinedSignal.reason to decide cancel-vs-timeout is a data race
root_cause: async_timing
resolution_type: code_fix
severity: high
tags:
  - abortsignal
  - abortsignal-any
  - race-condition
  - cancel-vs-timeout
  - side-channel-classification
  - signal-composition
---

# Classifying an abort by AbortSignal.any's composite reason is racy — use a side-channel

## Problem

When several abort sources are composed with `AbortSignal.any([...])`, the resulting composite signal aborts with the **reason of whichever child fired first**. Deciding *why* the operation aborted (e.g. operator cancel vs. wall-clock timeout vs. inactivity) by inspecting the composite signal's `.reason` is therefore a race — if two sources fire in quick succession, the reason you read is a coin flip on scheduling order.

## Symptoms

- A run aborted by an operator cancel that also happened to be near its timeout ceiling could be classified as a `timeout` (or vice versa), driving the wrong terminal state and the wrong user-facing message.
- `combinedSignal.reason` / `combinedSignal.aborted` tells you *that* it aborted and *the first* reason, not *which* of your sources you need to branch on.

## What Didn't Work

- **Inspecting the composite reason.** `AbortSignal.any([timeout, cancel])` yields one signal; reading its `.reason` to distinguish cancel from timeout assumes the source you care about is the one that won the race. It isn't guaranteed.
- **Passing a custom reason into `abort(reason)`.** Even with distinct reasons per source, the composite still only surfaces the *first* fired source's reason — a distinguishable reason on the loser is invisible.

## Solution

Compose the signals for their *effect* (cancel the operation), but classify from a **side-channel** that is separate from the composite. Here, that is the abort registry's own per-run `AbortController`: `abort()` aborts it, and the catch handler calls `isAborted(runId)`, which reads that controller's signal. The composite can also be aborted by the timeout or by gateway shutdown; the registry's controller is not.

```ts
// packages/gateway/src/execute/run.ts — compose for effect
const effectiveSignal = AbortSignal.any([
  timeoutSignal,
  cancelSignal,
  ...(deps.shutdownSignal === undefined ? [] : [deps.shutdownSignal]),
])
// ... run under effectiveSignal ...

// classify from the registry, NOT from the composite reason:
const wasCancelled = abortRegistry.isAborted(runId)
if (wasCancelled === true) {
  // settle CANCELLED
} else {
  // settle FAILED (timeout, shutdown or error)
}
```

```ts
// packages/gateway/src/execute/abort-registry.ts — the side-channel: one controller per run
abort: (runId: string, reason?: unknown, metadata?: CancelledByMetadata): boolean => {
  const controller = controllers.get(runId)
  if (controller === undefined) {
    return false
  }
  if (metadata !== undefined && metadataByRunId.has(runId) === false) {
    metadataByRunId.set(runId, metadata)
  }
  controller.abort(reason)
  return true
},
isAborted: (runId: string): boolean => controllers.get(runId)?.signal.aborted === true,
```

`AbortSignal.any` still nests cleanly with any inner composition (e.g. run-core's own inactivity `AbortSignal.any`) — the fix is not about *how* to compose, it's about *not classifying from the composite*.

## Why This Works

Only an operator cancel aborts the registry's controller, so its signal answers one question: did the operator cancel? Whichever signal reaches the composite first, that answer does not change, so classification is deterministic. The composite signal is used only for its job — aborting the work — not as a source of truth about why.

## Prevention

- **Never branch behavior on `AbortSignal.any(...).reason`.** If you compose N signals and need to know which one fired, keep a separate controller or signal for each source and consult that.
- **Separate "abort the operation" from "explain the abort."** Composition handles the former; a side-channel handles the latter.
- **Test the near-simultaneous case.** A test where both the timeout and the cancel are armed and the cancel is requested must assert the classification comes out as cancel regardless — pin that the composite reason is *not* consulted.

## Related Issues

- fro-bot/agent#1111 — operator run cancellation; the settlement path classifies cancel-vs-timeout via the registry probe.
- [Gateway OpenCode mention-loop best practices](../best-practices/gateway-opencode-mention-loop-best-practices-2026-05-30.md) — `AbortSignal.timeout` composition + bounded-execution discipline this builds on.
- [Authenticated SSE run observation](../best-practices/authenticated-sse-run-observation-2026-06-20.md) — fail-closed teardown / lease timing in the same async-signal family.
