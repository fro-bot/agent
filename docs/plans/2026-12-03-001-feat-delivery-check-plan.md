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
- Success criteria: callers who don't opt in see no change (AE7 test), and fro-bot/.github's daily jobs can adopt `infer` (Unit 5 docs). No false failures on delivered runs is covered by the Unit 4 happy-path tests and a spot-check of the first daily runs in the adoption PR. Caller adoption is a separate PR.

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
- Run-scoped agent file: `resolveResponseFilePath` in `bootstrap.ts` (random nonce, preseed guard, `RUNNER_TEMP`). The reader is `readAndParseResponseFile` in `src/features/agent/response-post.ts`, which uses `readTextNoFollow` from `packages/runtime/src/shared/safe-read.ts`. The OpenCode permission allow-list covers that directory (`src/services/setup/ci-config-v2.ts`). In isolated runs, `createRunSandbox` hands the directory to the sandbox user only when a response path exists, so today that means file-convention only.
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
- **Identity comes from the shared token through GraphQL `viewer`.** The Action's Octokit and the agent's `gh` use the same `github-token`, so the run's identity is that token's login. It is resolved once at finalize, and only when a declaration is active. If the lookup fails, every target fails as `unverifiable`, and the `fro-bot` sentinel is never used. Unit 1 confirms, with `FRO_BOT_PAT`, that `viewer` names the login that authors comments and edits. The first release supports PAT credentials only. App installation tokens and `GITHUB_TOKEN` are not probed, and with those credentials the check can report `unverifiable` even after a successful write. The caller docs say so (Unit 5).
- **Body edits use GraphQL `userContentEdits`.** Comments and creations use REST or GraphQL author and created time. A body edit verifies when any of the issue's last 20 `userContentEdits` nodes has `editor.login` equal to `viewer` and `editedAt` at or after the run's start second. `lastEditedAt` and `editor` are not the test, because they describe only the latest edit, so a later edit by another login would hide this run's edit (Unit 1, S5). The creation node (editor = creator, `editedAt` = `createdAt`) needs no special case. Zero matching nodes means `not-delivered`. A read failure or the deadline running out means `unverifiable`. `update:<n>` on an issue with no matching node passes only if a comment on that issue matches, and otherwise it is `not-delivered`. The comment fallback applies only to `update:<n>` on an issue, never to a PR, and never to a bare issue URL in a receipt. A title-only edit leaves no trace in these fields, so it proves nothing.
- **The receipt reuses the response-file mechanics.** It gets a separate nonce file in the same run-scoped directory, created only when the declaration is `infer`. It has a strict schema (a bounded list of URL strings) and is read with the same no-follow, size-capped read. URLs are parsed into owner, repository, kind, number and optional comment id with a fixed pattern. The only fragments accepted are GitHub's own comment anchors, `#issuecomment-<id>` and `#discussion_r<id>`. Host, owner and repo are compared case-insensitively with the run's server URL and repository. Queries are built only from the run's own repository and the parsed integers, and receipt URLs are never fetched as written. A missing, empty, unreadable, invalid or over-cap receipt is `not-delivered` (origin R6).
- **Run start time.** This is the existing pre-bootstrap `Date.now()`, rounded down to the second. A write counts only when its GitHub timestamp is at or after that second. There is no lookback slack. A write timestamped in the start second counts even if it came just before the run started, because one-second timestamps can't tell the two apart. Any earlier write doesn't count. Any skew between the runner clock and GitHub's clock moves this boundary by the same amount. A runner clock that is behind could admit a write made just before the start, and one that is ahead could reject a write made just after it. Hosted runners keep their clocks synchronized, so the docs state the boundary as the run's start, give or take clock skew.
- **The check runs in `finish()`, and only when the incoming exit code is 0.** An earlier failure keeps its outcome and reason (origin R13). The recoverable-LLM-error branch exits 0 after the Action posts its own error comment under the same login. With a declaration active, that branch fails as `not-delivered` without a read-back, so the error comment can't satisfy `comment:<n>`.
- **Outcome channel.** `FinalizeResult` gains an optional reason, and `run.ts` copies it into `failureReason`, so the root `fro_bot.reason` carries it and no infra keep-list change is needed. The root also gets one `delivery.check` event listing the checked target kinds and their results. Incomplete-verification reasons still outrank it.
- **Agent instruction.** The selector gains `expected_delivery` and, under `infer`, `delivery_receipt` (an absolute path). The static policy gets one rule keyed on those fields. The Response Protocol is not used, because it applies only when an issue number is present.
- **Bounded time.** A total budget of 15 s for identity plus every read. A target whose read hasn't finished in time fails as `unverifiable`. The bound is in the same order as `activity_seen`'s 5 s, scaled for up to 10 receipt items.

## Open Questions

### Resolved During Planning

- The run's identity: GraphQL `viewer`. The Unit 1 probe confirms it for `FRO_BOT_PAT` before Unit 4 relies on it. Other token kinds fail closed if `viewer` doesn't match.
- Whether the agent can pre-seed the receipt: no. It learns the nonce path only from the prompt, and the preseed guard rejects an existing file. Even so, the receipt is a claim, and the read-back is what proves delivery.
- Where the receipt lives: next to the response file, under the same run-scoped directory, with its own nonce.
- Whether the declared target is passed to the agent: yes, through the selector, for all three forms.

### Deferred to Implementation

- The exact receipt schema field names and the item cap (around 10 URLs).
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
| `model-gh` | `infer` | 0 | success | missing, empty, unreadable or invalid receipt → `not-delivered`. Foreign or unparseable URL → `wrong-target`. Each item read back → all pass, else the highest-precedence reason (`wrong-target`, `unverifiable`, `not-delivered`) |
| `model-gh` | set | 0 | identity, API or timeout failure | `unverifiable` |

## Implementation Units

- [x] **Unit 1: Probe identity and edit metadata on real tokens**

**Goal:** Confirm the GraphQL `viewer` login, comment author, issue creator, and issue-body `editor`/`lastEditedAt` with `FRO_BOT_PAT`, the token the first adopter uses. The check depends on all of these.

**Requirements:** R8, R9

**Dependencies:** None

**Files:**

- None committed. Results are recorded as an "As built" note under this unit.

**Approach:**

- Use a throwaway branch in fro-bot/.github that replaces the body of an existing default-branch `workflow_dispatch` workflow (`draft-solutions.yaml`, as in the #2348 probe). Dispatch it with `--ref` set to the branch, because a workflow that exists only on a branch can't be dispatched. The job runs with `FRO_BOT_PAT`. It edits a scratch issue body, comments on it, opens a scratch issue, and then queries the fields.
- It also covers three more cases. A never-edited issue confirms that `lastEditedAt` is null. A title-only edit shows whether `lastEditedAt` and `editor` change. A body edit made by a different login than the creator shows which change the fields represent.
- It prints logins and timestamps only, never token values.
- Record which login each field reports and whether `viewer` matches it. Delete the branch, the scratch issues and the caches afterwards.

**Test scenarios:**

- Test expectation: none -- this is a live probe whose result is recorded in the plan, not shipped code.

**Verification:**

- `viewer` equals the author and creator logins and the body editor. If it doesn't, the plan's identity decision is revised before Unit 4.

**As built:** Live probe, run 47033372709 in fro-bot/.github (scratch issues and branch deleted).

- With `FRO_BOT_PAT`, `viewer` is `fro-bot` (User). It equals the issue author, the comment author (GraphQL and REST) and the body editor of a PAT edit.
- A comment's parent reads correctly from both REST `issue_url` and GraphQL `issue.number`, per issue.
- GitHub timestamps are whole seconds, and runner/GitHub skew was under a second.
- A title-only edit leaves `lastEditedAt` and `editor` null and `userContentEdits` empty. Only `updatedAt` moves, and comments move it too, so it carries no signal.
- `editor` and `lastEditedAt` reflect only the latest edit. A later `GITHUB_TOKEN` edit replaced the bot's (`editor` = `github-actions`). So the edit test uses `userContentEdits`, not those two fields (Unit 4 and Key Technical Decisions changed to match).
- `userContentEdits` also holds the creation as a node. `viewer` under `GITHUB_TOKEN` or an installation token was not probed, so it stays fail-closed.
- [x] **Unit 2: `expect-delivery` input**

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

- [x] **Unit 3: Receipt path and agent instruction**

**Goal:** Give the agent its declared target and, under `infer`, an absolute receipt path. Read the receipt back safely.

**Requirements:** R4, R5, R6

**Dependencies:** Unit 2

**Files:**

- Modify: `src/harness/phases/bootstrap.ts`, `src/harness/phases/sandbox-lifecycle.ts` (directory handover), `src/harness/phases/execute.ts` (passes the declaration and receipt path into `PromptOptions`), `packages/runtime/src/agent/response-file.ts`, `packages/runtime/src/agent/prompt.ts`, `packages/runtime/src/agent/system-policy.ts`
- Create: `src/features/agent/delivery-receipt.ts`
- Test: `src/features/agent/delivery-receipt.test.ts`, `packages/runtime/src/agent/prompt.test.ts`, `packages/runtime/src/agent/system-policy.test.ts`, `src/harness/phases/bootstrap.test.ts`, `src/harness/phases/execute.test.ts`

**Approach:**

- Bootstrap creates a run-scoped directory and a receipt nonce path only for `model-gh` with `infer`, independently of the response file, and reuses its preseed guard. In an isolated run, that directory is passed to `createRunSandbox` as the handed-over directory. Today the handover is derived only from the response path.
- The selector gains `expected_delivery` (always present when a declaration is active) and `delivery_receipt` (`infer` only). `execute.ts` builds `PromptOptions` explicitly, so it forwards both values from bootstrap. The static policy rule tells the agent to deliver the declared target. Under `infer`, it also says to write the receipt as the last step, listing every GitHub item delivered.
- The reader applies the no-follow, size-capped read and a strict schema (a bounded array of strings), then parses each URL with a fixed pattern for issue, PR, issue-comment and PR-comment URLs on `https://<server>/<owner>/<repo>/…`.

**Execution note:** Test first for the reader and the URL parser. They take untrusted input.

**Patterns to follow:**

- `resolveResponseFilePath`, `readAndParseResponseFile`, `buildDeliverySelectorSection`.

**Test scenarios:**

- Happy path: a receipt with one issue-comment URL (`#issuecomment-<id>`), one PR review-comment URL (`#discussion_r<id>`) and one issue URL parses into three typed targets. Owner and repo in a different case still match.
- Edge case: an empty array or a missing file means `not-delivered` (AE2), and an item count over the cap is rejected.
- Error path: a symlink receipt, an oversized file, invalid JSON and non-string items each give `not-delivered`. A URL on another repository (AE3), a different host, a query string or any other fragment each give `wrong-target`.
- Integration: the selector carries an absolute receipt path that bootstrap created and that doesn't yet exist. An isolated `infer` run hands that directory to the sandbox user, and a non-`infer` run hands over nothing new. A run with no declaration has neither selector field, and the policy rule is inert without them. The prompt `execute.ts` renders for an `infer` run contains both fields, and one for a run with no declaration contains neither.

**Verification:**

- The reader rejects every malformed case with a typed reason, and the prompt and policy tests pin the new fields and rule.

- [x] **Unit 4: Read-back at finalize and outcome**

**Goal:** Verify each target, fail the job with a reason, and record the result on the root.

**Requirements:** R7, R8, R9, R10, R11, R12, R13

**Dependencies:** Units 1, 2, 3

**Files:**

- Create: `src/harness/phases/delivery-check.ts`
- Modify: `src/harness/phases/finalize.ts`, `src/harness/run.ts`, `src/shared/lifecycle-tracer.ts` (event only, if needed), `dist/` (rebuilt, because `action.yaml` runs the bundle)
- Test: `src/harness/phases/delivery-check.test.ts`, `src/harness/phases/finalize.test.ts`, `src/harness/run-lifecycle.test.ts`

**Approach:**

- `finish()` runs the check only when a declaration is active on `model-gh` and the incoming exit code is 0. The recoverable-LLM-error branch short-circuits to `not-delivered`.
- The receipt is parsed and validated first. An invalid receipt makes zero verifier API calls, not even the `viewer` lookup. After that, the check resolves `viewer` once and reads every target under one shared 15 s deadline.
- Every read is scoped to its parent.
  - A receipt comment is fetched by its id, and its parent issue or PR must equal the number in the URL.
  - `comment:<n>` lists comments on #n itself, paging until a match turns up or the deadline expires.
  - A bare issue URL in a receipt proves a creation or a body edit. A bare PR URL proves a creation only. A comment must be listed by its own permalink.
- Match rules:
  - comments by author and created time;
  - creations by creator and created time;
  - a body edit by any of the issue's last 20 `userContentEdits` nodes with `editor.login` equal to `viewer` and `editedAt` at or after the start second, or, for `update:<n>` on an issue only, by a matching comment on that issue.
- Zero matching edit nodes means `not-delivered`. A read error, or a deadline that expires before the evidence is complete (for example, before paging finishes), means `unverifiable`.
- Reason precedence across targets: `wrong-target` before `unverifiable` before `not-delivered`.
- On failure, finalize returns exit 1 with the reason. It logs one `core.setFailed` message naming the target kind and the reason, with no URLs or content. `run.ts` copies the reason into `failureReason`. The root gets a `delivery.check` event.

**Execution note:** Test first, with a stubbed Octokit for each acceptance example.

**Patterns to follow:**

- `readRepositoryActivity` (timeout, start time), and `isBotReview` (login match).

**Test scenarios:**

- Happy path: `comment:12` with a comment by the identity after start passes (AE1 inverse). `update:4` with a body edit by the identity after start passes. `infer` listing an existing issue whose body the identity edited after start passes (AE4). `infer` with two valid items passes.
- Edge case: a comment by the identity in the start second passes. One a second earlier fails. A qualifying comment on page 3 of #n's comments passes. An old issue that was only labelled during the run fails as `not-delivered` (AE5). `update:4` on a never-edited issue (no edit nodes) with no matching comment fails as `not-delivered`. With a matching comment, it passes. A body edit by `viewer` that a later edit by another login overwrote still passes, through `userContentEdits`. A title-only edit fails as `not-delivered`. Edit nodes by another login, or before the start second, don't match. A receipt with a `not-delivered` item listed before a `wrong-target` item reports `wrong-target`.
- Error path: no matching comment means `not-delivered` (AE1). Identity lookup failure means `unverifiable` (AE6). One read returning 500 or timing out makes that target `unverifiable`. A deadline that expires while paging, before a match turns up, gives `unverifiable`, not `not-delivered`. A receipt mixing a valid item with a foreign URL fails as `wrong-target`.
- Error path, wrong object:
  - A same-repository comment whose parent differs from the URL's number fails.
  - A comment on PR #4 doesn't satisfy `update:4`.
  - An old issue with only a new comment fails when the receipt lists its bare URL.
  - An invalid receipt makes zero API calls, `viewer` included.
  - Under `infer`, a newly created PR passes. An older PR whose body was edited during the run fails as `not-delivered`.
- Deadline: the identity lookup and three reads each take 6 s, none of them over 15 s alone. The later reads report `unverifiable` because the one shared deadline has passed, which proves the timer isn't reset after identity resolves.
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

- State what each form proves, and say that `infer` doesn't judge content. List the three reasons, with one Troubleshooting entry for each.
- State that the first release supports PAT credentials only. With an App installation token or `GITHUB_TOKEN`, the check can report `unverifiable` even after a successful write.
- State the time boundary: the run's start, give or take clock skew.
- State that a title edit proves nothing: `update:<n>` proves a body edit or a comment.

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
| `viewer` doesn't name the writing login | Unit 1 probe with `FRO_BOT_PAT` before Unit 4; other token kinds fail closed as `unverifiable` |
| An agent forgets the receipt on a run that delivered | Fails red by design (origin Key Decisions); the policy rule and selector make the duty explicit |
| A just-written item isn't visible yet to the read | Reads query the item itself, not the events feed. Lag on those reads isn't established, so there is no retry. One is added if false `not-delivered` results show up after adoption |
| Another run with the same login writes to the declared target | Accepted limit. For `comment:<n>` and `update:<n>`, any same-login comment or edit on that item during this run's whole duration satisfies the check. Under `infer` the receipt names exact items, so this applies only if the agent lists another run's item. The first adopter's daily jobs are concurrency-grouped |

## Documentation / Operational Notes

- Release as a minor (`feat`). Callers opt in separately. fro-bot/.github's daily jobs adopt `infer` in a follow-up PR.

## Sources & References

- **Origin document:** `docs/brainstorms/2026-11-30-delivery-check-requirements.md`
- Related issues: #2414, #2428 (`github-auth-unavailable`), #2438 (`activity_seen`)
- Related past work: `docs/plans/2026-11-23-001-feat-action-lifecycle-tracing-plan.md`, recorded done. This plan reuses its root reason channel and adds no new keep-list keys.
