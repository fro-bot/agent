---
title: Every ownership-ledger reconcile pass needs a bound, a signal and a guarded ledger
date: 2026-10-22
category: logic-errors
module: agent-execution
problem_type: logic_error
component: service_object
symptoms:
  - "One hung children() or status() call stops periodic reconciliation for the rest of the run"
  - "A reconcile answer that arrives after the drain decision flips an entry, so cleanup saves the cache while drain reports unresolved work"
  - "The 30 s reconciler interval stays armed in the gateway daemon after a run fails before its event loop"
root_cause: async_timing
resolution_type: code_fix
severity: high
related_components:
  - gateway
  - runtime
tags:
  - reconcile
  - ownership-ledger
  - timeout
  - abort-signal
  - guarded-writes
  - livelock
  - drain
---

## Problem

Reconcile passes over the ownership ledger had no time bound and no signal. This applied to the Action drain and to the gateway live path (the periodic tick and the root-idle one-shot). `createLedgerReconciler` skips a tick while a pass is in flight, so one call that never answered stopped reconciliation for good. An answer that arrived late could also mutate the ledger after a decision had been made on it.

## Symptoms

- `createLedgerReconciler` (`packages/runtime/src/agent/ledger-reconcile.ts`) skips every later periodic tick while a hung pass holds its `inFlight` flag. Owned background work stops being settled from status.
- A late answer turns an `unknown` entry into `settled`. `isPersistenceSafe()` then becomes true, and cleanup saves the cache even though drain reported ownership as unresolved.
- A subscribe or `promptAsync` failure before the event loop leaves the reconciler interval ticking, because the loop's `finally` never runs on that path.

## What Didn't Work

- **A 5 s bound on the gateway live path.** A server that answers in 6 s would time out on every pass. The child would stay `unknown`, drain would never admit it, and the run would livelock until the drain timeout. The live bound is therefore the 15 s settle budget. The Action keeps 5 s (`RECONCILE_PASS_TIMEOUT_MS` in `src/features/agent/reconcile-v2.ts`), on the whole pass rather than per call: it runs inside a terminal budget where an `unknown` entry is cancelled at the deadline anyway.

## Solution

Each pass races its bound and aborts its signal when the bound expires. A timeout does exactly what a failed pass does: outstanding entries become `unknown`, and a warning is logged. The pass writes through a ledger whose `settle` and `markUnknown` become no-ops once the pass is abandoned or the owner is closed.

The gateway live pass is `reconcileLivePass`, in `packages/gateway/src/execute/live-reconcile.ts`. Its bound is `LIVE_RECONCILE_TIMEOUT_MS`, defined in the same file. The excerpt below leaves out logging, the injected `reconcile` pass and the `catch`/`finally` that clears the timer:

```ts
export const LIVE_RECONCILE_TIMEOUT_MS = DEFAULT_SETTLE_TIMEOUT_MS

export async function reconcileLivePass(
  options: ReconcileLedgerOptions,
  isClosed: () => boolean,
  timeoutMs: number = LIVE_RECONCILE_TIMEOUT_MS,
): Promise<void> {
  const {ledger} = options
  if (isClosed()) return
  const controller = new AbortController()
  let abandoned = false
  const inert = (): boolean => abandoned || isClosed()
  const guardedLedger: OwnershipLedger = {
    ...ledger,
    settle: sessionId => {
      if (inert() === false) ledger.settle(sessionId)
    },
    markUnknown: sessionId => {
      if (inert() === false) ledger.markUnknown(sessionId)
    },
  }
  const timedOut = new Promise<"timed-out">(resolve => {
    timer = setTimeout(() => {
      abandoned = true // before the abort: an abort-triggered answer must find the guard closed
      controller.abort()
      resolve("timed-out")
    }, timeoutMs)
  })
  const outcome = await Promise.race([
    reconcileLedgerOnce({...options, ledger: guardedLedger, signal: controller.signal}).then(() => "finished" as const),
    timedOut,
  ])
  if (outcome === "finished" || isClosed()) return
  // timed out: mark outstanding entries unknown, exactly as a failed pass does, and log a warning
}
```

`createLedgerReconciler` takes an injected `runPass` (`packages/runtime/src/agent/ledger-reconcile.ts`), so the periodic tick runs the bounded pass. In `runOpenCodeCoreV2` (`packages/gateway/src/execute/run-core-v2.ts`):

```ts
// the session pass and the shell pass each run through reconcileLivePass, each with its own bound
const reconciler = createLedgerReconciler({
  ...liveReconcileOptions,
  runPass: async () => runLivePasses(liveReconcileOptions),
})

// the top of throwWithBarrier
liveReconcileClosed = true
reconciler.dispose()
drain.dispose()
```

The Action does the same in `reconcileOwnedWorkV2` (`src/features/agent/reconcile-v2.ts`): one `RECONCILE_PASS_TIMEOUT_MS` bound races the session and shell passes together, behind the same abandon-first guard. `createOwnedWorkReconcilerV2` wraps it for the periodic reconciler.

## Why This Works

- The race releases the in-flight slot, so the next tick runs. The abort tells the client to drop the request.
- The guard makes abandonment final. Once the bound has passed, or teardown owns the ledger, no answer can change an entry. Teardown does not reconcile: `settleOwnedSessionsV2` decides on the directory staying quiet, and the ledger is bookkeeping there.
- Timeouts reuse the failed-pass semantics, so run completion does not change. An `unknown` entry blocks drain just as an `outstanding` one does, and a later successful pass can still settle it.
- Disposing the reconciler and drain-completion inside `throwWithBarrier` covers exits before the event loop. The loop's `finally` never runs on those paths.

## Prevention

- Live and drain passes reconcile through `reconcileLivePass` (gateway) or `reconcileOwnedWorkV2` (Action). Never call `reconcileLedgerOnce` unbounded against a live ledger.
- Size a bound against the slowest server that still answers, not only against a hung one. A bound below normal latency turns slowness into a permanent `unknown`.
- Tests:
  - `packages/gateway/src/execute/live-reconcile.test.ts` covers the bound, the abandon-first guard and a pass still in flight at close. Its first case pins that the live bound shares the settle budget.
  - `packages/gateway/src/execute/run.quarantine.test.ts` covers a hung tick against `stop()`.
  - `src/features/agent/reconcile-v2.test.ts` covers the Action side: the bound, late answers after the bound or after dispose, and the periodic tick.
  - `packages/runtime/src/agent/ledger-reconcile.test.ts` covers `runPass`.

## Related Issues

- #1906 (Action drain), #1907 (gateway live path)
- `docs/solutions/best-practices/promise-race-bounds-await-not-subprocess-2026-07-30.md`: a race bounds the await, and a signal asks for cancellation.
- `docs/solutions/best-practices/extract-timer-primitive-keep-policy-per-surface-2026-07-13.md`: share the mechanism and keep the policy per surface.
