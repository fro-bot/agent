---
title: "feat: Put the Action's static agent policy in the system prompt"
type: feat
status: active
date: 2026-11-29
origin: docs/brainstorms/2026-11-29-system-prompt-policy-requirements.md
---

# feat: Put the Action's static agent policy in the system prompt

## Overview

Before each prompt, the Action writes two OpenCode V2 session instruction entries on the root session. One holds the invariant agent policy. The other holds the operator's `system-prompt-append` text, and is deleted when that input is empty. The prompt builder splits into a zero-argument policy text and a user turn that holds only selectors, per-run facts and the task. Fresh runs, resumed runs and overflow recovery's replacement session all take the same path.

## Problem Frame

Today the Action sends `harness_rules`, the Response Protocol, `output_contract` and the fixed agent context as user text on every run, and sends them again on every continuation. OpenCode V2 now has per-session instruction entries. These land in the session's frozen system baseline, survive resume and compaction, and are not copied into subagent sessions (see origin: docs/brainstorms/2026-11-29-system-prompt-policy-requirements.md).

## Requirements Trace

- R1. Each run makes the root session's entries match the current state: policy text, plus the caller text or its absence. This holds for fresh, resumed and replacement sessions.
- R2. The policy holds only invariant text. It states every delivery and surface rule; the run's choice among them lives in the user turn's selector, never in the policy.
- R3. The user turn carries the task, the delivery and surface selectors, and the per-run context. It carries no policy text.
- R4. Only the root session gets the entries.
- R5. A continuation's user turn has the same shape as a fresh run's.
- R6. A session from an earlier release receives the policy as a tail update.
- R7. A failed sync fails the run before the prompt is sent. There is no fallback layout. This plan narrows the retry rule; see Key Technical Decisions.
- R8. A new operator-only input, `system-prompt-append`, becomes the caller entry.
- R9. An oversized `system-prompt-append` is rejected when inputs are parsed.
- R10. `prompt` keeps its meaning. GitHub-authored content never goes into an entry.
- R11. Documentation states the trust boundary and that the input reaches only the root session.
- Success criteria: continuations add no copy of the policy, user turns shrink, and delivery is correct across modes. A real-binary wire test proves the policy's placement. Cache tokens are recorded for information only.

## Scope Boundaries

- No true continuation delta. The user turn re-sends the current per-run context in full.
- No cross-repository cache for the policy, and no plugin `context` hook.
- No protection of the entries against the agent. The agent's shell already inherits the server credential (`OPENCODE_PASSWORD`), so it can already call the server API, including writing entry keys of its own. The sync manages only its two keys; any other key persists. Root-only placement is a delivery boundary, not a security boundary.
- The gateway is unchanged. It builds its own prompt (`packages/gateway/src/execute/prompt.ts`).

### Deferred to Separate Tasks

- Move fro-bot/.github's persona, wiki and solutions context into `system-prompt-append`. This is a caller PR after release.
- Measure cache reads and writes on matched runs after release. This is informational only.

## Context & Research

### Relevant Code and Patterns

- `packages/runtime/src/agent/prompt.ts` (`buildAgentPrompt`, `buildAgentContextSection`, `buildResponseProtocolSection`, `buildOutputContractSection`, `getTriggerDirective`, `buildDeliveryModePreamble`) and `packages/runtime/src/agent/prompt-thread.ts` (`buildHarnessRulesSection`). Delivery branches read `responseDelivery`, `responseSurface`, `responseMode`, `resolvedOutputMode` and `nonPosting`. The Run Summary template, `responseFilePath`, `brokeredPushActive`, the issue number, `isRequestedReviewer` and `authorAssociation` are per-run values.
- `packages/runtime/src/agent/types.ts` (`PromptResult`, `PromptOptions`). `buildAgentPrompt` has one caller: `src/features/agent/execution-v2.ts`.
- `src/features/agent/execution-v2.ts` creates the session (~243-263) or resumes it (~264-267), switches model and agent (~272-294), builds the prompt (~296), then enters the send/retry loop (~340-447).
- `packages/runtime/src/agent/remote-client-action-v2.ts` is the Action-only V2 client. It already calls the experimental `POST /api/experimental/session/:id/wait`. Its local `sendNoContent` accepts only `PATCH | POST`. The gateway proxy allowlist (`gateway-routes-v2.ts`) mirrors only the shared client, so the new methods belong in this file.
- `src/harness/phases/execute.ts` `recoverFromContextOverflow` calls `executeOpenCodeV2` again with `continueSessionId: undefined`, so the same sync step covers the replacement session.
- Inputs: `action.yaml`, `src/harness/config/inputs.ts` (trim-to-null pattern for `prompt`; size caps throw and are returned as `err`), `ActionInputs` in `packages/runtime/src/shared/types.ts`, and the plumbing into `PromptOptions` at `src/harness/phases/execute.ts`.
- Real-binary provider-request harness: `src/harness/phases/execute-v2.integration.test.ts` (`startScriptedProvider` records raw request bodies; `startRealServer`, `executePhase`). The tests are gated on `FRO_BOT_OPENCODE_V2_BIN`. CI does not run this file today. The Sandbox integration job runs only the sandbox suite, the plugin suites and `ci-config-v2.tmpdir.integration.test.ts`.

### OpenCode 2.4.3 entry semantics (verified in the pinned source)

- `PUT /api/experimental/session/:id/instructions/entries/:key` with `{value: Json}` returns 204. It returns 413 when the JSON-serialized value exceeds 256 KiB, and 404 for an unknown session. Keys match `^[a-z0-9][a-z0-9._-]*$`.
- A PUT with a byte-identical value is a no-op: no row write and no notice. `DELETE` of a missing key returns 204.
- A PUT before the session's first model step lands in the frozen baseline (`system[1]`). A PUT after that becomes a tail update at the next step.
- Entries render in ascending key order as `<context key="...">value</context>`. A string value renders as plain text.
- The `subagent` tool calls `Session.create`, not `fork`, so subagent sessions get no entries.

### Institutional Learnings

- `docs/solutions/best-practices/response-file-is-untrusted-input-2026-07-11.md`: target and surface stay bound to trusted event context. Selectors come from the same resolved values the finalizer uses.
- `docs/solutions/logic-errors/terminal-outcomes-must-survive-deadline-cleanup-2026-07-24.md`: a pre-prompt failure must survive cleanup as the run's primary outcome.
- `docs/solutions/logic-errors/injected-deny-blocks-own-delivery-path-2026-07-13.md`: test delivery against the composed permissions.
- `docs/plans/2026-10-27-001-feat-opencode-v2-migration-plan.md` (active): fail before prompting on setup failure, and never resend an ambiguous prompt POST.

## Prior-Art Survey

```json
{
  "schema_version": 2,
  "verdict": "extend",
  "scope": "src/, packages/runtime/src, packages/opencode-plugin/src, packages/gateway/src",
  "freshness": {"vcs_reference": "b4bd0a93"},
  "budget": {"max_search_passes": 6, "max_candidate_inspections": 12, "exhausted": false},
  "candidates": [
    {
      "path_or_symbol": "packages/runtime/src/agent/remote-client-action-v2.ts",
      "description": "Action-only V2 client with switchAgent, switchModel, waitSession and updateSession; already calls an experimental route",
      "disposition": "extend"
    },
    {
      "path_or_symbol": "packages/runtime/src/agent/prompt.ts (buildAgentPrompt)",
      "description": "Builds the whole prompt, policy included, as one user message",
      "disposition": "extend"
    },
    {
      "path_or_symbol": "src/services/setup/ci-config-v2.ts (buildCIConfigV2)",
      "description": "Builds the server config; config instructions would apply server-wide",
      "disposition": "insufficient",
      "insufficiency_reason": "Config instructions reach every session, subagents included, so the Response Protocol would leak to them"
    },
    {
      "path_or_symbol": "agent option on createSession and switchAgent",
      "description": "Selects a named agent; the Action sets no agent instructions",
      "disposition": "insufficient",
      "insufficiency_reason": "Agent config is server-wide and applies to child sessions that use the agent"
    }
  ]
}
```

## Key Technical Decisions

- **One idempotent sync step.** It runs in `executeOpenCodeV2` after the model and agent switch and before the prompt is built. It PUTs the policy, then PUTs or DELETEs the caller entry, on every run without reading first. An unchanged PUT and a missing-key DELETE are both no-ops, so no read-and-compare is needed. Overflow recovery re-enters `executeOpenCodeV2`, so recovery gets this step with no code of its own.
- **Keys sort the policy first.** Use one stable prefix with ordered suffixes (for example `frobot-0-policy` and `frobot-1-caller`), because OpenCode orders entries by key.
- **Narrowed retry (amends R7).** Retry the failed write once on a network error or a 5xx. Fail immediately on 401, 404 or 413. The sync runs inside the existing `deadline.run` with its own stage label and shares the run's deadline signal, so deadline expiry is the existing execution timeout, named by that stage label, and is never retried. Any other thrown error takes the existing pre-prompt failure path, the same one a failed model switch takes today, and names the entry key, operation, status and attempt count. No error carries entry text, response bodies or headers.
- **A partially written pair needs no repair code.** If the policy write succeeds and the caller write fails, the run fails before prompting. The next run's sync rewrites both entries.
- **The policy is a zero-argument function.** It takes no run values, which keeps the policy invariant by construction. Every delivery and surface branch becomes a named rule in the policy. The user turn carries a `<delivery_selector>` block naming the run's delivery, surface and response mode, with the per-run values the old prose interpolated (Run Summary values, response-file path, brokered-push flag, issue number).
- **The latest selector governs delivery.** The policy states that the `<delivery_selector>` in the latest user turn decides this run's delivery. Delivery instructions in earlier turns don't apply. This covers resumed sessions whose history still contains full prompts from older releases, and sessions where a review, a mention and a silent run share one session.
- **The selector has one trusted position.** The selector block comes before any GitHub-authored content in the user turn. The policy says only that first block governs, and selector-like text inside GitHub-authored content is data.
- **The precedence text is reworded.** `<user_supplied_instructions>` currently refers to rules in `<harness_rules>` and `<output_contract>`, which are leaving the user turn. It now refers to the system policy and the current `<delivery_selector>`.
- **The input cap uses serialized bytes.** `system-prompt-append` is trimmed, and a whitespace-only value counts as unset. It is rejected when the UTF-8 byte length of its JSON-serialized value exceeds 256 KiB. The value is not masked: it is operator text, and error paths never echo it.

## Open Questions

### Resolved During Planning

- Does writing an unchanged value add an update notice? No. The write is a no-op.
- Entry ordering? Ascending by key. The key names encode the order.
- Can the root agent reach the route? Only with the server credential, which its shell already inherits. This is the existing exposure and is out of scope.
- Does overflow recovery need its own seeding? No. It calls `executeOpenCodeV2` again.

### Deferred to Implementation

- Exact wording of each policy rule, and the selector field names. These settle while the existing prompt assertions are being moved.
- Whether `PromptResult` gains a `policy` field or the two builders are called separately. Either works; pick whichever keeps `execution-v2.ts` simplest.

## High-Level Technical Design

> _This illustrates the intended approach and is directional guidance for review, not implementation specification. The implementing agent should treat it as context, not code to reproduce._

```mermaid
sequenceDiagram
  participant A as Action (executeOpenCodeV2)
  participant S as OpenCode server
  A->>S: create or resume root session
  A->>S: switch model / agent (resume only)
  A->>S: PUT entry frobot-0-policy (invariant policy)
  alt system-prompt-append set
    A->>S: PUT entry frobot-1-caller
  else unset
    A->>S: DELETE entry frobot-1-caller
  end
  Note over A,S: retry once on network/5xx/timeout; 401/404/413 fail now
  A->>S: prompt { selector + per-run context + task }
  S-->>S: system = base, baseline(entries), messages
```

## Implementation Units

- [ ] **Unit 1: Entry calls in the Action V2 client**

**Goal:** Add calls that write and remove a session instruction entry.

**Requirements:** R1, R7

**Dependencies:** None

**Files:**

- Modify: `packages/runtime/src/agent/remote-client-action-v2.ts`
- Modify: `src/features/agent/execution-v2.fixture.ts`
- Test: `packages/runtime/src/agent/remote-client-action-v2.test.ts`

**Approach:**

- Add `putInstructionEntry(sessionId, key, value)` and `deleteInstructionEntry(sessionId, key)`, and widen `sendNoContent` to `PUT | DELETE`.
- Keep the existing `V2CallError` shape and map 413 to a distinguishable status, with no body or URL in errors.
- The scripted fixture records both calls in its order log.

**Patterns to follow:** `waitSession` in the same file, and the `send` error mapping in `remote-client-v2.ts`.

**Test scenarios:**

- Happy path: the PUT sends `{value}` to the encoded entry path and resolves on 204.
- Happy path: the DELETE resolves on 204, including for a key that was never written.
- Error path: 413, 404 and 401 each map to their status, and the error contains no value text.
- Error path: a network failure maps to the network kind.

**Verification:** The client tests pass, and the fixture exposes both calls to the execution tests.

- [ ] **Unit 2: Split the prompt into policy and user turn**

**Goal:** Produce the invariant policy text and a user turn that holds no policy text.

**Requirements:** R2, R3, R5, R10

**Dependencies:** None

**Files:**

- Modify: `packages/runtime/src/agent/prompt.ts`
- Modify: `packages/runtime/src/agent/prompt-thread.ts`
- Modify: `packages/runtime/src/agent/types.ts`
- Test: `packages/runtime/src/agent/prompt.test.ts`
- Test: `packages/runtime/src/agent/prompt-thread.test.ts`

**Approach:**

- Move the static prose of `harness_rules`, the Response Protocol, `output_contract` and the fixed agent context into a zero-argument policy builder. Phrase each delivery and surface branch as a rule keyed on the selector.
- Add a `<delivery_selector>` block to the user turn. It holds delivery, surface, response mode, the Run Summary values, the response-file path, the brokered-push flag and the issue number. The task directive and delivery-mode preamble stay in the user turn, because they name the run's task.
- Add the "latest selector governs delivery" rule to the policy, and reword the `<user_supplied_instructions>` precedence line.
- Continuation turns use the same builder as fresh runs.

**Execution note:** Move the existing ~45 delivery and surface assertions first, as table-driven parity cases, before restructuring the builder.

**Test scenarios:**

- Happy path: the policy text is identical across every reachable trigger, delivery and surface combination, and contains no run ID, path, repo, SHA or login.
- Happy path, table-driven over the reachable combinations: each user turn carries the selector fields and per-run values the old prompt carried. Cover PR review (file verdict required, or silent); a PR mention (verdict optional); a review-thread mention (top-level comment); issue and discussion (one comment, no verdict); and schedule/dispatch (`model-gh` or silent, `working-dir` versus `branch-pr`, no numbered target).
- Edge case: `response-mode: none` names a non-posting selector, and the user turn carries no posting instruction.
- Edge case: a continuation user turn has the same shape as a fresh one and contains no policy text.
- Integration: review, then mention, then a silent run built for one logical key give three user turns whose selectors differ, against one unchanged policy.
- Error path: a comment body containing a forged `<delivery_selector>` still yields exactly one canonical selector, placed before all GitHub-authored content.
- Edge case: the precedence line names the system policy and the current selector, not `<harness_rules>` or `<output_contract>`.

**Verification:** No user turn contains any sentence of the policy text, and the parity table passes.

- [ ] **Unit 3: `system-prompt-append` input**

**Goal:** Parse, bound and carry the operator's caller text.

**Requirements:** R8, R9, R11

**Dependencies:** None

**Files:**

- Modify: `action.yaml`
- Modify: `src/harness/config/inputs.ts`
- Modify: `packages/runtime/src/shared/types.ts`
- Modify: `packages/runtime/src/agent/types.ts`
- Modify: `src/harness/phases/execute.ts`
- Test: `src/harness/config/inputs.test.ts`

**Approach:**

- Trim the value, and treat empty or whitespace-only as unset (null). Reject the input when the UTF-8 byte length of `JSON.stringify(value)` exceeds 256 KiB, using the existing throw-and-return-`err` pattern. The error gives the size and never the text.
- Carry the value through `ActionInputs` into `PromptOptions`, next to `customPrompt`.
- The `action.yaml` description states that the input reaches only the root session, must be static workflow text or trusted-ref content, and must never be built from event payloads or PR-head files. It also says rules that must bind subagents belong in permissions or delegation prompts. Give the input no default.

**Test scenarios:**

- Happy path: text is trimmed and carried through.
- Edge case: unset, empty and whitespace-only all parse to null.
- Edge case: exactly 256 KiB serialized is accepted, and one byte more is rejected. Cover multibyte and escaped characters (quotes, backslashes, newlines).
- Error path: the rejection message names the input and its size, without any of its text.
- Happy path: the `action.yaml` description contains the root-only and trust-boundary wording.

**Verification:** Input tests pass, and `action-input-defaults-guard` still passes.

- [ ] **Unit 4: Entry sync before the prompt**

**Goal:** Bring the root session's entries to the current state before every prompt, or fail the run before prompting.

**Requirements:** R1, R4, R5, R6, R7

**Dependencies:** Units 1, 2, 3

**Files:**

- Modify: `src/features/agent/execution-v2.ts`
- Modify: `dist/` (rebuilt bundle covering Units 1-4)
- Test: `src/features/agent/execution-v2.test.ts`
- Test: `src/harness/phases/execute.test.ts`

**Approach:**

- After the model and agent switch and before the prompt build, run the sync inside `deadline.run` with the run's signal. The sync PUTs the policy, then PUTs the caller entry, or DELETEs it when the input is null.
- On a network error, 5xx or timeout, retry the failed write once while budget remains. On 401, 404, 413 or an expired deadline, throw at once. The thrown error reaches the existing catch and becomes the run's pre-prompt failure, so no prompt POST is made.
- Remove the policy text from the prompt sent in the loop. Prompt retries reuse the synced entries.

**Patterns to follow:** The existing model/agent switch block and its "Failed to configure the continued session" failure in the same function.

**Test scenarios:**

- Happy path: on a fresh session, the order is create, PUT policy, DELETE caller (input unset), then prompt.
- Happy path: on a resumed session, the order is resume, switch, PUT policy, PUT caller (input set), then prompt.
- Happy path: the sent prompt text contains the selector and none of the policy text.
- Edge case: a caller set on one run and unset on the next makes the second run DELETE the caller entry.
- Error path: a 5xx on the policy PUT is retried once, then succeeds, and the prompt is sent.
- Error path: two 5xx responses fail the run, and no prompt is sent.
- Error path: 413, 404 or 401 fails at once with no retry and no prompt sent.
- Error path: policy PUT succeeds, then the caller PUT fails twice. The run fails before prompting, and the error names the caller entry.
- Error path: the deadline expires during sync. The run fails before prompting as the existing execution timeout, labelled with the sync stage, and no further write is attempted.
- Error path: no failure message or log line contains entry text.
- Integration (`execute.test.ts`): overflow recovery's replacement execution performs the sync again before its prompt.

**Verification:** Sync runs exactly once per execution and before any prompt POST, and every failure leaves no prompt sent. `bun run build` leaves no diff after the rebuilt `dist/` is committed.

- [ ] **Unit 5: Real-binary wire test and its CI step**

**Goal:** Prove the policy's placement against the pinned OpenCode binary.

**Requirements:** R1, R3, R4, R6, success criteria

**Dependencies:** Unit 4

**Files:**

- Create: `src/features/agent/system-policy.integration.test.ts`
- Modify: `.github/workflows/ci.yaml`. This is one step in the Sandbox integration job, alongside the existing real-binary steps. It is a CI change, so Marcus approves it before it lands.

**Approach:**

- Reuse the scripted-provider and real-server helpers from `src/harness/phases/execute-v2.integration.test.ts`. Extract them only if sharing needs it.
- Parse each recorded provider request.
- Tell the root's generation request apart from the child's by their session, not by title or summary requests.
- Script a subagent call so a child request exists.

**Test scenarios:**

- Integration: on a fresh root, the policy and then the caller text appear in the system content, in that order. Neither appears in the newly submitted user message.
- Integration: a scripted subagent's request has neither entry. Assert that a child request exists.
- Integration: resuming with unchanged entries adds no update notice to the next request.
- Integration: resuming with a cleared caller input makes the next request carry the removal notice, and the policy stays.
- Integration: a root session that already ran one step with no entries (an earlier-release session) gets the policy as a tail update on its next request, and its earlier user turn stays in history.

**Verification:** The test runs and passes in CI on the pinned binary rather than skipping. Run it locally once with `FRO_BOT_OPENCODE_V2_BIN` set.

- [ ] **Unit 6: Documentation**

**Goal:** Document the new layout and the input.

**Requirements:** R8, R11

**Dependencies:** Units 2-4

**Files:**

- Modify: `README.md` (inputs list and table)
- Modify: `docs/wiki/Setup and Configuration.md` (Action Inputs)
- Modify: `docs/wiki/Prompt Architecture.md`
- Modify: `ARCHITECTURE.md` (prompt layout paragraph)

**Approach:**

- State that the system policy is root-only and that the latest selector governs delivery.
- Document `system-prompt-append` and its trust boundary.
- Say the caller text is persisted in the session and sent to the model provider, so it is no place for secrets. Clearing the input removes the entry but does not erase text the session has already seen.
- Follow the `generating-project-docs` skill for README and ARCHITECTURE edits.

**Test expectation:** none. This unit only changes docs. The existing doc link and frontmatter tests still pass.

**Verification:** Docs match the shipped behavior, and `test:scripts` passes.

## System-Wide Impact

- **Interaction graph:** Only `executeOpenCodeV2` changes its call sequence. Overflow recovery inherits the change. The gateway and the plugin are untouched.
- **Error propagation:** A sync failure is a pre-prompt execution failure. It flows through the existing catch, job summary and lifecycle trace as the run's primary outcome.
- **State lifecycle risks:** Entries persist in the session database and are restored with the cache or S3 backup. Idempotent sync on every run repairs a partial or stale pair of the two managed keys.
- **Unchanged invariants:**
  - Exactly one response per invocation.
  - The response-file contract and finalizer delivery.
  - The meaning and position of `prompt`.
  - The session logical keys.
  - The shared V2 client and the gateway route allowlist.

## Risks & Dependencies

| Risk | Mitigation |
| --- | --- |
| The experimental entry route changes in a future OpenCode pin | The CI wire test (Unit 5) runs on every pin bump. A route failure fails runs visibly instead of silently degrading. |
| The parity rework drops a delivery rule | Unit 2 converts the existing assertions into table-driven cases before restructuring. |
| An older session's history contradicts the current selector | The policy's "latest selector governs delivery" rule. Tests prove the builder emits distinct selectors against one policy; model compliance is not proven by tests and is checked on live runs after release. |
| Mutation of entries by the agent | Declined, because it is covered by the existing trust model: the agent's shell already holds the server credential. |
| Persisting or publishing after a sync failure | Declined, because it is covered by the existing pre-prompt failure path and idempotent re-sync. |
| Compaction recalling old caller text | Declined, because it is not established at the current pin. OpenCode rebases entries on compaction. |

## Documentation / Operational Notes

- Release notes: callers can move standing persona or wiki context from `prompt` into `system-prompt-append`. The fro-bot/.github migration follows separately.
- After release, compare user-turn size, session growth and cache tokens on a matched continuation pair in Langfuse, for information. In the same check, confirm a traced run records the policy once, not on every request (the plugin already treats `metadata.experimental.instructions` system parts as duplicate content), and that a resumed review, mention and silent run deliver as their selectors say.

## Sources & References

- **Origin document:** [docs/brainstorms/2026-11-29-system-prompt-policy-requirements.md](../brainstorms/2026-11-29-system-prompt-policy-requirements.md)
- Related issue: #2456. Related past work: `docs/plans/2026-04-07-001-refactor-prompt-xml-architecture-plan.md`, recorded as done. That plan kept everything in the user message because OpenCode then offered no system-prompt control. This plan uses V2 session entries.
- OpenCode 2.4.3: `packages/core/src/session/instruction-entry.ts`, `instruction-state.ts`, `context.ts`, `packages/server/src/handlers/session.ts`.
