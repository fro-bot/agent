---
title: "Web operator launch surface: fire-and-return, server-owned resolution, denylist-before-authz on a write route"
date: 2026-06-20
last_updated: 2026-09-19
category: best-practices
module: gateway
problem_type: best_practice
component: authentication
severity: high
applies_when:
  - Adding a non-Discord write route that launches work through the transport-neutral launchWork engine
  - Returning a caller-owned runId from a fire-and-return route that must not hold the HTTP connection for the run
  - Resolving a client-named repo to a binding server-side, denylist-first, before any authorization call
  - Choosing an approval transport for a surface that has no thread to post approvals into
  - Adding per-operator idempotency namespacing and operator-keyed rate limits to a write route
tags:
  - gateway
  - launch
  - operator
  - write-route
  - transport-agnostic
  - denylist
  - dedup
  - fanout
  - no-oracle
  - idempotency
---

# Web operator launch surface: fire-and-return, server-owned resolution, denylist-before-authz on a write route

> **Superseded in part.** The token-based authorization in this doc is replaced. Sessions no longer hold a GitHub OAuth token, so `checkRepoAuthz` and the per-repo GitHub authz fan-out no longer exist. Every route that names a repository, reads and writes alike, uses one bindings-only predicate, `resolveRepoAccess`: the repository is bound and not denylisted. A write route no longer tracks the operator's GitHub rights, and dispatch and launch act on GitHub as the Fro Bot GitHub App installation. See [Allowlist and repository access](../../wiki/Operator%20Web%20Control%20Surface.md#allowlist-and-repository-access-webauthallowlistts-weboperatorroute-helpersts). The fire-and-return, idempotency, no-oracle and enumeration-order guidance below still applies. The approval transport in section 3 no longer auto-denies: web launches answer approvals through the shared registry.

## Context

The gateway operator web surface gained the ability to **launch** work from the browser: `GET /operator/repos` lists the repos an operator may launch in, and `POST /operator/runs` starts a run in one — through the same transport-neutral `launchWork` engine the Discord mention loop uses (`packages/gateway/src/execute/run.ts`). The engine was already transport-neutral: `LaunchWorkRequest` (`packages/gateway/src/execute/launch-types.ts`) is a pure data structure the Discord adapter (`runMention`) populates. The launch surface added three additive, optional engine seams (`runId?`, `promptBuilder?`, `createApprovalOnPending?`) so a new HTTP transport could drive the engine without the engine learning about HTTP.

This is the **write** counterpart to [authenticated-sse-run-observation](authenticated-sse-run-observation-2026-06-20.md) (the read/observe transport) — same operator surface, same no-oracle and redaction-before-authz discipline, different shape (fire-and-return vs long-lived stream). It is the second transport built on the [gateway-control-surface-spine](gateway-control-surface-spine-2026-06-15.md) seam, which explicitly anticipated exactly these additive inputs.

Several patterns below were load-bearing safety properties, not conveniences: without a surface-specific approval transport a web launch would fall through to Discord and hold its repo's lock until the approval deadline (at most 13 minutes); without the empty-string `runId` guard the additive seam would silently corrupt run ids. They are written down so the next transport gets them for free.

## Guidance

### 1. Fire-and-return: the route owns the runId and never awaits the run

`launchWork` awaits the **entire run** on the immediate-slot path. An HTTP route that awaited it would hold the connection open for the whole run budget (minutes). Instead the route owns the `runId`, registers it, fires `launchWork` **without** `await`, logs the returned promise's rejection, and returns `202 {runId}` immediately. The operator then observes the run over the SSE stream.

The snippet below is the fire-and-return tail only. In the real route the run id is generated and the run registered **after** the pre-launch gates, so the full order is: validate the body → check the prompt (at most 8,000 UTF-16 code units, else `400 {error: 'bad request', reason: 'prompt-too-long'}`; then non-empty, else `400 {error: 'prompt is required'}`) → resolve binding (server-owned) → denylist → authz → generate runId + register → fire. The prompt checks run before repo access because they read no server-owned state, so a bound, unbound and denylisted repo all get the same answer and the checks cannot probe which repos exist. Don't register before the repo is resolved and authorized.

```ts
const request = {
  promptText: promptField,
  runId,
  channelId: binding.channelId, // the same waiting line as the channel's mentions
  surface: "web" as const,
  binding,
  requester: operatorIdentity,
  statusSink: createWebStatusSink(),
  replySink: createWebReplySink(),
  createApprovalOnPending: createWebApprovalOnPending({observeApproval, logger: deps.logger}),
  promptBuilder: buildWebPrompt,
}
// Admission is awaited (fast, bounded); the run itself is NOT awaited —
// launchWork registers the immediate run in a gateway-owned in-flight set.
idempotency.reserve(key, runId)
let committed = false
try {
  const admission = await launchWork(request, deps.launchWorkDeps)
  if (admission.accepted === false) return rejectResponse(admission.reason)
  idempotency.commit(key)
  committed = true
  return c.json({runId}, 202)
} finally {
  if (committed === false) idempotency.rollback(key) // no stuck reservation, no dead runId
}
```

Run admission was later moved into `launchWork` itself, so a queued run and a run that fails before execution both produce an observable `RunState` from the moment they are accepted (the route awaits admission, then commits idempotency). A `202`'d `runId` is therefore observable over SSE for every accepted disposition, not just the immediate-run happy path.

### 2. Server-owned repo resolution on a write route

> Superseded in part: the `checkRepoAuthz` step in the snippet below is gone. After the binding is found and the denylist passes, `resolveRepoAccess` returns allowed; there is no GitHub call.

The client names a repo as an `owner/repo` string; the server resolves it via `getBindingByRepo` and ignores any client-supplied binding, path, or owner tuple. The denylist check runs **before** authorization (a denylisted repo never triggers a GitHub call), and every pre-launch denial returns the same coarse shape — so an attacker cannot tell "does not exist" from "exists but denylisted" from "exists but you lack access."

```ts
const bindingResult = await deps.bindingsLookup.getBindingByRepo(owner, repo) // server-owned
if (bindingResult.success === false || bindingResult.data === null) return c.json({error: "not-found"}, 404)
const binding = bindingResult.data

if (deps.isRepoDenied(bindingToRepoKey(binding)) === true) return notFoundResponse(c) // redaction
const authzResult = await checkRepoAuthz(githubUserId, owner, repo, token, deps.repoAuthzDeps) // then authz
if (authzResult.authorized === false) return notFoundResponse(c)
```

This is the same discipline as the SSE route, applied to a write surface. The distinction: a write route may return a differentiated `4xx/5xx` for failures that depend on nothing server-owned or that come _after_ acceptance (a bad body, an oversize or empty prompt, an over-cap rate limit), but the _pre-launch_ gates must collapse to a single generic rejection to avoid a pre-launch oracle.

### 3. Surface-specific approval transport

A web launch must not fall through to the engine's default Discord approval transport: that posts to a thread that does not exist for a web run and holds the per-repo lock until the approval deadline, blocking every other run in that repo, web and Discord. The web launch supplies `createWebApprovalOnPending` (`packages/gateway/src/web/operator/web-approval.ts`). Per request it registers the entry in the shared approval registry first, keyed to the run (`approvalScopeId: ctx.runId`, `runId: ctx.runId`), then announces it over SSE. The operator settles it through `POST /operator/runs/:runId/approvals/:requestId/decision` (`packages/gateway/src/web/operator/decision-route.ts`), which calls `registry.handleDecision` with the authenticated operator as actor. An unanswered request settles fail-closed at its deadline.

Implication for callers: a web-launched run can wait on an approval, and that wait holds the repo lock like any pending approval. The wait is answerable and bounded by the approval deadline, which is at most 13 minutes.

**This pattern does not generalize across surfaces (added 2026-09-19).** Auto-denying every request is correct only where no one can answer. The web launch has an operator who can answer, so it relays the decision. On a surface that _does_ have a human approver — the Discord gateway, where a person can answer in the bound thread — answering on their behalf both discards a real approval path and crosses the ownership boundary that keeps one run's approval out of another run's thread.

The distinction is who can answer, not whether answering is convenient. Before reusing this transport, confirm the target surface has no approver and owns its own server. The Action satisfies both (its own loopback server, no interactive path in CI) and answers everything; the gateway satisfies neither and must not. See `docs/solutions/integration-issues/permission-ask-dropped-by-ownership-filter-2026-09-19.md`, where the opposite mistake — filtering asks on a surface that had to answer them — hung runs until their deadline.

### 4. Additive, optional engine seams keep the other transport byte-identical

The three seams are `readonly runId?`, `readonly promptBuilder?`, `readonly createApprovalOnPending?` on `LaunchWorkRequest`. When absent, the engine takes its prior path — `crypto.randomUUID()`, `buildDiscordPrompt`, `createDiscordApprovalOnPending` — so the Discord adapter is unchanged and its regression tests are pinned. The `runId` seam carries an **empty-string guard**: a caller passing `''` falls back to a generated id rather than corrupting the run.

```ts
const runId = request.runId !== undefined && request.runId !== '' ? request.runId : crypto.randomUUID()
const promptText = request.promptBuilder === undefined ? buildDiscordPrompt({...}) : request.promptBuilder({...})
const onPending = request.createApprovalOnPending === undefined
  ? createDiscordApprovalOnPending({...}) : request.createApprovalOnPending(ctx)
```

The `?? default` (or `=== undefined ? default : ...`) selection is the single point where the other transport's behavior is preserved. Skipping the empty-string guard is exactly how an "additive" change silently regresses.

### 5. Scoped enumeration: denylist-filter, dedup, hard cap, per-repo authz, closed DTO

> Superseded in part: there is no per-repo authz step or GitHub fan-out. The listing filters the bindings it already holds (denylist, dedup, cap) and makes one `listBindings` read, so the operator-keyed rate limit no longer guards an OAuth budget.

A repo list must not let an allowed operator enumerate unrelated repositories, and duplicate channel bindings must not crowd distinct repos out of the cap. The working set is built in strict order: `listBindings` → `filterDeniedRecords` (denylist-first, before any authz call) → dedup by `owner/repo` → hard cap → per-repo `checkRepoAuthz`, keeping only repos the operator actually accesses. Denied/unauthorized repos are silently omitted (not differentiated). The projection is closed by construction — it copies only the display-safe fields, never spreads the binding — so a future internal binding field cannot leak.

```ts
const result = await deps.listBindings()
if (result.success === false) return c.json({error: "unavailable"}, 503)
const allowed = filterDeniedRecords(result.data, bindingToRepoKey, deps.isRepoDenied)
const seenRepos = new Set<string>()
const unique = allowed.filter(binding => {
  const key = `${binding.owner}/${binding.repo}`
  if (seenRepos.has(key)) return false
  seenRepos.add(key)
  return true
})
const capped = unique.slice(0, MAX_REPOS_PER_LISTING)
const authorized = []
for (const b of capped) {
  const r = await checkRepoAuthz(githubUserId, b.owner, b.repo, token, deps.repoAuthzDeps)
  if (r.authorized === true) authorized.push(b)
}
return c.json(authorized.map(toRepoSummary), 200) // toRepoSummary copies {owner, repo, channelName?} only
```

The dedup step must run before the cap, not after. Bindings are keyed by channel, so the same repo can appear multiple times; if those duplicates consume cap slots, the route returns fewer distinct repos than intended and hides later unique repos from the operator. Distinct `owner/repo` pairs beyond the cap are silently truncated.

Rate-limit the list **per operator** (not per socket, not per repo): the per-request authz fan-out is up to one GitHub call per bound repo, so an unlimited list route is an OAuth-budget self-DoS.

### 6. Per-operator idempotency namespace

The launch route accepts an optional `idempotencyKey`. The guard namespaces it as `${githubUserId}:${clientKey}` so operator A cannot replay operator B's key to suppress B's launch. Storage is a bounded in-memory map with a TTL; eviction reclaims **expired** entries before live ones, and updating an existing key does not evict a different live key.

```ts
function makeKey(githubUserId: number, clientKey: string): string {
  return `${githubUserId}:${clientKey}` // per-operator — A cannot suppress B
}
```

Residual risk to state plainly: the in-memory table is lost on restart (a client retrying within the window can double-launch). The two-phase reserve/commit lifecycle (reserve before admission, commit on accept, roll back on reject or throw) means a rejected launch no longer leaves a key echoing a dead runId.

### 7. Centralize the binding deny-key extraction (one owner)

Every denylist check across the operator routes and the redaction gate derives the binding's `{databaseId, nodeId}` deny-key through one helper, so the extraction shape — and the rule that a missing/wrong-typed key is `null` and therefore fail-closed — lives in exactly one place.

```ts
export function bindingToRepoKey(binding: {readonly databaseId?: number; readonly nodeId?: string}): RepoKey {
  return {
    databaseId: typeof binding.databaseId === "number" ? binding.databaseId : null,
    nodeId: typeof binding.nodeId === "string" ? binding.nodeId : null,
  }
}
```

This applies the [centralize-s3-key-identity-construction](centralize-s3-key-identity-construction-2026-06-09.md) rule to a third key family (binding deny-keys, alongside lock and run-state).

## Why This Matters

The surface-specific approval transport (rule 3) and the fire-and-return runId ownership (rule 1) are the two properties that make a browser-driven launch surface safe and live: one prevents a repo-wide lock-deadlock, the other prevents an HTTP connection hanging for the whole run. The server-owned resolution + denylist-before-authz (rules 2, 5) close the pre-launch oracle on a write route, the additive seams (rule 4) keep the Discord transport byte-identical (a real regression risk on shared engine code), and the per-operator idempotency namespace (rule 6) stops cross-operator suppression. Several of these would have shipped wrong without the discipline — the empty-string `runId` and the Discord-fallthrough lock-deadlock were both caught because the patterns were applied deliberately.

## When to Apply

- Adding any non-Discord transport (web, CLI, API) that drives `launchWork`: own the runId, register before firing, never await, supply the three seams (or inherit Discord defaults — not what a new transport wants).
- Any write route where redaction must run before an external authz call and pre-acceptance denials must be indistinguishable.
- A surface with no human approval channel (CI, a headless launch): auto-deny tool approvals rather than fall through to a transport that holds the lock. A surface with an operator who can answer gets its own answer transport (section 3).
- Scoped per-operator enumeration: reuse the `listBindings → filterDeniedRecords → dedup by owner/repo → hard cap → per-repo authz → closed DTO` sequence and rate-limit per operator.
- Any new denylist check: route through `bindingToRepoKey` rather than re-extracting the fields.

## Examples

**Idempotency echo on the launch route** (duplicate within the window returns the same runId, no double launch):

```ts
if (idempotencyKey !== undefined) {
  const priorRunId = deps.idempotencyGuard.check(githubUserId, idempotencyKey)
  if (priorRunId !== undefined) return c.json({runId: priorRunId}, 202) // echo, no re-launch
}
```

**Reject a non-plain-object body** (`typeof [] === 'object'`, so the array check is required before treating the body as a record):

```ts
if (body === null || typeof body !== "object" || Array.isArray(body)) return c.json({error: "bad request"}, 400)
```

## Related

- [gateway-control-surface-spine-2026-06-15.md](gateway-control-surface-spine-2026-06-15.md) — the transport-neutral execution/approval seam this launch surface is the **write** transport on. It implements the additive `runId` / `promptBuilder` / `createApprovalOnPending` inputs the spine carved; the spine's consolidation note anticipated this doc.
- [authenticated-sse-run-observation-2026-06-20.md](authenticated-sse-run-observation-2026-06-20.md) — the **read counterpart** on the same operator surface. Its rules (redaction-before-authz, server-owned resolution, closed-DTO, denylist-prime) apply unchanged here; the difference is fire-and-return vs long-lived stream and the allowance for differentiated post-acceptance errors.
- [sse-output-streaming-terminal-drain-2026-06-21.md](sse-output-streaming-terminal-drain-2026-06-21.md) — the **observation counterpart's** output/completeness layer: how a launched run's ordered output reaches the operator completely (terminal-as-graceful-drain, ordering, replay cache, coalescing). PR #974.
- [centralize-s3-key-identity-construction-2026-06-09.md](centralize-s3-key-identity-construction-2026-06-09.md) — `bindingToRepoKey` is a third key family under the same one-owner-one-builder discipline.
- [atomic-serial-channel-queue-handoff-2026-06-09.md](atomic-serial-channel-queue-handoff-2026-06-09.md) — the launch surface threads `launchWork` with the bound channel's `channelId`; the FIFO + cap + shutdown discipline is respected by reuse, not extended.
- [dependency-gated-route-registration-guard-2026-06-25.md](dependency-gated-route-registration-guard-2026-06-25.md) — the registration regression guard for this surface: `POST /operator/runs` was silently 404 in production because its deps weren't wired at the construction site. The offline route-inventory smoke (sharing the production wiring helper) is what catches that class.
- PR #1038 — extended the scoped-enumeration rule to both `GET /operator/repos` and `GET /operator/runs`: denylist first, dedup duplicate `owner/repo` bindings before the authz fan-out cap, then authz. This closed the bug where duplicate bindings consumed cap slots and crowded out distinct repos.
- Shipped via PR #968 under issue #907; the redaction-before-authz invariant is anchored by #950 and the operator-auth authority by #951. Run lifecycle admission moved into `launchWork` (queued/failed runs observable, two-phase idempotency) as a follow-up. Remaining deferred work: #1036 (operator run-index scale follow-ups).
