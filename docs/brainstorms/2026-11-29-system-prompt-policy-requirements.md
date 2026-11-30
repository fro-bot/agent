---
date: 2026-11-29
topic: system-prompt-policy
---

# Static Agent Policy in the System Prompt

## Summary

Before the first prompt of each root session, the Action writes its static agent policy into that session's system prompt. The policy is the text that is identical on every run. The user turn carries only what the run needs: the task, the delivery and surface selectors, and fresh GitHub context. Fresh runs and continuations both work this way. Callers get an operator-only `system-prompt-append` input whose text sits after the policy.

---

## Problem Frame

The Action builds one large prompt and sends it as the user message. The static parts are `harness_rules` (about 0.9k characters), `output_contract` (about 1.2k) and most of `agent_context`, which includes the Response Protocol (about 4-5k). These parts vary only by delivery mode and surface, yet they sit in a user message. The provider caches that message only from the second turn of the session that first sees it.

On a continuation, such as a PR synchronize, a re-requested review or a mention on a resumed session, the Action runs the full prompt builder again and appends the whole prompt after the replayed history. In two sampled public runs, 57% and 28% of the new prompt was identical to the copy already in history (#2456). Every continuation adds another copy of the same prose to the session, which feeds the session growth that previously led to overflow (#1311).

Callers have no supported way to add standing context to the system prompt. fro-bot/.github and marcusrbrown/systematic put persona, wiki and solutions context inside the `prompt` input, so that context is also re-sent as user text on every run.

---

## Actors

- A1. The Action: builds the prompt, writes session entries, and sends the user turn.
- A2. The root agent session: posts the run's response and follows the Response Protocol.
- A3. Subagent sessions: do delegated work and must not follow the Response Protocol.
- A4. Caller (workflow operator): supplies `prompt` and, with this change, `system-prompt-append`.

---

## Requirements

**Policy placement**

- R1. Before each run's prompt, the root session's entries match the current state. The policy entry holds the current release's policy text. The caller entry holds the current `system-prompt-append`, or is absent when that input is unset or empty. This applies to fresh sessions, resumed sessions, and the replacement session that overflow recovery creates.
- R2. The policy entry holds only text that is identical across all runs, repositories, triggers, delivery modes and surfaces. Run ID, session ID, repository, issue number, response-file path, SHAs, cache status, event, brokered-push state, the delivery mode and the surface's verdict policy stay out of it.
- R3. The user turn carries the task, the per-run GitHub context, and the selectors that choose which delivery branch and output-contract variant apply to this run. It carries none of the policy text.
- R4. Only the root session gets the policy entry and the caller entry. Subagent sessions see neither.

**Continuations**

- R5. A resumed session receives the same user-turn shape as a fresh run: the current per-run context and the task, with no policy text.
- R6. A session created by an earlier release receives the policy as an update at the end of its history, not in its system prefix. The policy moves into the prefix only when the session is compacted or replaced.

**Failure behavior**

- R7. If the entries cannot be brought to the state in R1, the Action retries once, then fails the run before any prompt is sent. The error names the entry that failed and contains no entry text. There is no fallback prompt layout.

**Caller input**

- R8. A new operator-only input, `system-prompt-append`, becomes the caller entry, placed after the policy.
- R9. A `system-prompt-append` larger than the entry size limit is rejected at input parsing, before any session write.
- R10. `prompt` keeps its current meaning and position. GitHub-authored content, such as comments, bodies and attachments, never goes into an entry.
- R11. The input's documentation states that it applies to the root session only. It must be static workflow text or content from a trusted ref, and must never be built from event payloads or PR-head files. Rules that must bind subagents belong in permission rules or delegation prompts.

---

## Acceptance Examples

- AE1. **Covers R2, R3, R5.** Given a PR review run and then a mention on the same `pr-N` session, when the mention run starts, the policy entry is unchanged and the mention's user turn names its own delivery mode. Neither run's user turn contains the policy text.
- AE2. **Covers R7.** Given the policy entry write fails on both attempts, the run fails before any prompt is sent, and the error names the policy entry without its text.
- AE3. **Covers R1, R6.** Given a session created by an earlier release, when the first run on this release resumes it, the Action writes the policy entry before the prompt. The policy reaches the agent as an update at the end of history. The earlier user-turn copies stay in history until compaction.
- AE4. **Covers R4.** Given the root agent starts a subagent, the subagent's system prompt has no policy entry and no caller entry.
- AE5. **Covers R1, R8.** Given a caller sets `system-prompt-append` on one run and clears it on the next run of the same session, the second run removes the caller entry before its prompt.
- AE6. **Covers R9.** Given a `system-prompt-append` over the entry size limit, the run fails at input parsing and no session is touched.

---

## Success Criteria

- Primary: a continuation adds no copy of the policy to the session, and on matched fresh runs the user turn shrinks by the size of the invariant policy.
- Delivery stays correct across review-required, comment-only and non-posting runs, and across fresh and resumed sessions.
- A real-binary test shows the policy in the provider request's system position for a new root session, and its absence for a subagent.
- Langfuse cache-read and cache-write tokens on matched runs are recorded for information. They have no target.

---

## Scope Boundaries

- No true continuation delta. A continuation sends the current per-run context in full, rather than computing what changed since the previous run.
- No cross-repository cache for the policy. A Fro Bot plugin hook that gives the policy its own cache breakpoint ahead of the date and environment is a follow-up, to be decided by measurement.
- No caller migration in this change. Moving fro-bot/.github's persona, wiki and solutions context into `system-prompt-append` is a separate caller PR after the release.
- The gateway does not change. It doesn't use the Action's prompt builder.

---

## Key Decisions

- **Session instruction entries rather than the `instructions` config.** `instructions` applies to every session in the server, subagents included, so subagents would be told to write the response file and post. Entries are per session. OpenCode creates subagent sessions without copying them.
- **Only invariant text in the policy.** Reviews and mentions share one session, and the entry is frozen into the session's baseline at its first turn. Any text that depends on delivery or surface would be wrong for the next run on the same session.
- **The full per-run context on continuations.** This avoids relying on history that may be stale, such as a PR's files or reviews after a push, at the cost of a less compact continuation.
- **Entries rather than sending the policy only in a session's first user turn.** Compaction replaces early history, so a first-turn-only policy would disappear from long sessions, while entries survive compaction. A release that changes the policy also updates an existing session's entry instead of leaving the old text in history.
- **Fail rather than fall back.** If an existing session's entry can't be updated, the agent would see the stale entry next to a fallback copy in the user turn, and the two would conflict. One layout is also simpler to keep. The real-binary check on each OpenCode pin bump catches a changed or removed route before release.
- **Document the caller input's trust boundary; don't enforce it.** The Action can't see where an input value came from, and `system-prompt-append` is operator-only, the same as `prompt`.
- **This differs from earlier work.** The 2026-04 XML prompt work kept everything in the user message because OpenCode offered no system-prompt control (recorded as done in `docs/plans/2026-04-07-001-refactor-prompt-xml-architecture-plan.md`). OpenCode V2 now provides per-session instruction entries.

---

## Dependencies / Assumptions

- OpenCode 2.4.3 exposes `PUT`, `GET` and `DELETE` on `/api/experimental/session/:sessionID/instructions/entries/:key`, with a 256 KiB limit per entry. The route is experimental and absent from the public OpenAPI document. Each pin bump needs the real-binary check.
- The session baseline is frozen at the session's first turn and kept on resume. A changed or removed entry becomes a system notice at the tail. Entries sit after the date and environment block, so separate sessions share the cached policy only within the same repository on the same day.
- Model or agent switches on resume and prompt retries keep the entries. Compaction rebases the baseline. Overflow recovery starts a new session and must write the entries again.
- OpenCode's subagent tool creates child sessions with `Session.create`, not `fork`, so child sessions don't copy the parent's entries.

---

## Outstanding Questions

### Deferred to Planning

- [Affects R2, R3][Technical] How to split `agent_context` and the Response Protocol into invariant policy plus short per-run selectors. One option is to state the policy as rules keyed by a selector that the user turn names.
- [Affects R1, R8][Technical] The entry keys and their ordering, and whether OpenCode orders API entries by key.
- [Affects R1][Technical] Whether writing an unchanged value adds an update notice. The answer decides whether the Action reads the entries before writing them.
- [Affects R4][Technical] Whether the root agent can reach the session-entry route itself, and which permission or sandbox rule stops it from rewriting its own policy.
- [Affects Success Criteria][Needs research] How to measure cache reads and writes: which runs to pair, and which Langfuse usage fields to compare.

---

## Sources / Research

- Issue #2456 and its triage comment (request duplication confirmed on main).
- `packages/runtime/src/agent/prompt.ts` (`buildAgentPrompt`) and `src/features/agent/execution-v2.ts` (continuation sends the full prompt).
- OpenCode 2.4.3 system prompt assembly: `packages/core/src/session/context.ts`, `instruction-state.ts`, `instruction-entry.ts`, and `packages/ai/src/cache-policy.ts`.
- `docs/plans/2026-08-03-001-fix-review-session-overflow-recovery-plan.md` (the recovery session must be seeded again).
