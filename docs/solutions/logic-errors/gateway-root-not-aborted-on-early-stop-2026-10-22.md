---
title: An early gateway stop must abort and confirm the root session before releasing the lock and slot
date: 2026-10-22
category: logic-errors
module: gateway
problem_type: logic_error
component: service_object
symptoms:
  - "After a timeout, inactivity, stream end or operator cancel, the root session keeps running tools in the checkout"
  - "The next run takes the repo lock while the previous root is still writing to the same checkout"
  - "An event-stream rejection escapes the termination barrier and releases without quarantine"
root_cause: logic_error
resolution_type: code_fix
severity: high
related_components:
  - runtime
tags:
  - termination-barrier
  - session-abort
  - promptasync
  - quiescence
  - quarantine
  - fail-safe
---

## Problem

`promptAsync` forks the prompt in server scope and does not pass a request signal. Closing the event stream, dropping the client or releasing the run therefore does not stop it. Only `session.abort` does. On an early stop with an empty or absent ownership ledger, the termination barrier took a fast path and released the repo lock and slot without aborting the root. The root went on writing to the checkout while the next run took the lock.

In #1889, an operator cancel was followed by 11 more minutes of writes. Every later launch was then refused with the dashboard error "Checkout refused: uncommitted changes".

## Symptoms

- The wall-clock timeout, inactivity, the stream ending, operator cancel, and an abort during or after `promptAsync` all released while the root could still be running.
- An error from the event loop that was not a `RunCoreError` (a rejected stream, or a throw in the loop body) escaped `runOpenCodeCore` raw. `run.ts` treated it as unquarantined and released.
- For a cancel, the gateway logged `run-core: stream ended due to timeout signal` and then `run: execution aborted by operator cancel`. No line shows the session being stopped.

## What Didn't Work

- **Trusting absence from the live set.** The first version of this fix confirmed the root stopped once it was absent from `session.status`. A live probe on OpenCode 1.19.0 seemed to support that: aborts sent 0 ms and about 500 ms after the `204` were honoured. Later probes on a cold server showed the static reading was right after all: an abort sent before the prompt's runner exists returns `true` and does nothing (no tombstone, no pending-prompt token), because preparation (agent and skill discovery, provider state, the `chat.message` hook) runs before the runner is registered. The prompt then starts 0.8–2.5 s later. Absence from status held in that window, so the barrier released the lock and slot and the prompt ran in a checkout the next run owned (#1958). The earlier probes had warm servers.
- **Trusting a terminal reply while background work is open.** A completed reply to the latest user message rules out the turns that exist. It says nothing about a turn that is not saved yet. When a background child finishes, or is cancelled by the barrier's own abort, OpenCode injects a notice turn into the root; that turn runs the same preparation as any prompt (agent and skill discovery, provider state, the `chat.message` hook) before its user message is stored and its runner registers. In that window the root is absent, the last message is the completed reply to the earlier turn, and every streamed id is present. A stop with background work open therefore never confirms the root: it is quarantined, and the root watch aborts every busy observation for the whole hold.
- **Treating session idle as terminal.** Idle also means "not started yet", and `session.status` has no "preparing" state, so absence proves nothing. A reply, a ledger entry or an interrupt's `{interrupted: false}` is no proof either, because each can predate a turn the server has not stored yet. The barrier decides on the directory staying quiet for a window instead (`createDirectoryStabilityGate`).

## Solution

Every stop once the run has subscribed to events goes through `throwWithBarrier` in `packages/gateway/src/execute/run-core-v2.ts`, and the barrier has no fast path. The ledger and the root's last frame cannot say the directory is quiet, so neither lets a stop skip it. That covers:

- the wall-clock and operator-cancel timeouts;
- inactivity and drain timeout;
- a stream that ends before the root finishes, or an unexpected event-loop error;
- an abort or failure while subscribing, while sending the prompt, or after it;
- a provider failure.

Two exits skip the barrier because no prompt can be running: a failure before the session exists, and a cancel right after `createSession` returns. The post-create abort check throws a plain `RunCoreError('timeout')` before the run subscribes or sends a prompt.

`throwWithBarrier` runs `settleOwnedSessionsV2` (`packages/gateway/src/execute/settle-owned-sessions-v2.ts`). It reads the directory, DELETEs every running shell and interrupts every active session, root first (`stopDirectoryActivityV2` in `root-stop-v2.ts`), and repeats until the directory stays quiet for a window, all within the 15 s `DEFAULT_SETTLE_TIMEOUT_MS`. If it cannot confirm that, the run quarantines and `startQuarantineWatchV2` keeps stopping what shows up for the whole hold:

```ts
const settlement = await settleOwnedSessionsV2({client, directory, rootSessionId: sessionId, ledger, …})
if (settlement.settled && !alwaysQuarantine) {
  throw new RunCoreError(kind, message, false, providerFailureReason, cause)
}
startQuarantineWatchV2({client, directory, rootSessionId: sessionId, …})
throw new RunCoreError(kind, message, true, providerFailureReason, cause)
```

A catch around the event loop sends every error that is not a `RunCoreError` through `throwWithBarrier` as `stream-ended`, with the original error as `cause`.

A `promptAsync` that throws goes through the barrier whether or not the run signal aborted: `timeout` when it did, `unreachable` otherwise. The client cannot prove the server never accepted the prompt (see `submission-failure-does-not-prove-the-work-never-started-2026-08-08.md`).

## Why This Works

- An abort is a request, not proof that the root stopped. A root that has not started yet is absent from the live set too, so only the directory staying quiet for the whole window counts.
- A cold server loses an early abort. If the directory does not stay quiet inside the settle bound the run quarantines, and the quarantine watch keeps probing through the hold, interrupting again each time the root turns up busy, so a late prompt is stopped instead of running through the hold.
- An unconfirmed stop reuses the existing quarantine path, which holds the lock and slot for the quarantine window.
- A dead server always quarantines. The directory read fails, so the directory can never be seen quiet. This is the intended fail-safe direction.

## Prevention

- `throwWithBarrier` has no opt-out: a new termination path after the run subscribes that throws a `RunCoreError` raw, outside it, skips the stop and releases the lock. Route every such failure through it.
- `packages/gateway/src/execute/run-core-v2.root-abort.test.ts` runs these stop reasons: wall-clock timeout, operator cancel, operator cancel during a tool call, signal aborted after the prompt was sent, signal aborted while the prompt was in flight (acknowledgment still pending), inactivity, stream ended and stream lost. The first case runs against an absent ledger and against an empty one. The suite also covers quarantine when the root stays live and when the interrupt fails, and checks that a clean completion sends no interrupt. Provider failure, drain timeout, subscribe failure and first-frame failure are not in that matrix. `has no fast path` pins that a failure after the root already halted still waits for the directory to stay quiet.
- The same file's `does not release on an absent root` and `quarantines when the prompt is admitted late and never stops` model a cold server that starts the prompt after the stop begins, and `keeps interrupting during the hold` pins the quarantine watch. When `version` in `packages/runtime/src/shared/opencode-v2-pin.json` moves, re-run the live probe against a COLD server: abort at 0 ms and 500 ms after the `204`, and abort while the prompt request is still unacknowledged, then watch for busy status or written files for 40 s.

## Related Issues

- #1906 (fix) and #1889 (an operator cancel kept writing to the checkout)
- `docs/solutions/logic-errors/submission-failure-does-not-prove-the-work-never-started-2026-08-08.md`
- `docs/solutions/logic-errors/abortsignal-any-reason-classification-race-2026-07-03.md`
