---
title: "feat: Verify the deliverable on runs that post to GitHub themselves"
type: feat
status: active
date: 2026-12-03
origin: docs/brainstorms/2026-11-30-delivery-check-requirements.md
---

# feat: Verify the deliverable on runs that post to GitHub themselves

## Overview

Add an opt-in `expect-delivery` input for `model-gh` runs. The caller declares a comment on an issue or PR, an update to an issue, or `infer`. Under `infer`, the agent lists the URLs it delivered in a run-scoped receipt. At finalize, the Action reads each target back with its own client and fails the job when a target doesn't verify. The root trace carries the reason (`not-delivered`, `wrong-target` or `unverifiable`).

## Problem Frame

On `model-gh` runs the agent holds the token and writes to GitHub itself. Finalize treats execution success as delivery success, so a run that delivered nothing ends green (see origin: `docs/brainstorms/2026-11-30-delivery-check-requirements.md`). The #2414 review confirmed this for runs that left their report as assistant text and for runs that stopped before their final write.

## Requirements Trace

- R1–R3: the declaration input, its no-op default, and that it applies only to `model-gh` (Units 2, 4).
- R4–R7: the `infer` receipt. It's a claim that must be parsed and is never fetched. A missing receipt means `not-delivered`, and the guarantee is deliberately narrow (Units 3, 4).
- R8–R10: read-back for each kind of target, identity resolution, and a bounded time (Units 1, 4).
- R11–R13: the job fails with a value-free message, the root trace records the reason, and an earlier failure still wins (Unit 4).
- Success criteria: callers who don't opt in see no change, and fro-bot/.github's daily jobs can adopt `infer`. The plan covers this with the AE7 test and the docs in Unit 5. Caller adoption is a separate PR.

## Scope Boundaries

- No write interception, and no change to how the agent gets its credential.
- No content checks. `infer` proves only that the claimed writes are real (origin R7).
- `activity_seen` and `commentsPosted` stay informational.
- No per-target `fro_bot.delivery.*` attributes, so infra needs no keep-list change.
- Declarations for a new issue or a new PR are out. Creations go through `infer`.

### Deferred to Separate Tasks

- Adopting `infer` in fro-bot/.github's daily Remediate and Observe jobs: a separate PR in fro-bot/.github after release.
- Review-verdict completeness (#2414 group 3): Systematic.

## Context & Research

### Relevant Code and Patterns

- Input parsing: `src/harness/config/inputs.ts` (`response-mode` read, trim and parse-throw), `packages/runtime/src/shared/types.ts` (`ActionInputs`), `action.yaml`.
- Delivery mode: `packages/runtime/src/agent/response-delivery.ts`. `model-gh` is selected in `src/harness/phases/bootstrap.ts`.
- Run-scoped agent file: `resolveResponseFilePath` in `bootstrap.ts` (random nonce, preseed guard, `RUNNER_TEMP`). The reader is `readAndParseResponseFile` in `src/features/agent/response-post.ts`, which uses `readTextNoFollow` from `packages/runtime/src/shared/safe-read.ts`. The isolated permission allow-list already covers that directory (`packages/runtime/src/agent/ci-config-v2.ts`).
- Agent instructions: `buildDeliverySelectorSection` in `packages/runtime/src/agent/prompt.ts`, and the static, zero-argument policy in `packages/runtime/src/agent/system-policy.ts`, keyed on selector fields.
- Finalize convergence: `finish()` in `src/harness/phases/finalize.ts`. Every branch returns through it. `readRepositoryActivity` in the same file holds the bounded-timeout and start-time pattern.
- Outcome flow: `src/harness/run.ts`. `failureReason` feeds the root `fro_bot.reason`, `deliverySucceeded` is derived from `exitCode`, and incomplete-verification reasons outrank `failureReason`. The run start time is `Date.now()` taken before bootstrap.
- GraphQL: `client.graphql` usage in `src/features/context/graphql.ts`.
- Identity today: `getBotLogin` and `BOT_LOGIN_FALLBACK` in `src/services/github/client.ts`. These use `GET /user`, which fails for installation tokens, and the fallback sentinel can collide with a real login. They are not used for this check.

### Institutional Learnings

- `docs/solutions/best-practices/response-file-is-untrusted-input-2026-07-11.md`: use a nonce path outside the checkout and a strict bounded schema, and derive privileged targets from trusted context. Receipt URLs are claims.
- `docs/solutions/security-issues/relative-response-file-write-silently-lost-review-2026-08-21.md`: give the agent an absolute path, and test where the bytes actually land.
- `docs/solutions/logic-errors/terminal-outcomes-must-survive-deadline-cleanup-2026-07-24.md`: an earlier execution failure wins over a later delivery failure.
- `docs/solutions/logic-errors/file-existence-is-not-deliverable-existence-2026-08-08.md`: an unknown result is not an absent one, so a failed read means `unverifiable`.
- `docs/solutions/workflow-issues/verify-behavior-not-signal-2026-08-23.md`: assert the remote state, not the tool call.
- `docs/solutions/logic-errors/inferred-counters-are-not-control-flow-authority-2026-08-08.md`: `commentsPosted` stays informational.

## Prior-Art Survey

```json
{
  "schema_version": 2,
  "verdict": "extend",
  "scope": "fro-bot/agent root Action: src/harness, src/features, src/services/github, src/shared, packages/runtime/src/agent",
  "freshness": {
    "vcs_reference": "1f0962f83d8983b5e35ff3111f605578dd7053aa"
  },
  "budget": {
    "max_search_passes": 4,
    "max_candidate_inspections": 15,
    "exhausted": false
  },
  "candidates": [
    {
      "path_or_symbol": "src/harness/phases/finalize.ts:readRepositoryActivity + finish()",
      "description": "Report-only model-gh read-back after the run with a bounded timeout and start-time filter; finish() is where every finalize branch converges with the final exit code.",
      "disposition": "extend"
    },
    {
      "path_or_symbol": "src/harness/run.ts:failureReason / deliverySucceeded",
      "description": "One failure reason slot feeds the root fro_bot.reason; deliverySucceeded is derived from the exit code.",
      "disposition": "extend"
    },
    {
      "path_or_symbol": "src/harness/phases/bootstrap.ts:resolveResponseFilePath",
      "description": "Run-scoped, nonce'd, preseed-guarded path under RUNNER_TEMP created before execution; file-convention only today.",
      "disposition": "extend"
    },
    {
      "path_or_symbol": "src/features/agent/response-post.ts:readAndParseResponseFile",
      "description": "Size caps, strict parse and no-follow contained read of an agent-written file with typed failure reasons.",
      "disposition": "reuse"
    },
    {
      "path_or_symbol": "packages/runtime/src/shared/safe-read.ts:readTextNoFollow",
      "description": "Regular-file-only, no-follow, size-bounded read of agent-writable paths.",
      "disposition": "reuse"
    },
    {
      "path_or_symbol": "packages/runtime/src/agent/prompt.ts:buildDeliverySelectorSection + system-policy.ts:buildSystemPolicy",
      "description": "Per-run delivery selector fields plus a static policy keyed on them.",
      "disposition": "extend"
    },
    {
      "path_or_symbol": "src/harness/config/inputs.ts:parseActionInputs",
      "description": "Input read, trim and parse-throw pattern.",
      "disposition": "extend"
    },
    {
      "path_or_symbol": "src/services/github/client.ts:getBotLogin",
      "description": "GET /user identity with a sentinel fallback.",
      "disposition": "insufficient",
      "insufficiency_reason": "Cannot resolve installation-token identity and the sentinel can collide with a real login."
    },
    {
      "path_or_symbol": "src/features/context/graphql.ts:executeIssueQuery",
      "description": "client.graphql issue and PR context queries with the run's Octokit.",
      "disposition": "extend"
    },
    {
      "path_or_symbol": "src/harness/phases/review-reconciliation.ts:isBotReview",
      "description": "After-run login and start-time check for PR reviews only.",
      "disposition": "insufficient",
      "insufficiency_reason": "PR reviews only, never fails the run; only its login and start-time filter are borrowable."
    },
    {
      "path_or_symbol": "src/features/agent/streaming-v2.ts:commentsPosted",
      "description": "Counter from matching gh comment commands in shell text.",
      "disposition": "insufficient",
      "insufficiency_reason": "Text-based; misses edits, gh api writes, issue creation and reviews, and has no target or author."
    },
    {
      "path_or_symbol": "src/shared/lifecycle-tracer.ts",
      "description": "Root outcome and reason channel for trace results.",
      "disposition": "reuse"
    }
  ]
}
```

## Key Technical Decisions

- **One input, a small grammar.** `expect-delivery` accepts `comment:<n>`, `update:<n>` or `infer`. An empty value means off, and anything else fails at input parsing, the same way `response-mode` does. It is one input because the three forms are mutually exclusive.
- **Identity comes from the shared token through GraphQL `viewer`.** The Action's Octokit and the agent's `gh` use the same `github-token`, so the run's identity is that token's login. It is resolved once at finalize, and only when a declaration is active. If the lookup fails, every target fails as `unverifiable`, and the `fro-bot` sentinel is never used. Unit 1 confirms on real tokens that `viewer` names the login that authors comments and edits.
- **Body edits use GraphQL `editor` and `lastEditedAt`.** Comments and creations use REST or GraphQL author and created time. If the edit metadata is null, the edit is not counted. A comment on that issue still satisfies `update:<n>` (origin R8). Unit 1 confirms the fields with real tokens.
- **The receipt reuses the response-file mechanics.** It gets a separate nonce file in the same run-scoped directory, created only when the declaration is `infer`. It has a strict schema (a bounded list of URL strings) and is read with the same no-follow, size-capped read. URLs are parsed into owner, repository, kind, number and optional comment id with a fixed pattern. They are never fetched as written.
- **Run start time.** The existing pre-bootstrap `Date.now()`, rounded down to the second, minus 5 s. GitHub timestamps have one-second precision, and runner clocks drift slightly.
- **The check runs in `finish()`, and only when the incoming exit code is 0.** An earlier failure keeps its outcome and reason (origin R13). The recoverable-LLM-error branch exits 0 after the Action posts its own error comment under the same login. With a declaration active, that branch fails as `not-delivered` without a read-back, so the error comment can't satisfy `comment:<n>`.
- **Outcome channel.** `FinalizeResult` gains an optional reason, and `run.ts` copies it into `failureReason`, so the root `fro_bot.reason` carries it and no infra keep-list change is needed. The root also gets one `delivery.check` event listing the checked target kinds and their results. Incomplete-verification reasons still outrank it.
- **Agent instruction.** The selector gains `expected_delivery` and, under `infer`, `delivery_receipt` (an absolute path). The static policy gets one rule keyed on those fields. The Response Protocol is not used, because it applies only when an issue number is present.
- **Bounded time.** A total budget of 15 s for identity plus every read. A target whose read hasn't finished in time fails as `unverifiable`. The bound is in the same order as `activity_seen`'s 5 s, scaled for up to 10 receipt items.

## Open Questions

### Resolved During Planning

- The run's identity for PAT, App and `GITHUB_TOKEN` tokens: GraphQL `viewer`, confirmed by the Unit 1 probe before Unit 4 relies on it.
- Whether the agent can pre-seed the receipt: no. It learns the nonce path only from the prompt, and the preseed guard rejects an existing file. Even so, the receipt is a claim, and the read-back is what proves delivery.
- Where the receipt lives: next to the response file, under the same run-scoped directory, with its own nonce.
- Whether the declared target is passed to the agent: yes, through the selector, for all three forms.

### Deferred to Implementation

- The exact receipt schema field names and the item cap (around 10 URLs).
- Whether body-edit metadata comes from issue `lastEditedAt` alone, or also needs `userContentEdits` to name the editor. The Unit 1 probe decides.
- Exact GraphQL query shapes.

## High-Level Technical Design

> _This illustrates the intended approach and is directional guidance for review, not implementation specification. The implementing agent should treat it as context, not code to reproduce._

| Delivery mode | `expect-delivery` | Incoming exit | Branch | Result |
| --- | --- | --- | --- | --- |
| any | empty | any | any | unchanged (no API calls) |
| not `model-gh` | set | any | any | one warning; unchanged |
| `model-gh` | set | non-zero | any | unchanged (earlier failure wins) |
| `model-gh` | set | 0 | recoverable LLM error | exit 1, `not-delivered`, no read-back |
| `model-gh` | `comment:<n>` | 0 | success | read comments on #n by identity at or after start → pass, else `not-delivered` |
| `model-gh` | `update:<n>` | 0 | success | body edit by identity at or after start, or comment as above → pass, else `not-delivered` |
| `model-gh` | `infer` | 0 | success | no receipt or empty receipt → `not-delivered`. Foreign or unparseable URL → `wrong-target`. Each item read back → all pass, else first failure's reason |
| `model-gh` | set | 0 | identity, API or timeout failure | `unverifiable` |

## Implementation Units

- [ ] **Unit 1: Probe identity and edit metadata on real tokens**

**Goal:** Confirm the GraphQL `viewer` login, comment author, issue and PR creator, and issue-body `editor`/`lastEditedAt` with a PAT and an App installation token. The check depends on all of these.

**Requirements:** R8, R9

**Dependencies:** None

**Files:**

- None committed. Results are recorded in this plan's Unit 4 notes.

**Approach:**

- Use a throwaway branch in fro-bot/.github with a dispatch workflow. One job uses `FRO_BOT_PAT`, and one uses an App token from `actions/create-github-app-token`. Each job edits a scratch issue body, comments on it, and opens a scratch issue, then queries the fields.
- Record which login each field reports and whether `viewer` matches it. Delete the branch, the scratch issues and the caches afterwards.

**Test scenarios:**

- Test expectation: none -- this is a live probe whose result is recorded in the plan, not shipped code.

**Verification:**

- For both token types, `viewer` equals the author and creator logins and the body editor. If it doesn't, the plan's identity decision is revised before Unit 4.

- [ ] **Unit 2: `expect-delivery` input**

**Goal:** Parse the declaration, and warn and ignore it outside `model-gh`.

**Requirements:** R1, R2, R3

**Dependencies:** None

**Files:**

- Modify: `src/harness/config/inputs.ts`, `packages/runtime/src/shared/types.ts`, `action.yaml`, `src/harness/phases/bootstrap.ts`
- Test: `src/harness/config/inputs.test.ts`, `src/harness/phases/bootstrap.test.ts`

**Approach:**

- Use a discriminated union: off, comment on `n`, update `n`, or infer. `n` is a positive integer.
- The `model-gh` gate and the single warning live in bootstrap, which knows the delivery mode.

**Patterns to follow:**

- `response-mode` parsing in `inputs.ts`.

**Test scenarios:**

- Happy path: `comment:12`, `update:7` and `infer` parse to their variants, and surrounding whitespace is trimmed.
- Edge case: an empty or unset value means off, with no warning (AE7).
- Error path: `comment:`, `comment:0`, `comment:-1`, `comment:1.5`, `pr` and `infer:1` throw a value-free error naming the input.
- Integration: an `issue_comment` run (`file-convention`) with a declaration logs exactly one warning, and its delivery is unchanged (AE8).

**Verification:**

- Parsing tests pass, and the warning is emitted once.

- [ ] **Unit 3: Receipt path and agent instruction**

**Goal:** Give the agent its declared target and, under `infer`, an absolute receipt path. Read the receipt back safely.

**Requirements:** R4, R5, R6

**Dependencies:** Unit 2

**Files:**

- Modify: `src/harness/phases/bootstrap.ts`, `packages/runtime/src/agent/response-file.ts`, `packages/runtime/src/agent/prompt.ts`, `packages/runtime/src/agent/system-policy.ts`
- Create: `src/features/agent/delivery-receipt.ts`
- Test: `src/features/agent/delivery-receipt.test.ts`, `packages/runtime/src/agent/prompt.test.ts`, `packages/runtime/src/agent/system-policy.test.ts`, `src/harness/phases/bootstrap.test.ts`

**Approach:**

- Bootstrap creates the receipt nonce path only for `model-gh` with `infer`, using the response file's preseed guard. In an isolated run it uses the same handed-over directory.
- The selector gains `expected_delivery` (always present when a declaration is active) and `delivery_receipt` (`infer` only). The static policy rule tells the agent to deliver the declared target. Under `infer`, it also says to write the receipt as the last step, listing every GitHub item delivered.
- The reader applies the no-follow, size-capped read and a strict schema (a bounded array of strings), then parses each URL with a fixed pattern for issue, PR, issue-comment and PR-comment URLs on `https://<server>/<owner>/<repo>/…`.

**Execution note:** Test first for the reader and the URL parser. They take untrusted input.

**Patterns to follow:**

- `resolveResponseFilePath`, `readAndParseResponseFile`, `buildDeliverySelectorSection`.

**Test scenarios:**

- Happy path: a receipt with one issue-comment URL and one issue URL parses into two typed targets.
- Edge case: an empty array or a missing file means `not-delivered` (AE2), and an item count over the cap is rejected.
- Error path: a symlink receipt, an oversized file, invalid JSON, non-string items, a URL on another repository (`wrong-target`, AE3), a non-GitHub host, and a URL with a query string or fragment.
- Integration: the selector carries an absolute receipt path that bootstrap created and that doesn't yet exist. A run with no declaration has neither selector field, and the policy rule is inert without them.

**Verification:**

- The reader rejects every malformed case with a typed reason, and the prompt and policy tests pin the new fields and rule.

- [ ] **Unit 4: Read-back at finalize and outcome**

**Goal:** Verify each target, fail the job with a reason, and record the result on the root.

**Requirements:** R7, R8, R9, R10, R11, R12, R13

**Dependencies:** Units 1, 2, 3

**Files:**

- Create: `src/harness/phases/delivery-check.ts`
- Modify: `src/harness/phases/finalize.ts`, `src/harness/run.ts`, `src/shared/lifecycle-tracer.ts` (event only, if needed)
- Test: `src/harness/phases/delivery-check.test.ts`, `src/harness/phases/finalize.test.ts`, `src/harness/run-lifecycle.test.ts`

**Approach:**

- `finish()` runs the check only when a declaration is active on `model-gh` and the incoming exit code is 0. The recoverable-LLM-error branch short-circuits to `not-delivered`.
- The check resolves `viewer` once, then reads each target within the 15 s total budget. Comments are matched by author and created time, and creations by creator and created time. A body edit is matched by editor and last-edit time, or by a matching comment. A read error, a timeout or a null field means `unverifiable`.
- Reason precedence across targets: `wrong-target` before `unverifiable` before `not-delivered`.
- On failure, finalize returns exit 1 with the reason. It logs one `core.setFailed` message naming the target kind and the reason, with no URLs or content. `run.ts` copies the reason into `failureReason`. The root gets a `delivery.check` event.

**Execution note:** Test first, with a stubbed Octokit for each acceptance example.

**Patterns to follow:**

- `readRepositoryActivity` (timeout, start time), and `isBotReview` (login match).

**Test scenarios:**

- Happy path: `comment:12` with a comment by the identity after start passes (AE1 inverse). `update:4` with a body edit by the identity after start passes (AE4). `infer` with two valid items passes.
- Edge case: a comment by the identity 3 s before start falls inside the 5 s slack and passes. One 10 s before start fails. An old issue that was only labelled during the run fails as `not-delivered` (AE5). A body edit whose `lastEditedAt` is null counts only if a comment matches.
- Error path: no matching comment means `not-delivered` (AE1). Identity lookup failure means `unverifiable` (AE6). One read returning 500 or timing out makes that target `unverifiable`. A receipt mixing a valid item with a foreign URL fails as `wrong-target`.
- Integration: incoming exit 1 from execution plus no delivery keeps the original failure and reason (AE9). The recoverable-LLM-error branch with a declaration fails as `not-delivered`, with no read-back calls. No declaration means zero new API calls (AE7). The root `fro_bot.reason` and invocation outcome reflect the delivery failure.

**Verification:**

- Each acceptance example has a passing test. Revert-checks on the identity gate, the start-time filter and the earlier-failure precedence each fail at least one test.

- [ ] **Unit 5: Docs**

**Goal:** Document the input, the receipt and the narrow `infer` guarantee.

**Requirements:** R1–R13, success criteria

**Dependencies:** Unit 4

**Files:**

- Modify: `README.md`, `docs/wiki/Setup and Configuration.md`, `docs/wiki/Troubleshooting.md`, `action.yaml` (description)
- Test: `src/harness/config/inputs.test.ts` (an existing action.yaml-to-docs parity test, if present)

**Approach:**

- State what each form proves. Say that `infer` doesn't judge content. List the three reasons, and give one Troubleshooting entry per reason.

**Test scenarios:**

- Test expectation: none -- documentation only, beyond any existing input parity test.

**Verification:**

- Docs link checks and the input parity tests pass.

## System-Wide Impact

- **Interaction graph:** finalize's `finish()`, `run.ts` outcome assessment, the dedup marker and the reaction all key on `deliverySucceeded`. A delivery failure now marks those as failed for opted-in runs, which is intended.
- **Error propagation:** a delivery failure is the job's failure reason only when nothing failed earlier. Incomplete-verification reasons still outrank it.
- **API surface parity:** the gateway and the file-convention paths are unchanged.
- **Unchanged invariants:** no declaration means byte-identical behaviour and zero new API calls. `activity_seen` stays informational.

## Risks & Dependencies

| Risk | Mitigation |
| --- | --- |
| `viewer` doesn't name the writing login for App tokens | Unit 1 probe before Unit 4; fail closed as `unverifiable` |
| An agent forgets the receipt on a run that delivered | Fails red by design (origin Key Decisions); the policy rule and selector make the duty explicit |
| Read-after-write lag hides a fresh comment | Reads hit the item itself, not the events feed. A target read right after the agent's write is read-your-writes on the same token. Declined — not established at the current pin |
| Writes from two runs within the 5 s slack count for each other | Accepted; needs two runs on one item within seconds |

## Documentation / Operational Notes

- Release as a minor (`feat`). Callers opt in separately. fro-bot/.github's daily jobs adopt `infer` in a follow-up PR.

## Sources & References

- **Origin document:** `docs/brainstorms/2026-11-30-delivery-check-requirements.md`
- Related issues: #2414, #2428 (`github-auth-unavailable`), #2438 (`activity_seen`)
- Related past work: `docs/plans/2026-11-23-001-feat-action-lifecycle-tracing-plan.md`, recorded done. This plan reuses its root reason channel and adds no new keep-list keys.
