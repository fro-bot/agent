---
title: Gateway OpenCode mention-loop best practices
date: 2026-05-30
last_updated: 2026-10-04
category: best-practices
module: gateway
problem_type: best_practice
component: assistant
severity: high
related_components:
  - runtime
  - workspace-agent
  - discord
  - coordination
applies_when:
  - remote-attaching a gateway to a workspace-bound OpenCode server
  - forwarding authorization across both HTTP and SSE event streams
  - recovering stale execution runs after a restart (without deleting coordination locks)
  - streaming partial agent output during long-running sessions
  - enforcing single-run ownership and timeout cleanup
tags:
  - gateway
  - opencode
  - remote-attach
  - sse
  - bearer-token
  - recovery
  - stream-flush
  - abort-signal
---

# Gateway OpenCode mention-loop best practices

Patterns from the gateway `@fro-bot` mention loop — an authorized Discord mention in a
bound channel drives an OpenCode session against the cloned repo. This is the **Discord
transport** of the gateway's transport-neutral execution engine; the engine also drives
the operator web read (SSE) and write (launch) transports — see
[gateway-control-surface-spine](gateway-control-surface-spine-2026-06-15.md). Captured
after the work cleared an 11-reviewer review pass plus a Fro Bot review that caught a P0
(recovery lock ownership) and a blocking UX gap (partial output discarded on failure).
These are the
load-bearing decisions worth reusing in later gateway units.

Adjacent docs (different angle, not duplicates):
- `discord-slash-command-orchestration-patterns-2026-05-27.md` — the `/add-project`
  orchestration side (members.fetch auth, partial-failure recovery, IAT handling).
- `signed-webhook-ingress-hardening-2026-05-29.md` — the inbound webhook trust boundary
  (fail-closed auth, never-log-secret, no auth oracle).
- `./architectural-issues-type-safety-and-resource-cleanup.md` — the
  finally-guaranteed cleanup discipline this doc's dual-finally sharpens.

## Context

Unit 6 needed the gateway (one container) to drive OpenCode against a repo checked out in a
sandboxed workspace container. The instinct is to treat "OpenCode in another container" as a
special transport. It is not — and the wrong instinct leads to either breaking the sandbox
(running OpenCode in the gateway against a shared volume) or rebuilding the whole execution
loop inside the workspace. The patterns below are the middle path: reuse the proven HTTP+SSE
transport, put a thin auth boundary in front of it, and harden the failure and recovery edges
that only show up under crashes, timeouts, and concurrent triggers.

## Guidance

### 1. Remote attach is the same transport as in-process

The gateway talks to OpenCode V2 over HTTP+SSE through `createRemoteOpenCodeV2Client`
(`packages/runtime/src/agent/remote-client-v2.ts`), plain `fetch` against `/api/*` with no SDK.
"Remote attach" is just pointing `baseUrl` at the workspace proxy — no special mode.
Crucially, the event stream is **fetch-based, not `EventSource`**: `subscribeEvents()` opens
`GET /api/event` with the same headers as every other call, so a custom `Authorization` header
survives on the stream, not only on HTTP calls. Verify this kind of transport assumption with a
throwaway spike before building on it.

```ts
// packages/runtime/src/agent/remote-client-v2.ts
subscribeEvents: async ({directory, signal}) => {
  const sent = await send({method: 'GET', path: '/api/event', accept: 'text/event-stream', directory, signal})
  // ...checks content-type is text/event-stream, then returns the frame reader
}
```
```ts
// packages/gateway/src/execute/opencode-attach-v2.ts — header injected here, never logged
export function attachOpencodeV2(baseURL: string, token: string): RemoteOpenCodeV2Client {
  return createRemoteOpenCodeV2Client({baseUrl: baseURL, headers: workspaceAuthHeaders(token)})
}
```

### 2. Bearer-token reverse proxy fronting a loopback-bound server

The pinned OpenCode V2 server demands HTTP Basic auth with a per-spawn password, which the
gateway never holds. So bind the server to `127.0.0.1` only and make a bearer-token reverse proxy
the sole sandbox-net-reachable surface. The proxy validates the gateway's bearer with
`timingSafeEqual` (length pre-check, then constant-time compare), rejects with a fixed 401
body. Before it attaches the server's Basic credential, it also requires a canonical origin-form
target that matches a default-deny method-and-route allowlist (`V2_GATEWAY_ROUTES`, matched by
exact segments with no decoding); anything else is a 404 and is never forwarded, so supervisor-only
credential APIs stay unreachable through a valid bearer. Only then does it swap the bearer for the
current server's Basic credential, read from the holder on every request because a respawn changes
the password. Network isolation + proxy auth + the route allowlist together are the trust model;
none alone is.

```ts
// apps/workspace-agent/src/main.ts
const OPENCODE_PORT = 54321
const OPENCODE_HOSTNAME = '127.0.0.1' // loopback only — never sandbox-net
const PROXY_PORT = 9200               // the only reachable surface
```
```ts
// apps/workspace-agent/src/opencode-proxy-v2.ts
let authorized = false
if (presentedBuf.length === expectedBuf.length) authorized = timingSafeEqual(presentedBuf, expectedBuf)
if (authorized === false) { res.writeHead(401, {'Content-Type': 'text/plain'}); res.end(UNAUTHORIZED_BODY); return }
if (!isForwardableTarget(req.method, req.url)) { reply(res, 404, NOT_FOUND_BODY); return } // before the upstream credential is read
```

### 3. Never delete a coordination lock from startup recovery; corroborate expired leases

Startup recovery sweeps runs left in a non-terminal phase by a crash → transitions them
`FAILED`. The sweep covers `PENDING` and `ACKNOWLEDGED` (pre-execution admitted runs) in
addition to `EXECUTING`, since admission writes a durable `PENDING` before execution; the
heartbeat-staleness window excludes a just-admitted run so it is never killed mid-admission.

**Startup recovery never deletes a coordination lock.** An earlier design released the lock
when its `run_id` matched the stale run. Ownership gating stopped one run deleting a newer
run's lock (a P0), but a lapsed lease is still only a clock fact: the old run's OpenCode
sessions (including child sessions) can keep writing the shared checkout. Recovery now leaves
the lease to lapse by TTL; the next acquisition performs a guarded takeover. Before terminalizing
any stale active run, recovery runs the shared repo-quiescence check
(`packages/gateway/src/execute/repo-quiescence.ts`, OpenCode `session.status` scoped to the repo
directory): `busy`/`unknown` leaves the run and lock untouched, `clear` allows the
ETag-conditional `FAILED` transition. Persisted ownership is not consulted, so
missing/malformed ownership cannot bypass the check.

The canonical recovery entry point is `recoverStaleRuns` (`packages/gateway/src/execute/recovery.ts`).
`getLockKey` and `getRunKey` are the exported key builders from
`packages/runtime/src/coordination/lock.ts` and `packages/runtime/src/coordination/run-state.ts`
— never construct these keys ad-hoc. See also:
`docs/solutions/best-practices/centralize-s3-key-identity-construction-2026-06-09.md`.

`forceReleaseStaleLock` (`packages/runtime/src/coordination/lock.ts`) is the guarded operator
release: it requires an **expired lease AND a `clear` workspace corroboration**
(`confirmExpiredHolder`, i.e. `session.status`). The old holder's RunState/heartbeat is read for
the audit trail only and neither authorizes nor blocks release. A missing, `busy`, or `unknown`
check yields `workspace-unknown`/`workspace-busy` and deletes nothing; the delete is an `IfMatch`
conditional delete on the ETag observed **before** confirmation, so a renewal or replacement
during the check yields `conflict`. Every post-attempt exit emits one `lock-takeover-outcome`
audit event. This is snapshot corroboration, not fencing (see ARCHITECTURE.md, S3 lock section).
Operator reply guidance must be achievable: a *stopped* workspace yields `unknown` (also a refusal), so never
tell the operator to stop the container. Say to wait for or cancel the repo's sessions, or restart the workspace
and retry once its status endpoint is reachable (the restart ends sessions, so the check reports `clear`).

### 4. Flush partial output on failure paths

A streaming sink flushed only on the success path silently discards everything on
timeout/error — so the most expensive failure (a 600s timeout) yields the least information.
Flush buffered output best-effort **in the catch path, before the coarse error reply**, in its
own try/catch so a flush failure cannot mask the original error. Guard against double-post.

The coarse user message is sent via `sendMessage` from `discord/io.ts` (the old `safeSend`/
`safeReply` local helpers in `run.ts` have been deleted; all Discord content sends now go
through `discord/io.ts`).

```ts
// packages/gateway/src/execute/run.ts (catch path)
if (sink !== null) {
  await sink.flush().catch((flushError: unknown) =>
    logger.warn({repo, runId, err: String(flushError)}, 'run: sink.flush failed in error path'))
}
// ...then send the coarse, detail-free user message via sendMessage (discord/io.ts):
await sendMessage(thread, {content: userMessage}, logger)
```

### 5. Bounded execution + guaranteed resource release

Thread `AbortSignal.timeout(remainingBudgetMs)` into the event loop so a hung stream can't run
forever. `remainingBudgetMs` is the run timeout minus the time spent since run start, so the hard
abort and the approval deadline share one origin and the approval deadline fires first. Release resources in nested `finally` blocks: inner stops the heartbeat and releases the
lock, outer hands the concurrency slot to the next queued task or releases it — both survive the
timeout/throw path.

The outer `finally` is an atomic hand-off, never a bare release. While the slot is still held it
calls `queue.takeNext(channelId)`: an empty queue releases the slot; a queued task starts on the
held slot through `executeWorkOnHeldSlot`, so no moment exists where `tryAcquire` could succeed
for a channel with pending work. A graceful shutdown skips the hand-off and releases the slot.

A **quarantined** run (its background work could not be confirmed stopped) keeps its lock,
heartbeat and slot through `QUARANTINE_HOLD_WINDOW_MS`: both `finally` blocks skip their release
steps. `scheduleQuarantineRelease` ends the hold: it stops the heartbeat, then runs the same
hand-off-or-release on the slot. It never calls `releaseLock`; the lease lapses by TTL or a
corroborated takeover.

```ts
// packages/gateway/src/execute/run.ts
const remainingBudgetMs = Math.max(0, runTimeoutMs - (Date.now() - runStartMs))
const timeoutSignal = AbortSignal.timeout(remainingBudgetMs)
const effectiveSignal = AbortSignal.any([timeoutSignal, cancelSignal]) // operator cancel composes with the ceiling
try {
  try {
    await runOpenCodeCoreV2({
      client,
      forms: v2Forms,
      directory: sessionDirectory,
      promptText: promptTextWithProvenance,
      sink: replySink,
      signal: effectiveSignal,
      logger,
      runId,
      coordinator,
      questions: questionCoordinator,
      approvalMode,
      inactivityTimeoutMs: runInactivityTimeoutMs,
      streamSilenceTimeoutMs: STREAM_SILENCE_TIMEOUT_MS,
      ownershipLedger,
      // also: onHumanWaitTerminal, onActivity, onBusy, onOwnershipChange
    })
  } finally {
    // Skipped while quarantined: the lease keeps renewing and the lock stays held
    if (quarantined === false && heartbeatStopped === false) await heartbeat.stop().catch(() => {})
    if (quarantined === false) await releaseLock(coordinationConfig, repo, lockEtag, coordLogger)
  }
} finally {
  // Hand-off or release, even on throw. A quarantined run keeps the slot; scheduleQuarantineRelease ends the hold.
  if (quarantined === false) {
    if (deps.isShuttingDown?.() === true) {
      concurrency.release(channelId) // shutdown: drop queued work, release the slot
    } else {
      const nextTask = queue.takeNext(channelId)
      if (nextTask === undefined) concurrency.release(channelId)
      else void executeWorkOnHeldSlot(nextTask) // the slot transfers; do not release
    }
  }
}
```

### 6. EOF before the terminal signal is a failure; classify auth by status, not text

A stream that ends **without** the root's `session.execution.succeeded` must throw (run marked
`FAILED`), not resolve as `COMPLETED` — otherwise a dropped connection looks like success while the
agent may still be mutating the repo. V2 has no `session.idle`. Separately, classify auth errors by **numeric status (401/403) only**;
substring-matching "401"/"unauthorized"/"forbidden" in a stringified error misclassifies
unrelated errors whose payload happens to contain those tokens.

The root's `session.execution.succeeded` starts the drain; it is not completion on its own. Success
is admitted by the drain-completion gate (`execute/drain-completion-v2.ts`), which waits for directory
quiescence: no active session, running shell or queued inbox item in the run's directory across
repeated readings. An unsolicited EOF before the gate admits success is `stream-ended`, even if the
root already succeeded. See "Drain-completion gate" in [ARCHITECTURE.md](../../../ARCHITECTURE.md).

```ts
// packages/gateway/src/execute/run-core-v2.ts
// signal aborted → 'timeout'; stream ended before drain admission → 'stream-ended' (both throw)
// auth detection: trust response.status === 401 || response.status === 403 only
```

## Why This Matters

- **Transport clarity** — knowing remote attach is just a `baseUrl` swap (with a fetch-based
  `GET /api/event` stream that honors headers) is what makes the bearer-proxy boundary viable
  instead of a rebuild.
- **The proxy is the trust boundary for sandbox-network callers** because the server's Basic password is per-spawn and never leaves the workspace. The route allowlist limits what a bearer holder can reach; it does not isolate the server from tools already running inside the workspace, which share its loopback.
- **No lock deletion in recovery + corroborated takeover** prevents an expired-but-still-writing
  holder from being displaced on a clock fact alone — a silent concurrency-corruption P0 that no
  happy-path test catches.
- **Failure-path flush** preserves the only useful output in exactly the cases users care about
  most (timeouts, mid-run failures).
- **Dual-finally + AbortSignal.timeout** make hangs and throws non-catastrophic instead of
  slot/lock leaks that wedge a channel until the next restart. The quarantine hold is bounded
  by `scheduleQuarantineRelease`, so a run that cannot confirm settlement still frees its slot.
- **Terminal-signal correctness** stops dropped streams from masquerading as completed work;
  **numeric auth classification** avoids false "workspace unreachable" replies.

## When to Apply

- Attaching OpenCode (or any SDK server) across containers/hosts over HTTP+SSE.
- Fronting a loopback-only local server with a bearer-token boundary.
- Recovering stale runs at startup where another holder may have taken over (never delete the lock; corroborate first).
- Streaming output to a user-visible sink during long-running async work.
- Any long-running orchestration with concurrency caps and a per-resource lock.
- Consuming SSE where the terminal event (not EOF) defines success.

## Examples

**Remote attach** — `createRemoteOpenCodeV2Client({baseUrl, headers: workspaceAuthHeaders(token)})`;
`subscribeEvents()` carries the header because `GET /api/event` is a plain `fetch`.

**Proxy security** — bind OpenCode to `127.0.0.1`; expose only the reverse proxy; verify the
bearer with `timingSafeEqual`; reject with a fixed 401 body; forward only allowlisted routes.

**Recovery** — run the repo-quiescence check before terminalizing a stale run; `busy`/`unknown`
leaves run and lock untouched; never delete the lock (it lapses by TTL, takeover is guarded).

**Failure handling** — best-effort `sink.flush()` inside catch, then the coarse user reply;
never let a flush failure hide the real error.

**Lifecycle** — `AbortSignal.timeout(remainingBudgetMs)`; inner finally = heartbeat stop + lock
release; outer finally = slot hand-off to the next queued task, or release when the queue is empty
(a quarantined run's slot is handed off or released by `scheduleQuarantineRelease` after the hold window).

**Stream correctness** — the root's `session.execution.succeeded` starts the drain and success waits for directory quiescence (drain-completion gate, see `ARCHITECTURE.md`); EOF before drain admission = `stream-ended` (throw);
auth detection by `401/403` status, not message text.
